/**
 * RN-side Sentry metrics layer.
 *
 * Thin wrappers around `Sentry.metrics.*` that:
 *   - inject the shared `platform` attribute on every metric so a call
 *     site can never forget it;
 *   - attach the low-cardinality `device_class` / `os_major` tags to the
 *     duration metrics (Application Metrics bills by volume, not
 *     cardinality, so one metric with all the attributes you'd slice by
 *     beats a primary + `.by_device` split — group-by slices at query
 *     time). `method` stays usage-gated for privacy, not cardinality
 *     (client timeouts carry it regardless);
 *   - no-op entirely when Sentry is off;
 *   - run a defensive `beforeSendMetric` filter that drops any emission
 *     carrying a forbidden attribute.
 */
import { Platform } from "react-native";
import * as Sentry from "@sentry/react-native";

import {
  readSentryConfig,
  readSentryPreferencesAtLaunch,
} from "./ComapeoCoreModule.js";
import type { SentryDeviceTags } from "./sentry.js";
import { isForbiddenMetric } from "./sentry-scrub.js";

type MetricAttributes = Record<string, string | number | boolean>;

const platformTag = Platform.OS;

// Device tags + usage tier are snapshot-at-boot (native Constants that can't
// change in-process), memoised lazily on first metric so nothing reads the
// native module at import time — this file is imported by ComapeoCoreModule
// before its `nativeModule` binding is initialised.
let deviceTagsSnapshot: SentryDeviceTags | null | undefined;
let usageDataSnapshot: boolean | undefined;

/**
 * Opt-in tier for usage-revealing dimensions (the RPC `method` breakdown).
 * Snapshot-at-boot; restart-to-activate.
 */
function usageDataEnabled(): boolean {
  return (usageDataSnapshot ??=
    readSentryPreferencesAtLaunch().applicationUsageData);
}

function deviceTags(): { device_class: string; os_major: string } {
  if (deviceTagsSnapshot === undefined) {
    deviceTagsSnapshot = readSentryConfig().deviceTags ?? null;
  }
  const tags = deviceTagsSnapshot;
  return {
    device_class: tags?.deviceClass ?? "unknown",
    os_major: tags?.osMajor ?? `${platformTag}.0`,
  };
}

function sentryUp(): boolean {
  const isInitialized = (Sentry as unknown as { isInitialized?: () => boolean })
    .isInitialized;
  return typeof isInitialized !== "function" || isInitialized();
}

const metricsApi = (): {
  distribution?: (
    name: string,
    value: number,
    data?: { unit?: string; attributes?: MetricAttributes },
  ) => void;
  count?: (
    name: string,
    value: number,
    data?: { attributes?: MetricAttributes },
  ) => void;
  gauge?: (
    name: string,
    value: number,
    data?: { unit?: string; attributes?: MetricAttributes },
  ) => void;
} | null => {
  const api = (Sentry as unknown as { metrics?: unknown }).metrics;
  return (api as ReturnType<typeof metricsApi>) ?? null;
};

function withPlatform(attributes: MetricAttributes): MetricAttributes {
  return { platform: platformTag, ...attributes };
}

/** No-op when Sentry is off or the metric trips the forbidden filter. */
function distribution(
  name: string,
  value: number,
  unit: string,
  attributes: MetricAttributes,
): void {
  if (!sentryUp()) return;
  const attrs = withPlatform(attributes);
  if (isForbiddenMetric(name, attrs)) return;
  metricsApi()?.distribution?.(name, value, { unit, attributes: attrs });
}

function count(name: string, attributes: MetricAttributes): void {
  if (!sentryUp()) return;
  const attrs = withPlatform(attributes);
  if (isForbiddenMetric(name, attrs)) return;
  metricsApi()?.count?.(name, 1, { attributes: attrs });
}

function gauge(
  name: string,
  value: number,
  unit: string,
  attributes: MetricAttributes,
): void {
  if (!sentryUp()) return;
  const attrs = withPlatform(attributes);
  if (isForbiddenMetric(name, attrs)) return;
  metricsApi()?.gauge?.(name, value, { unit, attributes: attrs });
}

/**
 * Classify an RPC *failure* into the bounded `status` tag (`error` /
 * `timeout`). `timeout` means the client gave up waiting (rpc-reflector's
 * `RPC_TIMEOUT`); a timeout error the backend answered with is an `error`.
 * Only call this on the reject path; the success path records `"ok"`
 * directly. A falsy rejection reason still counts as a failure (never `ok`).
 */
export function rpcStatusFor(error: unknown): string {
  const isRpcTimeout =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "RPC_TIMEOUT";
  return isRpcTimeout ? "timeout" : "error";
}

/**
 * Record an RPC client call — end-to-end client-observed latency. One
 * distribution carrying `status` + device tags, plus `method` when the usage
 * tier is on. Sentry Application Metrics bills by volume, not cardinality, so a
 * single high-cardinality series beats a primary + `.by_device` split: slice by
 * `method` or `device_class` (or both) with group-by at query time. `method`
 * stays usage-gated for privacy, not cardinality, except on a timeout: a
 * failure report, not a usage trail. `extra` carries the timeout-only
 * `backend_state` / `backend_state_changed` attributes.
 */
export function rpcClientMetric(
  method: string,
  status: string,
  ms: number,
  extra?: MetricAttributes,
): void {
  const attrs: MetricAttributes = { status, ...deviceTags(), ...extra };
  if (usageDataEnabled() || status === "timeout") attrs.method = method;
  distribution("comapeo.rpc.client.duration_ms", ms, "millisecond", attrs);
}

/** Exposed for tests + the gauge/count primitives if a host needs them. */
export const __metricsInternals = { distribution, count, gauge };
