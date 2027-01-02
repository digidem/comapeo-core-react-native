package com.comapeo.core

import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.sentry.Sentry
import io.sentry.SentryItemType
import io.sentry.protocol.Contexts
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * What the foreground service's Sentry actually puts on the wire at the
 * diagnostic tier. Runs the real [SentryFgsBridge.init], so sentry-android's
 * own processors fill in the device, OS and app contexts, and reads each
 * envelope as it is handed to the transport. The DSN points at nothing.
 */
@RunWith(AndroidJUnit4::class)
class SentryFgsBridgeTierTest {

    private lateinit var sent: SentEnvelopes

    @Before
    fun setUp() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        // An earlier run's unsent envelopes would be re-sent on init and read as this run's.
        File(context.cacheDir, "sentry").deleteRecursively()
        SentryFgsBridge.init(
            context,
            SentryConfig(dsn = "https://key@localhost/1", environment = "test", release = "0.0.0+test"),
            applicationUsageData = false,
        )
        sent = SentEnvelopes()
    }

    @After
    fun tearDown() {
        Sentry.close()
        SentryFgsBridge.resetForTests()
    }

    @Test
    fun warningCarriesOnlyTheDiagnosticTierContexts() {
        SentryFgsBridge.captureMessage("tier test", level = "warning")

        val event = sent.awaitItem(SentryItemType.Event).getEvent(serializer)!!
        assertTrimmedToDiagnosticTier(event.contexts)
    }

    @Test
    fun bootTransactionCarriesOnlyTheDiagnosticTierContexts() {
        SentryFgsBridge.finishSpan(SentryFgsBridge.startBootTransaction(), "ok")

        val transaction = sent.awaitItem(SentryItemType.Transaction).getTransaction(serializer)!!
        assertEquals("comapeo.boot", transaction.transaction)
        assertTrimmedToDiagnosticTier(transaction.contexts)
    }

    @Test
    fun metricCarriesNoDeviceModelOrOsVersion() {
        SentryFgsBridge.countMetric("comapeo.test.tier")
        SentryFgsBridge.flush(2_000)

        val metric = sent.awaitMetric()
        assertEquals("comapeo.test.tier", metric.getString("name"))
        // Proves sentry-android's own attributes were added before the scrub.
        assertEquals("Android", metric.attribute("os.name"))
        assertNull(metric.attribute("device.model"))
        assertNull(metric.attribute("os.version"))
        assertEquals("Android", metric.attribute("device.family"))
    }

    private fun assertTrimmedToDiagnosticTier(contexts: Contexts) {
        val device = contexts.device!!
        // Proves sentry-android's own enrichment ran before the trim.
        assertEquals(Build.MODEL, device.model)
        assertEquals("Android", device.family)
        assertNull(device.id)
        assertNull(device.timezone)
        assertNull(device.locale)
        assertNull(device.screenWidthPixels)
        assertNull(device.screenHeightPixels)
        assertNull(device.screenDensity)
        assertNull(device.screenDpi)
        assertNull(device.batteryLevel)
        assertNull(device.freeMemory)
        val os = contexts.operatingSystem!!
        assertEquals(Build.VERSION.RELEASE, os.version)
        assertNull(os.kernelVersion)
        assertNull(os.build)
        val app = contexts.app!!
        assertNotNull(app.appIdentifier)
        assertNull(app.appName)
        assertNull(app.permissions)
    }

    private val serializer get() = Sentry.getCurrentScopes().options.serializer
}
