import XCTest

@testable import ComapeoCore

/// Mirror of the `isForbiddenMetric` cases in `src/__tests__/sentry-scrub.test.js`
/// and `backend/lib/before-send.test.mjs` — the list is hand-mirrored across
/// the four layers, so the assertions are too.
final class SentryMetricScrubTests: XCTestCase {

    func testForbiddenMetricNameIsRejected() {
        XCTAssertTrue(
            SentryMetricScrub.isForbiddenMetric(name: "device.model", attributes: [:])
        )
    }

    func testForbiddenAttributeNameIsRejected() {
        XCTAssertTrue(
            SentryMetricScrub.isForbiddenMetric(
                name: "comapeo.app.exit",
                attributes: ["project_id": "abc123"]
            )
        )
        XCTAssertTrue(
            SentryMetricScrub.isForbiddenMetric(
                name: "comapeo.app.exit",
                attributes: ["locale": "es_PE"]
            )
        )
    }

    func testKeyTagNamesAreRejected() {
        XCTAssertTrue(
            SentryMetricScrub.isForbiddenMetric(name: "comapeo.x", attributes: ["rootkey": "x"])
        )
        XCTAssertTrue(
            SentryMetricScrub.isForbiddenMetric(name: "comapeo.x", attributes: ["masterkey": "x"])
        )
    }

    func testCoordinateShapedAttributeValueIsRejected() {
        XCTAssertTrue(
            SentryMetricScrub.isForbiddenMetric(
                name: "comapeo.app.exit",
                attributes: ["note": "lat=-12.05, lng=-77.03"]
            )
        )
    }

    func testNonStringAttributeValuesAreIgnoredByThePatternCheck() {
        XCTAssertFalse(
            SentryMetricScrub.isForbiddenMetric(
                name: "comapeo.app.exit",
                attributes: ["count": 3, "flag": true]
            )
        )
    }

    func testOrdinaryExitMetricAttributesPass() {
        let metrics = AppExitDecoder.metrics(
            from: AppExitPayloadData(
                windowStart: Date(timeIntervalSince1970: 1_700_000_000),
                windowEnd: Date(timeIntervalSince1970: 1_700_086_400),
                appVersion: "4",
                osVersion: "iPhone OS 17.5 (21F79)",
                foreground: ["normal_app_exit": 1, "app_watchdog": 1],
                background: ["memory_pressure": 2, "cpu_resource_limit": 1]
            )
        )
        XCTAssertEqual(metrics.count, 4)
        for metric in metrics {
            XCTAssertFalse(
                SentryMetricScrub.isForbiddenMetric(
                    name: SentryNativeBridge.appExitMetricName,
                    attributes: metric.attributes
                )
            )
        }
    }
}
