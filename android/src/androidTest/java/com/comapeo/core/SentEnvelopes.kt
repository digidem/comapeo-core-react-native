package com.comapeo.core

import io.sentry.Sentry
import io.sentry.SentryEnvelope
import io.sentry.SentryEnvelopeItem
import io.sentry.SentryItemType
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArrayList

/** Records each envelope the running SDK hands to its transport. */
internal class SentEnvelopes {
    private val envelopes = CopyOnWriteArrayList<SentryEnvelope>()

    init {
        Sentry.getCurrentScopes().options.setBeforeEnvelopeCallback { envelope, _ -> envelopes.add(envelope) }
    }

    fun awaitItem(type: SentryItemType): SentryEnvelopeItem {
        val deadline = System.currentTimeMillis() + 5_000
        while (true) {
            envelopes.flatMap { it.items }.firstOrNull { it.header.type == type }?.let { return it }
            check(System.currentTimeMillis() < deadline) { "no $type item was sent" }
            Thread.sleep(50)
        }
    }

    fun awaitMetric(): JSONObject {
        awaitItem(SentryItemType.TraceMetric)
        return metrics().first()
    }

    /** Metrics sent so far, as raw JSON: sentry-java 8.44.0's metric deserializer never returns. */
    fun metrics(): List<JSONObject> =
        envelopes.flatMap { it.items }
            .filter { it.header.type == SentryItemType.TraceMetric }
            .flatMap { item ->
                val items = JSONObject(String(item.data)).getJSONArray("items")
                (0 until items.length()).map(items::getJSONObject)
            }
}

internal fun JSONObject.attribute(name: String): Any? =
    getJSONObject("attributes").optJSONObject(name)?.opt("value")
