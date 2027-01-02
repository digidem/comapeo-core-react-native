import XCTest
@testable import ComapeoCore

/// Tests for the `waitForFile` function used to wait for Unix domain socket
/// files to appear before connecting.
///
/// These tests call the actual `waitForFile` implementation (made internal
/// for testability) rather than duplicating it — ensuring the tests break
/// if the real implementation changes.
final class WatchForFileTests: XCTestCase {

    private var testDir: String!

    override func setUp() {
        super.setUp()
        testDir = (NSTemporaryDirectory() as NSString).appendingPathComponent(
            "comapeo-test-\(UUID().uuidString)"
        )
        try? FileManager.default.createDirectory(atPath: testDir, withIntermediateDirectories: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: testDir)
        super.tearDown()
    }

    func testTimeoutWhenFileNeverAppears() {
        let filePath = (testDir as NSString).appendingPathComponent("never-created.sock")
        let startTime = Date()

        waitForFile(atPath: filePath, timeoutSeconds: 0.2)

        let elapsed = Date().timeIntervalSince(startTime)
        XCTAssertGreaterThanOrEqual(elapsed, 0.15, "Should wait at least near the timeout")
        XCTAssertFalse(FileManager.default.fileExists(atPath: filePath))
    }
}
