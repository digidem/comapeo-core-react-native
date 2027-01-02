import XCTest
@testable import ComapeoCore

/// Checks the Swift side against the control-frame fixtures it shares with
/// the backend and Kotlin tests (test-support/protocol/README.md): what
/// `ControlFrame.parse` makes of every frame the backend can send, and the
/// exact frames `NodeJSService` sends.
final class ControlFrameFixtureTests: XCTestCase {

    private var testDirs: [String] = []

    override func tearDown() {
        testDirs.forEach(TestPaths.removeTempDir)
        testDirs = []
        super.tearDown()
    }

    /// One directory per service: a second service on the same socket path
    /// could be answered by the first one's backend.
    private func makeTestDir() -> String {
        let dir = TestPaths.makeShortTempDir(prefix: "cmf")
        testDirs.append(dir)
        return dir
    }

    // MARK: - Fixture shape

    /// An empty list or a misspelt key would otherwise skip cases silently.
    func testFixtureCasesUseOnlyTheKeysTheseTestsRead() {
        let shared: Set = ["name", "frame", "raw", "sent", "from", "note"]
        let lists: [(String, [ProtocolFixtures.Case], Set<String>)] = [
            ("nodeToNative", ProtocolFixtures.nodeToNativeCases,
             shared.union(["decoded", "decodedKotlin", "decodedSwift", "acceptedKeyHex"])),
            ("nativeToNode", ProtocolFixtures.nativeToNodeCases, shared.union(["node"])),
        ]
        for (direction, cases, known) in lists {
            XCTAssertFalse(cases.isEmpty, direction)
            for fixtureCase in cases {
                let unknown = Set(fixtureCase.keys).subtracting(known)
                XCTAssertEqual(unknown, [], "\(direction): \(fixtureCase["name"] ?? "?")")
            }
        }
    }

    // MARK: - Node backend to native

    func testEveryNodeToNativeCaseParsesAsTheFixtureSays() {
        for fixtureCase in ProtocolFixtures.nodeToNativeCases {
            let name = ProtocolFixtures.name(fixtureCase)
            let expected = Self.expected(fixtureCase)
            let frame = ControlFrame.parse(ProtocolFixtures.wireText(fixtureCase))

            if let fragment = expected["malformed"] as? String {
                guard case .malformed(let detail) = frame else {
                    XCTFail("\(name): expected .malformed, got \(frame)"); continue
                }
                XCTAssertTrue(
                    detail.contains(fragment),
                    "\(name): detail \"\(detail)\" should contain \"\(fragment)\""
                )
                continue
            }
            XCTAssertEqual(Self.wireType(frame), expected["type"] as? String, name)
            switch frame {
            case .started, .ready, .stopping:
                break
            case .error(let phase, let message):
                XCTAssertEqual(phase, expected["phase"] as? String, name)
                XCTAssertEqual(message, expected["message"] as? String, name)
            case .masterKey(let base64):
                XCTAssertEqual(base64, expected["masterKey"] as? String, name)
            case .sentryEvent(let payloadJson):
                ProtocolFixtures.assertSameJSON(payloadJson, expected["payload"]!, name)
            case .sentryEnvelope(let data):
                XCTAssertEqual(data, expected["data"] as? String, name)
            case .malformed(let detail):
                XCTFail("\(name): unexpected .malformed (\(detail))")
            }
        }
    }

    func testEveryNodeToNativeTypeHasACaseThatParsesToIt() {
        let parsedTypes = ProtocolFixtures.nodeToNativeCases.compactMap {
            Self.wireType(ControlFrame.parse(ProtocolFixtures.wireText($0)))
        }
        XCTAssertEqual(Set(parsedTypes), ProtocolFixtures.types("nodeToNative"))
    }

    func testMasterKeyFramesAreCachedOrDroppedAsTheFixtureSays() throws {
        let keyCases = ProtocolFixtures.nodeToNativeCases.filter { $0["acceptedKeyHex"] != nil }
        let dropped = keyCases.filter { $0["acceptedKeyHex"] is NSNull }
        let accepted = keyCases.filter { $0["acceptedKeyHex"] is String }
        XCTAssertFalse(dropped.isEmpty)
        XCTAssertFalse(accepted.isEmpty)

        let stored = StoredKeys()
        let (service, signalExit) = makeMockNodeService(
            socketDir: makeTestDir(),
            masterKeyStoreProvider: { key, _ in stored.append(key) }
        )
        defer { signalExit() }
        let backend = try startServiceWithMockBackend(service)
        defer { backend.stop() }
        XCTAssertTrue(backend.waitForHandshake())

        // Dropped frames go first, so one that was wrongly cached would be
        // in `stored` by the time the accepted ones are.
        for fixtureCase in dropped + accepted {
            XCTAssertTrue(backend.sendFrame(ProtocolFixtures.wireText(fixtureCase)))
        }

        waitUntil("accepted keys should reach the cache", stored.keys.count >= accepted.count)
        XCTAssertEqual(
            Set(stored.keys.map(ProtocolFixtures.hex)),
            Set(accepted.map { $0["acceptedKeyHex"] as! String })
        )
        XCTAssertEqual(service.state, .started, "a dropped master-key frame is not an error")
    }

    // MARK: - Native to node backend

    func testEveryFrameTypeNativeSendsIsComparedWithItsFixture() {
        XCTAssertEqual(Set(Self.senders.keys), ProtocolFixtures.types("nativeToNode"))
        let sentTypes = ProtocolFixtures.nativeToNodeCases
            .filter { $0["sent"] as? Bool == true }
            .compactMap(ProtocolFixtures.frameType)
        XCTAssertEqual(Set(sentTypes), ProtocolFixtures.types("nativeToNode"))
    }

    func testEveryFrameNativeSendsEqualsItsFixture() throws {
        for fixtureCase in ProtocolFixtures.nativeToNodeCases where fixtureCase["sent"] as? Bool == true {
            let name = ProtocolFixtures.name(fixtureCase)
            let send = try XCTUnwrap(Self.senders[ProtocolFixtures.frameType(fixtureCase) ?? ""], name)
            let from = fixtureCase["from"] as? [String: String] ?? [:]

            let sent = try send(self)(from)

            ProtocolFixtures.assertSameJSON(try XCTUnwrap(sent, name), fixtureCase["frame"]!, name)
        }
    }

    /// How to make `NodeJSService` send each frame type, given a fixture's `from`.
    private static let senders: [String: (ControlFrameFixtureTests) -> ([String: String]) throws -> String?] = [
        "init": { $0.sendInit },
        "error-native": { $0.sendErrorNative },
        "shutdown": { $0.sendShutdown },
    ]

    private func sendInit(from: [String: String]) throws -> String? {
        let rootKey = ProtocolFixtures.data(hex: try XCTUnwrap(from["rootKeyHex"]))
        let masterKey = from["masterKeyHex"].map(ProtocolFixtures.data(hex:))
        let (service, signalExit) = makeMockNodeService(
            socketDir: makeTestDir(),
            rootKeyProvider: { RootKeyResult(key: rootKey, generated: false) },
            // Keyed on the root key, so a mis-threaded argument sends no master key.
            masterKeyCacheProvider: { $0 == rootKey ? masterKey : nil }
        )
        defer { signalExit() }
        let backend = try startServiceWithMockBackend(service)
        defer { backend.stop() }
        XCTAssertTrue(backend.waitForHandshake())
        return backend.receivedFrames.first
    }

    private func sendErrorNative(from: [String: String]) throws -> String? {
        struct RootKeyError: Error, LocalizedError {
            let errorDescription: String?
        }
        // A failed root key load is the one error-native the service can be made to send here.
        XCTAssertEqual(from["phase"], "rootkey")
        let (service, signalExit) = makeMockNodeService(
            socketDir: makeTestDir(),
            rootKeyProvider: { throw RootKeyError(errorDescription: from["message"]) }
        )
        defer { signalExit() }
        let backend = try startServiceWithMockBackend(service)
        defer { backend.stop() }
        XCTAssertTrue(backend.waitForHandshake())
        return backend.receivedFrames.first
    }

    private func sendShutdown(from _: [String: String]) throws -> String? {
        let (service, signalExit) = makeMockNodeService(socketDir: makeTestDir())
        let backend = try startServiceWithMockBackend(service)
        defer { backend.stop() }
        waitUntil("service should reach .started", service.state == .started)

        let stopFinished = expectation(description: "stop() returned")
        DispatchQueue.global().async {
            service.stop(timeout: 2)
            stopFinished.fulfill()
        }
        XCTAssertTrue(backend.waitForShutdown())
        signalExit()
        wait(for: [stopFinished], timeout: 5)
        return backend.receivedFrames.last
    }

    // MARK: - Helpers

    private static func expected(_ fixtureCase: ProtocolFixtures.Case) -> [String: Any] {
        (fixtureCase["decodedSwift"] ?? fixtureCase["decoded"]) as! [String: Any]
    }

    /// No `default`: a new `ControlFrame` case must be given its wire name here.
    private static func wireType(_ frame: ControlFrame) -> String? {
        switch frame {
        case .started: return "started"
        case .ready: return "ready"
        case .stopping: return "stopping"
        case .error: return "error"
        case .masterKey: return "master-key"
        case .sentryEvent: return "sentry-event"
        case .sentryEnvelope: return "sentry-envelope"
        case .malformed: return nil
        }
    }
}

private final class StoredKeys: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Data] = []

    var keys: [Data] {
        lock.lock(); defer { lock.unlock() }
        return stored
    }

    func append(_ key: Data) {
        lock.lock(); defer { lock.unlock() }
        stored.append(key)
    }
}
