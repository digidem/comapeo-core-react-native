import XCTest
@testable import ComapeoCore

/// What `ControlFrame.parse` makes of each frame is covered by
/// `ControlFrameFixtureTests`.
final class ControlFrameTests: XCTestCase {

    func testNonJSONDetailIsTruncated() {
        let long = String(repeating: "x", count: 200)

        guard case let .malformed(detail) = ControlFrame.parse(long) else {
            XCTFail("expected .malformed"); return
        }

        XCTAssertLessThan(detail.count, long.count, "detail should be shorter than the raw input")
    }
}
