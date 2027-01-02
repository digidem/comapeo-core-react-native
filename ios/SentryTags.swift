import Foundation

/// Tag keys we set on Sentry events. Mirrors `SentryTags.kt` and
/// `src/sentry-tags.ts` so `proc` / `layer` etc. are spelled
/// identically across all three layers.
enum SentryTags {
    static let proc = "proc"
    static let layer = "layer"
    static let phase = "comapeo.phase"
    static let state = "comapeo.state"
    static let source = "source"
    static let timeout = "timeout"

    // `comapeo.app.exit` metric attributes from MetricKit's MXAppExitMetric
    // (AppExitMetricsCollector). Taxonomy in docs/SENTRY.md, "App-exit telemetry".
    static let exitCohort = "exit.cohort"
    static let exitBucket = "exit.bucket"
    static let exitIntentional = "exit.intentional"
    static let exitCauseClass = "exit.cause_class"
    /// `error` / `warning` / `info` — kill-class severity as a queryable
    /// attribute (metrics have no event level).
    static let exitSeverity = "exit.severity"

    // Shared metric attributes injected by SentryNativeBridge.countMetric.
    // Spelling must match `deviceTags()` in backend/lib/metrics.js.
    static let platform = "platform"
    static let deviceClass = "device_class"
    static let osMajor = "os_major"

    // proc values — iOS is single-process, so always "main"
    static let procMain = "main"

    // layer values
    static let layerRn = "rn"
    static let layerNative = "native"
    static let layerNode = "node"
}

/// Breadcrumb category names. Single source of truth for the
/// dot-separated category strings so a typo can't silently route
/// crumbs to the wrong dashboard filter.
enum SentryCategories {
    /// State-machine transitions (STOPPED → STARTING → STARTED …).
    static let state = "comapeo.state"
    /// Control-socket frames (started/ready/stopping/error/malformed).
    static let control = "comapeo.control"
    /// NodeJSIPC connection state transitions.
    static let ipc = "comapeo.ipc"
    /// Boot phases (start, asset copy, rootkey load, init frame, ready).
    static let boot = "comapeo.boot"
    /// App-exit reporting (AppExitMetricsCollector).
    static let exit = "comapeo.exit"
}
