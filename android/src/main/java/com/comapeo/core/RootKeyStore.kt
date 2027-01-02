package com.comapeo.core

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** `generated=true` → first-install path. NodeJSService stamps this on `boot.rootkey-load`. */
@Suppress("ArrayInDataClass")
data class RootKeyResult(val key: ByteArray, val generated: Boolean)

/**
 * Persistent store for the 16-byte CoMapeo rootkey.
 *
 * The rootkey is the device's identity across every CoMapeo project — generated
 * once on first launch and never rotated. Regenerating produces a new identity,
 * which is identity loss.
 *
 * Steady state: a SharedPreferences read + AndroidKeyStore AES/GCM decrypt.
 * First launch additionally writes the envelope under a fresh wrapper key.
 *
 * On a decrypt failure (e.g. credential reset wiped the AndroidKeyStore alias
 * on some OEMs), throws — never silently regenerates. The consuming app must
 * surface unrecoverable rootkey loss to the user.
 *
 * Also holds the master-key cache ([loadMasterKey] / [storeMasterKey]) — same
 * prefs file, same wrapper key, but pure-cache semantics: derivable, disposable,
 * never fatal (docs/KEY-STORAGE.md, "The master-key cache").
 *
 * Logging is restricted to state strings; rootkey, master key, ciphertext, and
 * wrapper key are never logged.
 */
class RootKeyStore(private val context: Context) {

    companion object {
        const val ROOTKEY_BYTE_LENGTH = 16

        /**
         * Three independent versioning axes. They share `1` today but don't move
         * together — bump each only on a change to its own slot:
         * - [WRAPPER_KEY_ALIAS]: wrapper-key params (algorithm, size, auth flags) change
         *   in a way that invalidates existing ciphertext.
         * - [PREFS_KEY]: v1 and v2 envelopes need to coexist on the same install (e.g.
         *   a transitional re-wrap migration; see docs/KEY-STORAGE.md,
         *   "Changing the storage format").
         * - [ENVELOPE_VERSION]: the envelope JSON shape changes (fields added/removed/renamed).
         */
        const val WRAPPER_KEY_ALIAS = "comapeo-rootkey-wrapper-v1"
        const val PREFS_NAME = "comapeo-core"
        const val PREFS_KEY = "rootkey.v1"
        const val ENVELOPE_VERSION = 1

        /** Cache slot for the master key derived from the rootkey. Same envelope,
         *  same wrapper key, plus the `fp` rootkey fingerprint. */
        const val MASTERKEY_PREFS_KEY = "masterkey.v1"
        const val MASTERKEY_BYTE_LENGTH = 32
        const val FINGERPRINT_BYTE_LENGTH = 8

        const val ANDROID_KEY_STORE = "AndroidKeyStore"
        const val GCM_TAG_LENGTH_BITS = 128
        const val GCM_IV_LENGTH_BYTES = 12

        private val lock = Any()

        const val PHASE_ROOTKEY = "rootkey"
        const val PHASE_ROOTKEY_MISSING = "rootkey-missing"

        // Must match DB_DIR_NAME in backend/lib/create-comapeo.js.
        const val DB_DIR_NAME = "sqlite-dbs"

        private const val LABEL_ROOTKEY = "rootkey"
        private const val LABEL_MASTERKEY = "masterkey"

        private const val METRIC_LOAD = "rootkey.load"
        private const val METRIC_WRAPPER_CREATED = "rootkey.wrapper_key.created"
        private const val METRIC_MASTERKEY_LOAD = "masterkey.load"
        const val METRIC_MASTERKEY_STORE = "masterkey.store"

        /** First [FINGERPRINT_BYTE_LENGTH] bytes of SHA-256(rootKey), binding a
         *  cache entry to the rootkey it was derived from. Not secret: a
         *  truncated hash of a key that never leaves the device. */
        fun fingerprintOf(rootKey: ByteArray): ByteArray =
            MessageDigest.getInstance("SHA-256").digest(rootKey).copyOf(FINGERPRINT_BYTE_LENGTH)
    }

    /**
     * Returns the 16-byte rootkey + whether this call generated it. Generates and
     * persists on first launch. Synchronous; safe to call from the FGS startup path.
     * Throws on any failure that would risk silently fabricating a new identity,
     * including [RootKeyMissingException] when no key exists but the backend has
     * data under [dataDir].
     */
    @Throws(RootKeyException::class)
    fun loadOrInitialize(dataDir: File): RootKeyResult = synchronized(lock) {
        nativeHitOrRecover()?.let {
            return RootKeyResult(it, generated = false)
        }

        migrateFromLegacy()?.let {
            log("RootKeyStore: migrated from expo-secure-store")
            metricCount(METRIC_LOAD, mapOf("outcome" to "migrated"))
            return RootKeyResult(it, generated = false)
        }

        if (hasBackendData(dataDir)) {
            metricCount(METRIC_LOAD, mapOf("outcome" to "missing"))
            throw RootKeyMissingException()
        }

        log("RootKeyStore: generated for first install")
        val key = generateAndPersist()
        metricCount(METRIC_LOAD, mapOf("outcome" to "generated"))
        return RootKeyResult(key, generated = true)
    }

    /**
     * Cache read for the master key derived from [rootKey]. Returns null on a miss,
     * a decrypt failure, a wrong-length plaintext, or a fingerprint that does not
     * bind to [rootKey] — deleting the stale entry on every failure path.
     *
     * Never throws, deliberately unlike [loadOrInitialize]: the master key is
     * re-derivable, so a bad entry costs one slow boot, not the identity.
     */
    fun loadMasterKey(rootKey: ByteArray): ByteArray? = synchronized(lock) {
        val raw = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getString(MASTERKEY_PREFS_KEY, null)
        if (raw == null) {
            metricCount(METRIC_MASTERKEY_LOAD, mapOf("outcome" to "miss"))
            return null
        }
        return try {
            val masterKey = decodeMasterKey(raw, fingerprintOf(rootKey))
            log("RootKeyStore: masterkey cache hit")
            metricCount(METRIC_MASTERKEY_LOAD, mapOf("outcome" to "hit"))
            masterKey
        } catch (e: Throwable) {
            // Throwable, not Exception: "never throws" has to hold for an Error
            // out of the keystore provider too — the caller has no recovery path
            // beyond dropping the cache, which is what happens here.
            val outcome =
                if (e is FingerprintMismatchException) "fingerprint-mismatch" else "invalid"
            removeMasterKey()
            log("RootKeyStore: masterkey cache entry deleted ($outcome)")
            metricCount(METRIC_MASTERKEY_LOAD, mapOf("outcome" to outcome))
            null
        }
    }

    /**
     * Cache write: wraps [masterKey], stamps [rootKeyFingerprint], commits, then
     * reads back and byte-compares. Any failure is logged, metered, and the
     * entry dropped — never thrown, the next boot simply re-derives.
     *
     * Takes the fingerprint rather than the rootkey because the caller has
     * already zeroed the rootkey by the time the backend's key arrives.
     */
    fun storeMasterKey(masterKey: ByteArray, rootKeyFingerprint: ByteArray) {
        synchronized(lock) {
            try {
                if (masterKey.size != MASTERKEY_BYTE_LENGTH) {
                    throw RootKeyException(
                        "Refusing to persist masterkey of wrong length: ${masterKey.size} " +
                            "(expected $MASTERKEY_BYTE_LENGTH)",
                    )
                }
                if (rootKeyFingerprint.size != FINGERPRINT_BYTE_LENGTH) {
                    throw RootKeyException(
                        "Refusing to persist masterkey with a fingerprint of wrong length: " +
                            "${rootKeyFingerprint.size} (expected $FINGERPRINT_BYTE_LENGTH)",
                    )
                }
                val envelopeJson =
                    wrapEnvelopeJson(masterKey, rootKeyFingerprint, LABEL_MASTERKEY)
                @Suppress("ApplySharedPref")
                val written = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(MASTERKEY_PREFS_KEY, envelopeJson)
                    .commit()
                if (!written) throw RootKeyException("Failed to persist masterkey envelope")

                val readBack = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .getString(MASTERKEY_PREFS_KEY, null)
                    ?: throw RootKeyException("Wrote masterkey envelope but read-back returned null")
                val verified = decodeMasterKey(readBack, rootKeyFingerprint)
                val matches = verified.contentEquals(masterKey)
                verified.fill(0)
                if (!matches) throw RootKeyException("Masterkey verification mismatch after write")
                metricCount(METRIC_MASTERKEY_STORE, mapOf("outcome" to "ok"))
            } catch (e: Throwable) {
                removeMasterKey()
                log("RootKeyStore: masterkey cache write failed (${e.message})", level = "warn")
                metricCount(METRIC_MASTERKEY_STORE, mapOf("outcome" to "failed"))
            }
        }
    }

    // The backend creates its databases only after it receives the rootkey, so
    // any entry here means a rootkey was stored on an earlier boot.
    private fun hasBackendData(dataDir: File): Boolean {
        val dbDir = File(dataDir, DB_DIR_NAME)
        if (!dbDir.exists()) return false
        // Fail closed: a generated key cannot be undone, a failed boot retries.
        val entries = dbDir.list()
            ?: throw RootKeyException("Could not read the data directory to check for backend data")
        return entries.isNotEmpty()
    }

    private fun decodeMasterKey(raw: String, rootKeyFingerprint: ByteArray): ByteArray {
        val envelope = parseEnvelope(raw, LABEL_MASTERKEY)
        val fp = envelope.fp ?: throw RootKeyException("masterkey envelope missing fingerprint")
        if (!fp.contentEquals(rootKeyFingerprint)) throw FingerprintMismatchException()
        val plaintext = decryptEnvelope(envelope, LABEL_MASTERKEY)
        if (plaintext.size != MASTERKEY_BYTE_LENGTH) {
            plaintext.fill(0)
            throw RootKeyException(
                "Decoded masterkey has wrong length: ${plaintext.size} " +
                    "(expected $MASTERKEY_BYTE_LENGTH)",
            )
        }
        return plaintext
    }

    private fun removeMasterKey() {
        @Suppress("ApplySharedPref")
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .remove(MASTERKEY_PREFS_KEY)
            .commit()
    }

    /**
     * Native-store read with the legacy-fallback recovery hatch (docs/KEY-STORAGE.md,
     * "Loading the root key"): if a native blob is present
     * but fails to decrypt, fall back to the legacy store before giving up rather
     * than surfacing the error immediately. A present-but-corrupt native blob with
     * a recoverable legacy entry is itself recoverable; we only surface the native
     * decrypt failure when there is no legacy entry to fall back to.
     */
    private fun nativeHitOrRecover(): ByteArray? {
        val native = try {
            loadExisting()
        } catch (e: RootKeyException) {
            log("RootKeyStore: native decrypt failed, attempting legacy fallback")
            val recovered = try {
                migrateFromLegacy()
            } catch (_: RootKeyException) {
                // Surface the original native failure; the legacy attempt is a best-
                // effort recovery, not the primary path here.
                throw e
            }
            if (recovered != null) {
                // Capture the native failure (with its stack, so a permanent keystore wipe is
                // distinguishable from a transient glitch) even though we recovered — monitoring
                // this rate tells us how often the legacy recovery hatch actually fires.
                logException(
                    SentryCategories.BOOT,
                    e,
                    message = "RootKeyStore: native read failed, recovered rootkey via legacy fallback",
                    tags = mapOf(
                        SentryTags.PHASE to PHASE_ROOTKEY,
                        SentryTags.STATE to "RECOVERED",
                        SentryTags.SOURCE to "rootkey-store",
                    ),
                )
                metricCount(METRIC_LOAD, mapOf("outcome" to "recovered"))
                return recovered
            }
            throw e
        }
        if (native != null) {
            log("RootKeyStore: native hit")
            metricCount(METRIC_LOAD, mapOf("outcome" to "native"))
        }
        return native
    }

    /**
     * One-shot, one-way migration: decode the rootkey from the previous app's
     * `expo-secure-store`, re-wrap under our wrapper key, and persist. Returns the
     * 16 bytes, or `null` if there is no legacy entry (true first install). Never
     * touches the legacy entry — it stays in place as the only on-device recovery
     * hatch (see docs/KEY-STORAGE.md, "Migrating from expo-secure-store").
     */
    private fun migrateFromLegacy(): ByteArray? {
        val legacyKey = LegacyRootKeyDecoder(context).decode() ?: return null
        return try {
            persistAndVerify(legacyKey)
        } finally {
            legacyKey.fill(0)
        }
    }

    private fun loadExisting(): ByteArray? {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val raw = prefs.getString(PREFS_KEY, null) ?: return null
        val plaintext = decryptEnvelope(parseEnvelope(raw, LABEL_ROOTKEY), LABEL_ROOTKEY)
        if (plaintext.size != ROOTKEY_BYTE_LENGTH) {
            throw RootKeyException(
                "Decoded rootkey has wrong length: ${plaintext.size} (expected $ROOTKEY_BYTE_LENGTH)",
            )
        }
        return plaintext
    }

    private fun decryptEnvelope(envelope: Envelope, label: String): ByteArray {
        val wrapperKey = loadWrapperKey()
            ?: throw RootKeyException("Wrapper key alias missing — keystore was wiped")

        // Validate before passing to GCMParameterSpec / Cipher.init — they throw
        // bare provider exceptions on malformed input, breaking the all-failures-
        // through-RootKeyException contract. Empty ct is envelope corruption, not
        // a decrypt failure, so catch it here too.
        if (envelope.iv.size != GCM_IV_LENGTH_BYTES) {
            throw RootKeyException(
                "Envelope IV has wrong length: ${envelope.iv.size} (expected $GCM_IV_LENGTH_BYTES)",
            )
        }
        if (envelope.ct.isEmpty()) {
            throw RootKeyException("Envelope ciphertext is empty")
        }

        val cipher = try {
            Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(
                    Cipher.DECRYPT_MODE,
                    wrapperKey,
                    GCMParameterSpec(GCM_TAG_LENGTH_BITS, envelope.iv),
                )
            }
        } catch (e: Exception) {
            throw RootKeyException("$label: decrypt setup failed", e)
        }
        return try {
            cipher.doFinal(envelope.ct)
        } catch (e: Exception) {
            throw RootKeyException("$label: decrypt failed", e)
        }
    }

    private fun generateAndPersist(): ByteArray {
        val plaintext = ByteArray(ROOTKEY_BYTE_LENGTH).also { SecureRandom().nextBytes(it) }
        return try {
            persistAndVerify(plaintext)
        } finally {
            plaintext.fill(0)
        }
    }

    /**
     * Wraps [plaintext] under our wrapper key, writes the envelope with a durable
     * `commit()`, then reads it back and byte-compares before returning. Shared by
     * the generate and legacy-migrate paths. Does not zero [plaintext] — the caller
     * owns its lifetime.
     */
    private fun persistAndVerify(plaintext: ByteArray): ByteArray {
        if (plaintext.size != ROOTKEY_BYTE_LENGTH) {
            throw RootKeyException(
                "Refusing to persist rootkey of wrong length: ${plaintext.size} " +
                    "(expected $ROOTKEY_BYTE_LENGTH)",
            )
        }
        val envelopeJson = wrapEnvelopeJson(plaintext, fingerprint = null, label = LABEL_ROOTKEY)

        // commit() over apply() — apply()'s async semantics could leave us with the
        // keystore alias but no envelope if the process is killed mid-write. Raw editor
        // so we can observe commit()'s Boolean and surface persistence failures.
        // The master-key cache is derived from this rootkey, so it is dropped in the
        // same commit — the invalidation rule lives here so no rootkey write can skip it.
        @Suppress("ApplySharedPref")
        val written = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(PREFS_KEY, envelopeJson)
            .remove(MASTERKEY_PREFS_KEY)
            .commit()
        if (!written) throw RootKeyException("Failed to persist rootkey envelope")

        // Read-back + byte-compare: microseconds of cost against identity loss from
        // writing a corrupt envelope.
        val verified = loadExisting()
            ?: throw RootKeyException("Wrote rootkey envelope but read-back returned null")
        if (!verified.contentEquals(plaintext)) {
            throw RootKeyException("Rootkey verification mismatch after write")
        }
        return verified
    }

    /** Wraps [plaintext] under the wrapper key and renders the envelope JSON,
     *  stamping [fingerprint] as `fp` when the slot binds to a rootkey. */
    private fun wrapEnvelopeJson(
        plaintext: ByteArray,
        fingerprint: ByteArray?,
        label: String,
    ): String {
        val wrapperKey = createOrLoadWrapperKey()
        val (ct, iv) = try {
            // With `setRandomizedEncryptionRequired(true)`, hardware-backed AndroidKeyStore
            // refuses a caller-supplied IV at encrypt time (InvalidAlgorithmParameterException
            // on API 30+). Let the keystore generate the IV; read `cipher.iv` after init().
            val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
                init(Cipher.ENCRYPT_MODE, wrapperKey)
            }
            val ciphertext = cipher.doFinal(plaintext)
            val cipherIv = cipher.iv
            ciphertext to cipherIv
        } catch (e: Exception) {
            throw RootKeyException("$label: encrypt failed", e)
        }
        if (iv == null || iv.size != GCM_IV_LENGTH_BYTES) {
            // Defensive: loadExisting enforces 12-byte IVs, so a different-length IV
            // here would silently produce an unreadable envelope on next read.
            throw RootKeyException(
                "Keystore returned unexpected IV length: ${iv?.size} " +
                    "(expected $GCM_IV_LENGTH_BYTES)",
            )
        }
        return JSONObject().apply {
            put("v", ENVELOPE_VERSION)
            put("alias", WRAPPER_KEY_ALIAS)
            put("iv", Base64.encodeToString(iv, Base64.NO_WRAP))
            put("ct", Base64.encodeToString(ct, Base64.NO_WRAP))
            if (fingerprint != null) {
                put("fp", Base64.encodeToString(fingerprint, Base64.NO_WRAP))
            }
        }.toString()
    }

    private fun loadWrapperKey(): SecretKey? {
        return try {
            val ks = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
            if (!ks.containsAlias(WRAPPER_KEY_ALIAS)) return null
            val entry = ks.getEntry(WRAPPER_KEY_ALIAS, null) as? KeyStore.SecretKeyEntry
                ?: return null
            entry.secretKey
        } catch (e: Exception) {
            throw RootKeyException("Failed to load wrapper key from AndroidKeyStore", e)
        }
    }

    private fun createOrLoadWrapperKey(): SecretKey {
        // Outside the try so loadWrapperKey's own RootKeyException ("Failed to load…")
        // surfaces unchanged instead of being re-wrapped as a creation failure.
        loadWrapperKey()?.let { return it }

        try {
            val builder = KeyGenParameterSpec.Builder(
                WRAPPER_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                // Threat model is "device at rest is stolen", not in-process app attack.
                .setUserAuthenticationRequired(false)

            // Not using setUnlockedDeviceRequired(true): generation fails on no-lock
            // devices and disabling the lock later permanently invalidates the key —
            // both are identity loss. See PR #57.

            val generator = KeyGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_AES,
                ANDROID_KEY_STORE,
            )
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                try {
                    builder.setIsStrongBoxBacked(true)
                    generator.init(builder.build())
                    val key = generator.generateKey()
                    metricCount(METRIC_WRAPPER_CREATED, mapOf("strongbox" to "true"))
                    return key
                } catch (_: Exception) {
                    // StrongBoxUnavailableException, ProviderException, or another StrongBox
                    // provisioning error — fall back to a non-StrongBox (still hardware-backed)
                    // key. Logged so the security downgrade is observable, not silent.
                    log("RootKeyStore: StrongBox unavailable, using non-StrongBox wrapper key")
                    builder.setIsStrongBoxBacked(false)
                }
            }
            generator.init(builder.build())
            val key = generator.generateKey()
            metricCount(METRIC_WRAPPER_CREATED, mapOf("strongbox" to "false"))
            return key
        } catch (e: Exception) {
            throw RootKeyException("Failed to create wrapper key in AndroidKeyStore", e)
        }
    }

    @Suppress("ArrayInDataClass")
    private data class Envelope(
        val v: Int,
        val alias: String,
        val iv: ByteArray,
        val ct: ByteArray,
        val fp: ByteArray?,
    )

    private fun parseEnvelope(raw: String, label: String): Envelope {
        val json = try {
            JSONObject(raw)
        } catch (e: Exception) {
            throw RootKeyException("Failed to parse $label envelope JSON", e)
        }
        val v = json.optInt("v", -1)
        if (v != ENVELOPE_VERSION) {
            throw RootKeyException("Unsupported $label envelope version: $v")
        }
        val alias = json.optString("alias", "")
        val ivStr = json.optString("iv", "")
        val ctStr = json.optString("ct", "")
        if (alias.isEmpty() || ivStr.isEmpty() || ctStr.isEmpty()) {
            throw RootKeyException("$label envelope missing required fields")
        }
        // Pinned to the only alias v1 can describe — a v2 wrapper key would gate via
        // the version check above. Catches a tampered envelope or one pointing at a
        // key the keystore can't load.
        if (alias != WRAPPER_KEY_ALIAS) {
            throw RootKeyException(
                "Envelope alias mismatch: $alias (expected $WRAPPER_KEY_ALIAS)",
            )
        }
        // Funnel Base64 failures through RootKeyException so the all-failures-through-
        // RootKeyException contract holds; callers depend on it for identity-load UX.
        val fpStr = json.optString("fp", "")
        val (iv, ct, fp) = try {
            Triple(
                Base64.decode(ivStr, Base64.NO_WRAP),
                Base64.decode(ctStr, Base64.NO_WRAP),
                if (fpStr.isEmpty()) null else Base64.decode(fpStr, Base64.NO_WRAP),
            )
        } catch (e: IllegalArgumentException) {
            throw RootKeyException("Failed to Base64-decode $label envelope iv/ct/fp fields", e)
        }
        return Envelope(v, alias, iv, ct, fp)
    }
}

open class RootKeyException(message: String, cause: Throwable? = null) :
    RuntimeException(message, cause) {
    open val phase: String get() = RootKeyStore.PHASE_ROOTKEY
}

/** No rootkey in either store, but the backend's databases exist: the key was
 *  lost, and generating one would be a new identity. */
class RootKeyMissingException :
    RootKeyException("Root key is missing but backend data exists; refusing to generate a new identity") {
    override val phase: String get() = RootKeyStore.PHASE_ROOTKEY_MISSING
}

/** Cached master key that does not belong to the rootkey it was loaded against —
 *  interesting enough to meter separately (it implies a rootkey change). */
private class FingerprintMismatchException :
    RuntimeException("masterkey fingerprint does not match rootkey")
