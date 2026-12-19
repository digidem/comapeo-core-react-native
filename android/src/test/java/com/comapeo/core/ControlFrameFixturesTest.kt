package com.comapeo.core

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.File
import java.util.Base64

/** The fixtures shared with the backend and Swift tests: test-support/protocol/README.md. */
internal object ProtocolFixtures {
    val controlFrames: JSONObject by lazy { JSONObject(file("control-frames.json").readText()) }

    val nodeToNativeCases: List<JSONObject> by lazy {
        val cases = controlFrames.getJSONArray("nodeToNative")
        (0 until cases.length()).map(cases::getJSONObject)
    }

    // Gradle runs unit tests from the module directory, which the integration
    // app reaches through a node_modules symlink, hence `canonicalFile`.
    private fun file(name: String): File {
        val start = File(System.getProperty("user.dir")!!).canonicalFile
        return generateSequence(start) { it.parentFile }
            .map { File(it, "test-support/protocol/$name") }
            .firstOrNull(File::isFile)
            ?: error("test-support/protocol/$name not found above $start")
    }

    fun wireText(case: JSONObject): String {
        if (case.has("raw")) return case.getString("raw")
        return when (val frame = case.get("frame")) {
            is String -> JSONObject.quote(frame)
            else -> frame.toString()
        }
    }

    /** JSON as plain Kotlin values, so two documents compare regardless of key order. */
    fun plain(value: Any?): Any? = when (value) {
        is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
        is JSONArray -> (0 until value.length()).map { plain(value.get(it)) }
        is Number -> value.toDouble()
        else -> value
    }

    fun expected(case: JSONObject): JSONObject =
        case.optJSONObject("decodedKotlin") ?: case.getJSONObject("decoded")

    /** No `else`: a new [ControlFrame] subclass must be given its wire name here. */
    fun wireType(frame: ControlFrame): String? = when (frame) {
        ControlFrame.Started -> "started"
        ControlFrame.Ready -> "ready"
        ControlFrame.Stopping -> "stopping"
        is ControlFrame.Error -> "error"
        is ControlFrame.MasterKey -> "master-key"
        is ControlFrame.SentryEvent -> "sentry-event"
        is ControlFrame.SentryEnvelope -> "sentry-envelope"
        is ControlFrame.Malformed -> null
    }

    fun strings(array: JSONArray): Set<String> =
        (0 until array.length()).map(array::getString).toSet()
}

@RunWith(Parameterized::class)
class ControlFrameFixturesTest(private val name: String, private val case: JSONObject) {

    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun cases(): List<Array<Any>> =
            ProtocolFixtures.nodeToNativeCases.map { arrayOf(it.getString("name"), it) }
    }

    @Test
    fun parsesAsTheFixtureSays() {
        val expected = ProtocolFixtures.expected(case)
        val frame = ControlFrame.parse(ProtocolFixtures.wireText(case))

        if (expected.has("malformed")) {
            assertTrue("expected Malformed, got $frame", frame is ControlFrame.Malformed)
            val detail = (frame as ControlFrame.Malformed).detail
            val fragment = expected.getString("malformed")
            assertTrue("detail \"$detail\" should contain \"$fragment\"", detail.contains(fragment))
            return
        }
        assertEquals(expected.getString("type"), ProtocolFixtures.wireType(frame))
        when (frame) {
            ControlFrame.Started, ControlFrame.Ready, ControlFrame.Stopping -> {}
            is ControlFrame.Error -> {
                assertEquals(expected.getString("phase"), frame.phase)
                assertEquals(expected.getString("message"), frame.message)
            }
            is ControlFrame.MasterKey -> assertEquals(expected.getString("masterKey"), frame.base64)
            is ControlFrame.SentryEvent -> assertEquals(
                ProtocolFixtures.plain(expected.getJSONObject("payload")),
                ProtocolFixtures.plain(JSONObject(frame.payloadJson)),
            )
            is ControlFrame.SentryEnvelope -> assertEquals(expected.getString("data"), frame.data)
            is ControlFrame.Malformed -> throw AssertionError("unreachable: ${frame.detail}")
        }
    }
}

@RunWith(Parameterized::class)
class MasterKeyFixturesTest(private val name: String, private val case: JSONObject) {

    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun cases(): List<Array<Any>> = ProtocolFixtures.nodeToNativeCases
            .filter { it.has("acceptedKeyHex") }
            .map { arrayOf(it.getString("name"), it) }
    }

    @Test
    fun keyCheckAcceptsOrDropsAsTheFixtureSays() {
        val frame = ControlFrame.parse(ProtocolFixtures.wireText(case)) as ControlFrame.MasterKey

        // `android.util.Base64` is not on the JVM; the JDK decoder is also standard base64.
        val key = MasterKeyFrame.decode(frame.base64) { Base64.getDecoder().decode(it) }

        val expectedHex = if (case.isNull("acceptedKeyHex")) null else case.getString("acceptedKeyHex")
        assertEquals(expectedHex, key?.joinToString("") { "%02x".format(it) })
    }
}

class ControlFrameFixtureCoverageTest {

    @Test
    fun everyNodeToNativeTypeHasACaseThatParsesToIt() {
        val parsedTypes = ProtocolFixtures.nodeToNativeCases
            .mapNotNull { ProtocolFixtures.wireType(ControlFrame.parse(ProtocolFixtures.wireText(it))) }
            .toSet()

        val types = ProtocolFixtures.controlFrames.getJSONObject("types")
        assertEquals(ProtocolFixtures.strings(types.getJSONArray("nodeToNative")), parsedTypes)
    }

    @Test
    fun everyDisagreementCarriesANote() {
        for (case in ProtocolFixtures.nodeToNativeCases) {
            if (case.has("decodedKotlin") || case.has("decodedSwift")) {
                val name = case.getString("name")
                assertTrue("$name: needs both decodedKotlin and decodedSwift",
                    case.has("decodedKotlin") && case.has("decodedSwift") && !case.has("decoded"))
                assertTrue("$name: needs a note", case.optString("note").isNotEmpty())
            }
        }
    }
}
