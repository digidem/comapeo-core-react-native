package com.comapeo.core

import io.sentry.Hint
import io.sentry.SentryAttributeType
import io.sentry.SentryLogEventAttributeValue
import io.sentry.SentryMetricsEvent
import io.sentry.SentryOptions

/**
 * Forbidden-name/value gate for metrics emitted through the native SDK,
 * mirroring the `isForbiddenMetric` check the JS/Node paths run.
 * Hand-mirrored from `src/sentry-scrub.ts` and `backend/before-send.js`
 * (three module systems, so no build-time copy is practical) — keep the
 * lists in lock-step; each file points at the others.
 */
internal object SentryMetricScrub {
    private val FORBIDDEN_METRIC_TAG_NAMES = setOf(
        "device.model",
        "device.id",
        "device.manufacturer",
        "os.version",
        "screen.resolution",
        "screen.density",
        "screen.dpi",
        "locale",
        "timezone",
        "project_id",
        "peer_id",
        "peer_count",
        "rootkey",
        "masterkey",
    )

    private val FORBIDDEN_METRIC_VALUE_PATTERNS = listOf(
        Regex(
            """\b(?:latitude|longitude|lat|lng|lon)\b\s*(?:["']\s*)?[:=]\s*-?\d+(?:\.\d+)?""",
            RegexOption.IGNORE_CASE,
        ),
    )

    /**
     * `true` when a metric should be dropped: its name or any attribute name
     * is on the forbidden list, or any attribute value matches a forbidden
     * pattern (defensive gate).
     */
    fun isForbiddenMetric(name: String, attributes: Map<String, Any>): Boolean {
        if (name in FORBIDDEN_METRIC_TAG_NAMES) return true
        for ((tagName, tagValue) in attributes) {
            if (tagName in FORBIDDEN_METRIC_TAG_NAMES) return true
            if (FORBIDDEN_METRIC_VALUE_PATTERNS.any { it.containsMatchIn(tagValue.toString()) }) {
                return true
            }
        }
        return false
    }

    /** Makes [scrub] the last step of the SDK's metric `beforeSend`, after any hook already set. Idempotent. */
    fun install(options: SentryOptions) {
        val current = options.metrics.beforeSend
        if (current is ScrubLast) return
        options.metrics.beforeSend = ScrubLast(current)
    }

    private class ScrubLast(
        private val previous: SentryOptions.Metrics.BeforeSendMetricCallback?,
    ) : SentryOptions.Metrics.BeforeSendMetricCallback {
        override fun execute(metric: SentryMetricsEvent, hint: Hint): SentryMetricsEvent? {
            val kept = if (previous == null) metric else previous.execute(metric, hint)
            return kept?.let(::scrub)
        }
    }

    /** Strips forbidden attribute names instead of dropping the metric,
     *  because the SDK itself puts `device.model` and `os.version` on every one. */
    fun scrub(metric: SentryMetricsEvent): SentryMetricsEvent? {
        if (metric.name in FORBIDDEN_METRIC_TAG_NAMES) return null
        val kept = metric.attributes?.filterKeys { it !in FORBIDDEN_METRIC_TAG_NAMES }
            ?: return metric
        for (attribute in kept.values) {
            val value = attribute.value as? String ?: continue
            if (FORBIDDEN_METRIC_VALUE_PATTERNS.any { it.containsMatchIn(value) }) return null
        }
        metric.attributes = kept
        // The SDK sets it to the first word of the model, often the whole model name.
        if (FAMILY_ATTRIBUTE in kept) {
            metric.setAttribute(
                FAMILY_ATTRIBUTE,
                SentryLogEventAttributeValue(SentryAttributeType.STRING, "Android"),
            )
        }
        return metric
    }

    private const val FAMILY_ATTRIBUTE = "device.family"
}
