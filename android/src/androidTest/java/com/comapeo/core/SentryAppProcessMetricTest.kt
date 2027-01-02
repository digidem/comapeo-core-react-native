package com.comapeo.core

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.sentry.Sentry
import io.sentry.android.core.SentryAndroid
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * A native metric from the app process, where `@sentry/react-native` starts
 * sentry-android and the module can only add its scrub afterwards.
 */
@RunWith(AndroidJUnit4::class)
class SentryAppProcessMetricTest {

    @After
    fun tearDown() {
        Sentry.close()
        SentryMetricEmit.resetForTests()
    }

    @Test
    fun exitMetricCarriesNoDeviceModelOrOsVersion() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        File(context.cacheDir, "sentry").deleteRecursively()
        SentryAndroid.init(context) { options -> options.dsn = "https://key@localhost/1" }
        val sent = SentEnvelopes()

        SentryMetricScrub.install(Sentry.getCurrentScopes().options)
        SentryMetricEmit.count(ExitReasonsCollector.METRIC_NAME, mapOf(SentryTags.EXIT_REASON to "anr"))
        Sentry.flush(2_000)

        val metric = sent.awaitMetric()
        assertEquals("anr", metric.attribute(SentryTags.EXIT_REASON))
        // Proves sentry-android's own attributes were added before the scrub.
        assertEquals("Android", metric.attribute("os.name"))
        assertNull(metric.attribute("device.model"))
        assertNull(metric.attribute("os.version"))
        assertEquals("Android", metric.attribute("device.family"))
    }
}
