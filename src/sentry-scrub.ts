/**
 * Shared PII scrubber and forbidden-metric filter
 * for the RN side. The Node side keeps a hand-mirrored copy in
 * `backend/before-send.js` (the two run in different module systems —
 * ESM-via-rollup vs the RN bundle — so a build-time copy isn't
 * practical). Keep the two regex lists in lock-step; each file points
 * at the other.
 *
 * Scrubbing is defence-in-depth: the real fix is to never capture
 * sensitive data at the call site. This net catches a malicious or
 * buggy host (and our own mistakes) before a payload leaves the device.
 *
 * What it redacts (and the false-positive trade-off):
 *   - Explicit `rootKey` / `masterKey` markers (key=value / JSON /
 *     util.inspect / prose). The value may be quoted — a logged init frame
 *     (`{"rootKey":"…"}`) and a console.warn'd message object
 *     (`rootKey: '…'`) are the realistic leak shapes, and both quote the
 *     value.
 *   - Object fields whose KEY is rootKey/masterKey (any separator) are redacted
 *     regardless of value type or encoding. Filtering on the key name is
 *     what makes this robust: every place the key's value exists in JS it
 *     sits next to its field name (the init frame is the only wire
 *     crossing), and a key-based rule keeps working if the value's
 *     encoding ever changes (it has before — the legacy app stored it as
 *     hex, see android LegacyRootKeyDecoder).
 *   - Object fields whose KEY is lat/lng/latitude/longitude are redacted
 *     regardless of value type — a numeric `{latitude: 12.3}` is the most
 *     likely capture shape and value-only scrubbing would miss it.
 *   - `lat=`/`lng=`/`latitude:`/`longitude:` markers redact the numeric
 *     value that follows. A sentence like "latitude: unknown" is
 *     redacted to "latitude: [redacted]" — harmless over-redaction.
 *   - HTTP breadcrumb URLs are reduced to host-only, dropping path +
 *     query: "https://cloud.comapeo.app/projects/abc?token=x"
 *     → "https://cloud.comapeo.app". We lose the path detail but keep
 *     "all requests to host X are failing" diagnosability.
 */
import type {
  Breadcrumb,
  Event,
  ReactNativeOptions,
} from "@sentry/react-native";

const REDACTED = "[redacted]";

/**
 * Patterns that, when matched anywhere in a string, get the match
 * replaced with `[redacted]`. Global so every occurrence in a field is
 * scrubbed.
 */
const SCRUB_PATTERNS: RegExp[] = [
  // Explicit rootKey markers (key=value, JSON, util.inspect, prose). The
  // optional quote AFTER the separator is load-bearing: it reaches the
  // quoted values in `{"rootKey":"…"}` (a logged init frame) and
  // `rootKey: '…'` (a console-formatted message object). The value stops
  // at a field delimiter (whitespace, `,;&`, quote) so co-located fields
  // in a compact string like `rootKey=abc,method=x` survive. The leading
  // `\w*` reaches identifiers that only end in the marker — `cachedMasterKey`
  // is a real local in backend/index.js — while the trailing `\b` still
  // keeps innocent words like `masterkeyboard` out.
  // A Buffer or typed array printed by util.inspect or JSON is redacted whole,
  // and to the end of the string when its closer was cut off.
  /\b\w*(?:root|master)[_-]?key\b\s*(?:["']\s*)?[:=]\s*["']?(?:<Buffer[^>]*>?|(?:\w*Array\(\d+\)\s*)?\[[^\]]*\]?|\{[^}]*\}?|[^\s,;&"']+)/gi,
  // NOTE: there is deliberately NO value-shape rule for bare (unmarked)
  // rootkey-like tokens. A broad base64 rule over-matched trace ids and
  // type names, and an exact-shape rule is coupled to one encoding of the
  // value — but the key exists as a base64 string only inside the init
  // frame (always adjacent to its `rootKey` field name, covered above);
  // everywhere else it is a Buffer, whose accidental serialisations (hex
  // dump, byte array) no base64 rule would match anyway. The defence for
  // bare values is at the capture sites: IPC code must never log frame
  // payloads (see backend/lib/simple-rpc.js).
  // Latitude / longitude markers followed by a number. `lon` is the field
  // name @comapeo/schema observations actually use. Optional quote between
  // key and separator so JSON-serialized coordinates (`"lat":-12.3`) match.
  /\b(?:latitude|longitude|lat|lng|lon)\b\s*(?:["']\s*)?[:=]\s*-?\d+(?:\.\d+)?/gi,
];

/** Object keys whose value is a raw coordinate or one of the device keys —
 *  redacted regardless of value type or encoding. */
const SENSITIVE_KEY_PATTERN =
  /^(lat|lng|lon|latitude|longitude|\w*(root|master)[_-]?key)$/i;

/** Tag names/values that must never ride on a metric. The native metric
 *  paths keep hand-mirrored copies of this list in
 *  `android/src/main/java/com/comapeo/core/SentryMetricScrub.kt` and
 *  `ios/SentryMetricScrub.swift` — keep all four in lock-step. */
const FORBIDDEN_METRIC_TAG_NAMES = new Set([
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
]);

/** Forbidden tag *values* — lat/lng shapes. (No bare-token value rule
 *  here either; see the SCRUB_PATTERNS note above.) */
const FORBIDDEN_METRIC_VALUE_PATTERNS: RegExp[] = [
  /\b(?:latitude|longitude|lat|lng|lon)\b\s*(?:["']\s*)?[:=]\s*-?\d+(?:\.\d+)?/i,
];

export function scrubString(input: string): string {
  let out = input;
  for (const pattern of SCRUB_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

/** Reduce an HTTP(S) URL to scheme + host, dropping path/query/fragment. */
export function scrubUrlToHost(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    // Relative/opaque URL (no scheme/host) — new URL() throws. Drop the query
    // + fragment (where tokens ride), then string-scrub what remains. A plain
    // non-URL string has neither and passes through the string scrubber.
    return scrubString(url.replace(/[?#].*$/s, ""));
  }
}

/** Max nesting depth walked before we stop (backstop against deep/hostile data). */
const MAX_SCRUB_DEPTH = 20;

function scrubValue(value: unknown): unknown {
  return scrubValueInner(value, new WeakSet(), 0);
}

type Log = Parameters<NonNullable<ReactNativeOptions["beforeSendLog"]>>[0];
type PlainData = string | unknown[] | { [key: string]: unknown };

/**
 * `scrubValue` for a field Sentry types as plain data. Nested values may
 * change type (redacted, truncated, converted by `toJSON`); the cast ignores that.
 */
function scrubField<T extends PlainData>(value: T): T {
  return scrubValue(value) as T;
}

// An Error's name/message/stack aren't enumerable and a Date has no own fields,
// so walking their entries would yield `{}`.
function toPlain(value: object): unknown {
  if (value instanceof Error) {
    return {
      ...value,
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }
  if (value instanceof URL) return scrubUrlToHost(value.href);
  if ("toJSON" in value && typeof value.toJSON === "function") {
    try {
      return value.toJSON();
    } catch {
      return value;
    }
  }
  return value;
}

function scrubValueInner(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (typeof value === "string") return scrubString(value);
  if (value === null || typeof value !== "object") return value;
  // Breadcrumb data is scrubbed at add-time, before Sentry normalises cycles,
  // so guard against self-referential/over-deep data ourselves.
  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_SCRUB_DEPTH) return "[Truncated]";
  seen.add(value);
  const plain = toPlain(value);
  let out: unknown;
  if (typeof plain === "string") {
    out = scrubString(plain);
  } else if (plain === null || typeof plain !== "object") {
    out = plain;
  } else if (Array.isArray(plain)) {
    out = plain.map((v) => scrubValueInner(v, seen, depth + 1));
  } else {
    const record: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(plain)) {
      record[k] = SENSITIVE_KEY_PATTERN.test(k)
        ? REDACTED
        : scrubValueInner(v, seen, depth + 1);
    }
    out = record;
  }
  seen.delete(value);
  return out;
}

/**
 * Walk every text field of a Sentry event and scrub it:
 * message, exception values, extra, contexts, request, breadcrumb
 * messages + data, span descriptions + attributes. HTTP breadcrumb and
 * request URLs reduce to host-only. Mutates and returns the
 * event.
 */
export function scrubEvent<T extends Event>(event: T): T {
  if (typeof event.message === "string") {
    event.message = scrubString(event.message);
  }

  if (event.exception?.values) {
    for (const ex of event.exception.values) {
      if (typeof ex.value === "string") ex.value = scrubString(ex.value);
      if (typeof ex.type === "string") ex.type = scrubString(ex.type);
    }
  }

  if (event.extra && typeof event.extra === "object") {
    event.extra = scrubField(event.extra);
  }
  if (event.contexts && typeof event.contexts === "object") {
    event.contexts = scrubField(event.contexts);
  }

  if (event.request && typeof event.request === "object") {
    const req = event.request;
    if (typeof req.url === "string") req.url = scrubUrlToHost(req.url);
    if (req.query_string != null) req.query_string = scrubField(req.query_string);
    if (req.headers && typeof req.headers === "object") {
      req.headers = scrubField(req.headers);
    }
    if (req.cookies && typeof req.cookies === "object") {
      req.cookies = scrubField(req.cookies);
    }
    if (req.data != null) req.data = scrubValue(req.data);
  }

  if (Array.isArray(event.breadcrumbs)) {
    for (const crumb of event.breadcrumbs) {
      scrubBreadcrumb(crumb);
    }
  }

  if (Array.isArray(event.spans)) {
    for (const span of event.spans) {
      if (typeof span.description === "string") {
        span.description = scrubString(span.description);
      }
      if (span.data && typeof span.data === "object") {
        span.data = scrubField(span.data);
      }
    }
  }

  return event;
}

/**
 * Scrub an HTTP breadcrumb's URL down to host-only. Other
 * breadcrumb categories pass through unchanged. Returns the (mutated)
 * breadcrumb, or `null` to drop — we never drop here, the host's chain
 * may.
 */
export function scrubBreadcrumb(crumb: Breadcrumb): Breadcrumb {
  if (
    (crumb.category === "http" || crumb.category === "xhr" || crumb.category === "fetch") &&
    crumb.data &&
    typeof crumb.data === "object"
  ) {
    if (typeof crumb.data.url === "string") {
      crumb.data.url = scrubUrlToHost(crumb.data.url);
    }
  }
  if (typeof crumb.message === "string") {
    crumb.message = scrubString(crumb.message);
  }
  if (crumb.data && typeof crumb.data === "object") {
    crumb.data = scrubField(crumb.data);
  }
  return crumb;
}

/**
 * Scrub a structured log (the `Sentry.logger.*` channel): message
 * string-scrubbed, attributes recursively scrubbed. Wired as
 * `beforeSendLog` so logs get the same net as events/breadcrumbs.
 * Mutates and returns the log.
 */
export function scrubLog(log: Log): Log {
  if (typeof log.message === "string") {
    log.message = scrubString(log.message);
  }
  if (log.attributes && typeof log.attributes === "object") {
    log.attributes = scrubField(log.attributes);
  }
  return log;
}

/**
 * `true` when a metric should be dropped: its name or any tag name is on
 * the forbidden list, or any tag value matches a forbidden pattern
 * (defensive gate).
 */
export function isForbiddenMetric(
  name: string,
  attributes: Record<string, string | number | boolean>,
): boolean {
  if (FORBIDDEN_METRIC_TAG_NAMES.has(name)) return true;
  for (const [tagName, tagValue] of Object.entries(attributes)) {
    if (FORBIDDEN_METRIC_TAG_NAMES.has(tagName)) return true;
    if (typeof tagValue === "string") {
      for (const pattern of FORBIDDEN_METRIC_VALUE_PATTERNS) {
        if (pattern.test(tagValue)) return true;
      }
    }
  }
  return false;
}
