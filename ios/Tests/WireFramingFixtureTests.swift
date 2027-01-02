import XCTest
@testable import ComapeoCore

/// Checks `NodeJSIPC` byte for byte against the wire-framing fixtures it
/// shares with the backend tests (test-support/protocol/README.md).
final class WireFramingFixtureTests: XCTestCase {

    private struct Stream {
        let name: String
        let payloads: [String]
        let bytes: Data
    }

    private static let streams: [Stream] =
        (ProtocolFixtures.wireFraming["streams"] as! [[String: Any]]).map {
            Stream(
                name: $0["name"] as! String,
                payloads: $0["payloads"] as! [String],
                bytes: ProtocolFixtures.data(hex: $0["hex"] as! String)
            )
        }

    private var testDir: String!

    override func setUp() {
        super.setUp()
        testDir = TestPaths.makeShortTempDir(prefix: "cmw")
    }

    override func tearDown() {
        TestPaths.removeTempDir(testDir)
        super.tearDown()
    }

    /// An empty list would otherwise pass the two tests below.
    func testFixturesHoldStreamsWithOnlyTheKeysTheseTestsRead() {
        let streams = ProtocolFixtures.wireFraming["streams"] as! [[String: Any]]
        XCTAssertFalse(streams.isEmpty)
        for stream in streams {
            XCTAssertEqual(Set(stream.keys), ["name", "payloads", "hex"])
        }
    }

    func testSendMessageWritesTheFixtureBytes() throws {
        for (index, stream) in Self.streams.enumerated() {
            let server = try startServer(name: "send-\(index).sock")
            defer { server.stop() }
            let ipc = NodeJSIPC(socketPath: server.socketPath) { _ in }
            defer { ipc.disconnect() }
            let clientFd = server.acceptClient()
            defer { close(clientFd) }

            for payload in stream.payloads { ipc.sendMessage(payload) }

            let written = Self.read(fd: clientFd, count: stream.bytes.count)
            XCTAssertEqual(ProtocolFixtures.hex(written), ProtocolFixtures.hex(stream.bytes), stream.name)
        }
    }

    func testFixtureBytesArriveAsTheFixturePayloads() throws {
        for (index, stream) in Self.streams.enumerated() {
            for chunkSize in [stream.bytes.count, 3] {
                let label = "\(stream.name), \(chunkSize) bytes per write"
                let server = try startServer(name: "recv-\(index)-\(chunkSize).sock")
                defer { server.stop() }
                let received = ReceivedMessages()
                let ipc = NodeJSIPC(socketPath: server.socketPath) { received.append($0) }
                defer { ipc.disconnect() }
                let clientFd = server.acceptClient()
                defer { close(clientFd) }

                var offset = 0
                while offset < stream.bytes.count {
                    let chunk = stream.bytes.subdata(in: offset..<min(offset + chunkSize, stream.bytes.count))
                    let wrote = chunk.withUnsafeBytes { Darwin.write(clientFd, $0.baseAddress!, chunk.count) }
                    XCTAssertEqual(wrote, chunk.count, label)
                    offset += chunkSize
                }

                waitUntil("\(label): frames should arrive", received.messages.count >= stream.payloads.count)
                XCTAssertEqual(received.messages, stream.payloads, label)
            }
        }
    }

    private func startServer(name: String) throws -> MockNodeServer {
        let server = MockNodeServer(socketPath: (testDir as NSString).appendingPathComponent(name))
        try server.start()
        return server
    }

    /// Reads `count` raw bytes, or fewer if the connection closes first.
    private static func read(fd: Int32, count: Int) -> Data {
        var buffer = [UInt8](repeating: 0, count: count)
        var total = 0
        while total < count {
            let n = Darwin.read(fd, &buffer[total], count - total)
            guard n > 0 else { break }
            total += n
        }
        return Data(buffer[0..<total])
    }
}

private final class ReceivedMessages: @unchecked Sendable {
    private let lock = NSLock()
    private var received: [String] = []

    var messages: [String] {
        lock.lock(); defer { lock.unlock() }
        return received
    }

    func append(_ message: String) {
        lock.lock(); defer { lock.unlock() }
        received.append(message)
    }
}
