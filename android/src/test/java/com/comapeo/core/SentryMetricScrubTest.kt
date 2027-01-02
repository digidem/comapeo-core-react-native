package com.comapeo.core

import io.sentry.SentryAttributeType
import io.sentry.SentryLogEventAttributeValue
import io.sentry.SentryMetricsEvent
import io.sentry.SentryOptions
import io.sentry.protocol.SentryId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/** Mirror of the `isForbiddenMetric` cases in `src/__tests__/sentry-scrub.test.js`
 *  and `backend/lib/before-send.test.mjs` — the list is hand-mirrored across
 *  the four layers, so the assertions are too. */
class SentryMetricScrubTest {

    @Test
    fun forbiddenMetricNameIsRejected() {
        assertTrue(SentryMetricScrub.isForbiddenMetric("device.model", emptyMap()))
    }

    @Test
    fun forbiddenAttributeNameIsRejected() {
        assertTrue(
            SentryMetricScrub.isForbiddenMetric(
                "comapeo.app.exit",
                mapOf("project_id" to "abc123"),
            ),
        )
        assertTrue(
            SentryMetricScrub.isForbiddenMetric(
                "comapeo.app.exit",
                mapOf("locale" to "es_PE"),
            ),
        )
    }

    @Test
    fun keyTagNamesAreRejected() {
        assertTrue(
            SentryMetricScrub.isForbiddenMetric("comapeo.x", mapOf("rootkey" to "x")),
        )
        assertTrue(
            SentryMetricScrub.isForbiddenMetric("comapeo.x", mapOf("masterkey" to "x")),
        )
    }

    @Test
    fun coordinateShapedAttributeValueIsRejected() {
        assertTrue(
            SentryMetricScrub.isForbiddenMetric(
                "comapeo.app.exit",
                mapOf("note" to "lat=-12.05, lng=-77.03"),
            ),
        )
    }

    @Test
    fun ordinaryExitMetricAttributesPass() {
        assertFalse(
            SentryMetricScrub.isForbiddenMetric(
                ExitReasonsCollector.METRIC_NAME,
                mapOf(
                    SentryTags.EXIT_REASON to "anr",
                    SentryTags.EXIT_PROCESS_STATE to "foreground",
                    SentryTags.EXIT_SEVERITY to "error",
                    SentryTags.EXIT_INTENTIONAL to "false",
                    SentryTags.OEM_KILLER_SUSPECTED to "false",
                    SentryTags.UPTIME_BUCKET to "1h-6h",
                ),
            ),
        )
    }

    // ── The SDK's metric `beforeSend` hook ──────────────────────────

    private fun metric(name: String, vararg attributes: Pair<String, String>) =
        SentryMetricsEvent(SentryId(), 0.0, name, "counter", 1.0).apply {
            this.attributes = attributes.associate { (key, value) ->
                key to SentryLogEventAttributeValue(SentryAttributeType.STRING, value)
            }
        }

    private fun values(metric: SentryMetricsEvent?) = metric!!.attributes!!.mapValues { it.value.value }

    @Test
    fun hookStripsForbiddenAttributesAndKeepsTheMetric() {
        val scrubbed = SentryMetricScrub.scrub(
            metric(
                ExitReasonsCollector.METRIC_NAME,
                SentryTags.EXIT_REASON to "anr",
                "device.model" to "SM-A165M",
                "device.family" to "SM-A165M",
                "os.version" to "14",
                "project_id" to "abc123",
            ),
        )
        assertEquals(
            mapOf(SentryTags.EXIT_REASON to "anr", "device.family" to "Android"),
            values(scrubbed),
        )
    }

    @Test
    fun hookDropsAMetricWithAForbiddenNameOrACoordinateValue() {
        assertNull(SentryMetricScrub.scrub(metric("device.id")))
        assertNull(SentryMetricScrub.scrub(metric("comapeo.app.exit", "description" to "lat=-12.345")))
    }

    @Test
    fun installedHookRunsAfterOneThatWasAlreadySet() {
        val options = SentryOptions()
        options.metrics.setBeforeSend { metric, _ ->
            metric.setAttribute("os.version", SentryLogEventAttributeValue(SentryAttributeType.STRING, "14"))
            metric.setAttribute("host", SentryLogEventAttributeValue(SentryAttributeType.STRING, "kept"))
            metric
        }
        SentryMetricScrub.install(options)

        val sent = options.metrics.beforeSend!!.execute(metric("comapeo.x"), io.sentry.Hint())
        assertEquals(mapOf("host" to "kept"), values(sent))
    }

    @Test
    fun installingAgainLeavesTheHookAsItIs() {
        val options = SentryOptions()
        SentryMetricScrub.install(options)
        val installed = options.metrics.beforeSend
        SentryMetricScrub.install(options)

        assertSame(installed, options.metrics.beforeSend)
    }
}
