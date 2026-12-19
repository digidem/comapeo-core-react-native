package com.comapeo.core

import android.content.Context
import android.content.ContextWrapper
import io.sentry.EventProcessor
import io.sentry.Hint
import io.sentry.ITransportFactory
import io.sentry.NoOpLogger
import io.sentry.Sentry
import io.sentry.SentryAttribute
import io.sentry.SentryAttributes
import io.sentry.SentryBaseEvent
import io.sentry.SentryEnvelope
import io.sentry.SentryEvent
import io.sentry.SentryItemType
import io.sentry.SentryMetricsEvent
import io.sentry.SentryOptions
import io.sentry.android.core.BuildInfoProvider
import io.sentry.android.core.SentryAndroidOptions
import io.sentry.metrics.SentryMetricsParameters
import io.sentry.protocol.App
import io.sentry.protocol.Device
import io.sentry.protocol.OperatingSystem
import io.sentry.protocol.SentryTransaction
import io.sentry.transport.ITransport
import io.sentry.transport.RateLimiter
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.TimeZone
import java.util.concurrent.CopyOnWriteArrayList

/**
 * [SentryFgsBridge.installBeforeSendHooks] run through sentry-java's own
 * client: a real capture, its event-processor loop and its `beforeSend*`
 * calls, with a recording transport in place of the network. Assertions are
 * on what reaches the transport.
 *
 * `SentryAndroid.init` cannot run on the JVM (it needs `SystemClock`), so
 * [initSentry] repeats the one thing it does that matters here: it adds the
 * SDK's enrichment processor AFTER the caller's options callback. Metrics go
 * through the real `DefaultAndroidEventProcessor`. For events and
 * transactions that class also needs `SystemClock`, so [SdkEnrichment] fills
 * the contexts itself, under the same rule (only when absent).
 * `SentryFgsBridgeTierTest` (androidTest) covers the real init on a device.
 */
class SentryFgsBeforeSendHooksTest {

    private val envelopes = CopyOnWriteArrayList<SentryEnvelope>()
    private lateinit var options: SentryOptions

    @After
    fun tearDown() {
        SentryFgsBridge.resetForTests()
        Sentry.close()
    }

    @Test
    fun diagnosticTierWarningIsTrimmedAfterSdkEnrichment() {
        initSentry(applicationUsageData = false)
        SentryFgsBridge.captureMessage("comapeo: backend process-name detection failed", level = "warning")

        val event = sentEvents().single()
        val device = event.contexts.device!!
        assertEquals("the SDK's enrichment must have run", "SM-A165M", device.model)
        assertEquals("Android", device.family)
        assertNull(device.id)
        assertNull(device.timezone)
        assertNull(device.screenWidthPixels)
        assertNull(device.screenHeightPixels)
        assertNull(device.screenDensity)
        assertNull(device.screenDpi)
        assertNull(device.batteryLevel)
        assertEquals(128L * (1L shl 30), device.storageSize)
        val os = event.contexts.operatingSystem!!
        assertEquals("14", os.version)
        assertNull(os.kernelVersion)
        assertNull(os.build)
        val app = event.contexts.app!!
        assertEquals("com.comapeo", app.appIdentifier)
        assertNull(app.appName)
        assertNull(app.permissions)
    }

    @Test
    fun diagnosticTierBootTransactionIsTrimmedAfterSdkEnrichment() {
        initSentry(applicationUsageData = false)
        SentryFgsBridge.finishSpan(SentryFgsBridge.startBootTransaction(), "ok")

        val transaction = sentTransactions().single()
        assertEquals("comapeo.boot", transaction.transaction)
        val device = transaction.contexts.device!!
        assertEquals("the SDK's enrichment must have run", "SM-A165M", device.model)
        assertEquals("Android", device.family)
        assertNull(device.id)
        assertNull(device.timezone)
        assertNull(device.screenWidthPixels)
        assertEquals(128L * (1L shl 30), device.storageSize)
        assertNull(transaction.contexts.operatingSystem!!.kernelVersion)
        assertNull(transaction.contexts.app!!.appName)
    }

    @Test
    fun errorKeepsTheSdkDeviceContextWithFamilyNormalised() {
        initSentry(applicationUsageData = false)
        SentryFgsBridge.captureMessage("comapeo: FGS stop timeout fired", level = "error")

        val device = sentEvents().single().contexts.device!!
        assertEquals("Android", device.family)
        assertEquals(DEVICE_ID, device.id)
        assertNotNull(device.screenWidthPixels)
    }

    @Test
    fun usageTierKeepsScreenAndTimezoneButNotDeviceId() {
        initSentry(applicationUsageData = true)
        SentryFgsBridge.captureMessage("comapeo: backend process-name detection failed", level = "warning")

        val device = sentEvents().single().contexts.device!!
        assertEquals(1080, device.screenWidthPixels)
        assertEquals("America/Manaus", device.timezone!!.id)
        assertNull(device.id)
    }

    @Test
    fun attributesTheSdkAddsToAMetricAreScrubbed() {
        initSentry(applicationUsageData = false)
        SentryFgsBridge.countMetric("comapeo.rootkey.load", mapOf("outcome" to "ok"))

        val attributes = sentMetricAttributes().single()
        assertEquals("the SDK's enrichment must have run", "Android", attributes["os.name"])
        assertFalse(attributes.containsKey("device.model"))
        assertFalse(attributes.containsKey("os.version"))
        assertEquals("Android", attributes["device.family"])
        assertEquals("ok", attributes["outcome"])
    }

    // ExitReasonsCollector emits through Sentry.metrics() directly, past the
    // gate in SentryFgsBridge.countMetric.
    @Test
    fun forbiddenAttributeOnADirectMetricIsStripped() {
        initSentry(applicationUsageData = false)
        emitDirectly("comapeo.app.exit", "exit.reason" to "anr", "project_id" to "abc123")

        val attributes = sentMetricAttributes().single()
        assertFalse(attributes.containsKey("project_id"))
        assertEquals("anr", attributes["exit.reason"])
    }

    @Test
    fun directMetricWithAForbiddenNameOrValueIsDropped() {
        initSentry(applicationUsageData = false)
        emitDirectly("comapeo.app.exit", "description" to "lat=-12.345")
        emitDirectly("device.id")

        assertTrue(sentMetricAttributes().isEmpty())
    }

    private fun emitDirectly(name: String, vararg attributes: Pair<String, String>) {
        val attrs = attributes.map { (k, v) -> SentryAttribute.stringAttribute(k, v) }.toTypedArray()
        Sentry.metrics().count(name, 1.0, null, SentryMetricsParameters.create(SentryAttributes.of(*attrs)))
    }

    private fun initSentry(applicationUsageData: Boolean) {
        val transport = object : ITransport {
            override fun send(envelope: SentryEnvelope, hint: Hint) {
                envelopes.add(envelope)
            }
            override fun flush(timeoutMillis: Long) {}
            override fun getRateLimiter(): RateLimiter? = null
            override fun close(isRestarting: Boolean) {}
            override fun close() {}
        }
        Sentry.init { options: SentryOptions ->
            options.dsn = "https://abc@sentry.io/1"
            options.tracesSampleRate = 0.0
            options.setTransportFactory(ITransportFactory { _, _ -> transport })
            SentryFgsBridge.installBeforeSendHooks(options, applicationUsageData)
            options.addEventProcessor(SdkEnrichment(defaultAndroidEventProcessor()))
            this.options = options
        }
        SentryFgsBridge.markInitializedForTests()
    }

    private fun sentEvents(): List<SentryEvent> =
        sentItems(SentryItemType.Event).map { it.getEvent(options.serializer)!! }

    private fun sentTransactions(): List<SentryTransaction> =
        sentItems(SentryItemType.Transaction).map { it.getTransaction(options.serializer)!! }

    /** Read from the raw payload: sentry-java 8.44.0's metric deserializer never returns. */
    private fun sentMetricAttributes(): List<Map<String, Any?>> {
        // Metrics are batched; events and transactions reach the transport synchronously.
        Sentry.flush(2_000)
        return sentItems(SentryItemType.TraceMetric).flatMap { item ->
            val metrics = JSONObject(String(item.data)).getJSONArray("items")
            (0 until metrics.length()).map { i ->
                val attributes = metrics.getJSONObject(i).getJSONObject("attributes")
                attributes.keys().asSequence().associateWith { attributes.getJSONObject(it).opt("value") }
            }
        }
    }

    private fun sentItems(type: SentryItemType) =
        envelopes.flatMap { it.items }.filter { it.header.type == type }

    /** The class is package-private; its metric overload reads only `Build` fields. */
    private fun defaultAndroidEventProcessor(): EventProcessor {
        val context = object : ContextWrapper(null) {
            override fun getApplicationContext(): Context = this
        }
        return Class.forName("io.sentry.android.core.DefaultAndroidEventProcessor")
            .getDeclaredConstructor(
                Context::class.java,
                BuildInfoProvider::class.java,
                SentryAndroidOptions::class.java,
            )
            .apply { isAccessible = true }
            .newInstance(context, BuildInfoProvider(NoOpLogger.getInstance()), SentryAndroidOptions())
            as EventProcessor
    }

    /**
     * Fills device/os/app with fields sentry-android 8.44.0 sets on a real
     * device. `family` is the first word of the model, as the SDK computes it.
     */
    private class SdkEnrichment(private val android: EventProcessor) : EventProcessor {
        override fun process(event: SentryEvent, hint: Hint): SentryEvent = event.also(::fill)

        override fun process(transaction: SentryTransaction, hint: Hint): SentryTransaction =
            transaction.also(::fill)

        override fun process(event: SentryMetricsEvent, hint: Hint): SentryMetricsEvent? =
            android.process(event, hint)

        private fun fill(event: SentryBaseEvent) {
            val contexts = event.contexts
            if (contexts.device == null) {
                contexts.setDevice(
                    Device().apply {
                        manufacturer = "samsung"
                        brand = "samsung"
                        model = "SM-A165M"
                        family = "SM-A165M"
                        id = DEVICE_ID
                        storageSize = 112_822_583_296L
                        screenWidthPixels = 1080
                        screenHeightPixels = 2340
                        screenDensity = 2.8125f
                        screenDpi = 450
                        timezone = TimeZone.getTimeZone("America/Manaus")
                        batteryLevel = 64f
                    },
                )
            }
            if (contexts.operatingSystem == null) {
                contexts.setOperatingSystem(
                    OperatingSystem().apply {
                        name = "Android"
                        version = "14"
                        kernelVersion = "5.15.148-android13-8"
                        build = "UP1A.231005.007.A165MUBS3AXK1"
                    },
                )
            }
            if (contexts.app == null) {
                contexts.setApp(
                    App().apply {
                        appIdentifier = "com.comapeo"
                        appName = "CoMapeo"
                        permissions = mapOf("ACCESS_FINE_LOCATION" to "granted")
                    },
                )
            }
        }
    }

    private companion object {
        const val DEVICE_ID = "5a0e6d1c-9c5f-4f0e-8a51-2f4e1f1f7c11"
    }
}
