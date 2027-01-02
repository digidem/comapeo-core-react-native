import Sentry
import XCTest

@testable import ComapeoCore

/// Starts the real sentry-cocoa SDK through `initFromConfig` against a
/// localhost sink and asserts on what reaches the wire.
final class SentryNativeBridgeTests: XCTestCase {

    private var sink: SentryEnvelopeSink!

    override func setUpWithError() throws {
        sink = try SentryEnvelopeSink()
        start(enableLogs: nil)
    }

    private func start(enableLogs: Bool?) {
        let config = SentryConfig(
            dsn: sink.dsn,
            environment: "test",
            release: "test@1.0.0+1",
            sampleRate: 1.0,
            tracesSampleRate: 0.0,
            rpcArgsBytes: nil,
            diagnosticsEnabledDefault: nil,
            applicationUsageDataDefault: nil,
            debugDefault: nil,
            enableLogs: enableLogs
        )
        SentryNativeBridge.initFromConfig(config, userId: "test-user-hash")
        XCTAssertTrue(SentrySDK.isEnabled)
    }

    override func tearDown() {
        SentrySDK.close()
        sink.stop()
    }

    private func waitForItems(ofType type: String) -> [SentryEnvelopeSink.Item] {
        SentrySDK.flush(timeout: 5)
        waitUntil(timeout: 5, "no \(type) item reached the sink", !sink.items(ofType: type).isEmpty)
        return sink.items(ofType: type)
    }

    func testCaptureExceptionSendsTheErrorAsAnException() throws {
        let error = RootKeyStore.RootKeyError.unexpectedKeychainError(-25293)
        SentryNativeBridge.captureException(error, tags: [SentryTags.phase: "rootkey"])

        let event = try XCTUnwrap(waitForItems(ofType: "event").first?.payload)
        let exceptions = (event["exception"] as? [String: Any])?["values"] as? [[String: Any]]
        let exception = try XCTUnwrap(exceptions?.first, "event carries no exception: \(event)")
        XCTAssertEqual(exception["type"] as? String, String(reflecting: RootKeyStore.RootKeyError.self))
        XCTAssertTrue(
            (exception["value"] as? String ?? "").contains("-25293"),
            "OSStatus missing from exception value: \(exception)"
        )
        let tags = event["tags"] as? [String: String]
        XCTAssertEqual(tags?[SentryTags.phase], "rootkey")
        XCTAssertEqual(tags?[SentryTags.proc], SentryTags.procMain)
        XCTAssertEqual(tags?[SentryTags.layer], SentryTags.layerNative)
    }

    func testCaptureExceptionTagsDoNotLeakOntoLaterEvents() throws {
        SentryNativeBridge.captureException(
            RootKeyStore.RootKeyError.wrongLength(3),
            tags: [SentryTags.phase: "rootkey"]
        )
        SentryNativeBridge.captureMessage("later")
        SentrySDK.flush(timeout: 5)
        waitUntil(timeout: 5, "expected two events", self.sink.items(ofType: "event").count >= 2)
        let later = try XCTUnwrap(
            sink.items(ofType: "event").first {
                ($0.payload["message"] as? [String: Any])?["formatted"] as? String == "later"
            }
        )
        XCTAssertNil((later.payload["tags"] as? [String: String])?[SentryTags.phase])
    }

    func testExitMetricReachesTheWireWithoutForbiddenAttributes() throws {
        let payload = AppExitPayloadData(
            windowStart: Date(timeIntervalSince1970: 1_700_000_000),
            windowEnd: Date(timeIntervalSince1970: 1_700_086_400),
            appVersion: "4",
            osVersion: "iPhone OS 17.5 (21F79)",
            foreground: [:],
            background: ["memory_pressure": 2]
        )
        let metric = try XCTUnwrap(AppExitDecoder.metrics(from: payload).first)
        SentryNativeBridge.countMetric(
            SentryNativeBridge.appExitMetricName,
            value: UInt(metric.value),
            attributes: metric.attributes
        )

        let items = waitForItems(ofType: "trace_metric")
        let sent = items.flatMap { $0.payload["items"] as? [[String: Any]] ?? [] }
        let wire = try XCTUnwrap(sent.first { $0["name"] as? String == SentryNativeBridge.appExitMetricName })
        let attributes = try XCTUnwrap(wire["attributes"] as? [String: [String: Any]])
        let values = attributes.compactMapValues { $0["value"] }
        XCTAssertFalse(
            SentryMetricScrub.isForbiddenMetric(name: SentryNativeBridge.appExitMetricName, attributes: values),
            "forbidden attribute on the wire: \(values.keys.sorted())"
        )
        XCTAssertEqual(values[SentryTags.exitBucket] as? String, "memory_pressure")
        XCTAssertEqual(values[SentryTags.exitCauseClass] as? String, "memory")
    }

    func testDirectMetricWithACoordinateValueIsDropped() throws {
        SentrySDK.metrics.count(key: "comapeo.test.dropped", value: 1, attributes: ["note": "lat=-12.345"])
        SentrySDK.metrics.count(key: "comapeo.test.kept", value: 1, attributes: ["note": "fine"])

        let names = waitForItems(ofType: "trace_metric")
            .flatMap { $0.payload["items"] as? [[String: Any]] ?? [] }
            .compactMap { $0["name"] as? String }
        XCTAssertEqual(names, ["comapeo.test.kept"])
    }

    // Cannot fail against the pinned sentry-cocoa 9.18, which drops the log itself;
    // the bridge's own guard is what holds from 9.27, where the SDK stops gating logs.
    func testLogSendsNothingWhenEnableLogsIsUnset() throws {
        SentryNativeBridge.log(level: .info, message: "socket path /private/var/x")
        SentryNativeBridge.captureMessage("after log")
        _ = waitForItems(ofType: "event")
        XCTAssertTrue(sink.items(ofType: "log").isEmpty, "log item sent with enableLogs unset")
    }

    func testLogSendsALogItemWhenEnableLogsIsSet() throws {
        SentrySDK.close()
        start(enableLogs: true)
        SentryNativeBridge.log(level: .info, message: "enabled log line")

        let logs = waitForItems(ofType: "log").flatMap { $0.payload["items"] as? [[String: Any]] ?? [] }
        XCTAssertTrue(logs.contains { $0["body"] as? String == "enabled log line" }, "\(logs)")
    }
}
