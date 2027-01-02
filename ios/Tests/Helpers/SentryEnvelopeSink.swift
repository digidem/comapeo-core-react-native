import Foundation
import Network

/// Localhost HTTP endpoint that a real `SentrySDK` can use as its DSN, so a
/// test can read what the SDK would have put on the wire.
final class SentryEnvelopeSink {
    struct Item {
        let type: String
        let payload: [String: Any]
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "SentryEnvelopeSink")
    private let lock = NSLock()
    private var received: [Item] = []

    init() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: params)
        listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
        }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
    }

    var dsn: String { "http://public@127.0.0.1:\(listener.port?.rawValue ?? 0)/1" }

    var items: [Item] {
        lock.lock()
        defer { lock.unlock() }
        return received
    }

    func items(ofType type: String) -> [Item] { items.filter { $0.type == type } }

    func stop() { listener.cancel() }

    private func accept(_ conn: NWConnection) {
        conn.start(queue: queue)
        read(conn, buffer: Data())
    }

    private func read(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            while let (body, headers, consumed) = Self.parseRequest(buffer) {
                buffer.removeSubrange(0..<consumed)
                self.record(body: body, gzipped: headers["content-encoding"] == "gzip")
                let ok = Data("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n".utf8)
                conn.send(content: ok, completion: .idempotent)
            }
            if done || error != nil {
                conn.cancel()
            } else {
                self.read(conn, buffer: buffer)
            }
        }
    }

    private static func parseRequest(_ buffer: Data) -> (Data, [String: String], Int)? {
        guard let headerEnd = buffer.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: buffer[buffer.startIndex..<headerEnd.lowerBound], as: UTF8.self)
        var headers: [String: String] = [:]
        for line in head.components(separatedBy: "\r\n").dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] =
                line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let length = Int(headers["content-length"] ?? "0") ?? 0
        let bodyStart = headerEnd.upperBound
        guard buffer.endIndex - bodyStart >= length else { return nil }
        let body = buffer[bodyStart..<(bodyStart + length)]
        return (Data(body), headers, bodyStart + length - buffer.startIndex)
    }

    private func record(body: Data, gzipped: Bool) {
        guard let envelope = gzipped ? Self.gunzip(body) : body else { return }
        let parsed = Self.parseEnvelope(envelope)
        lock.lock()
        received.append(contentsOf: parsed)
        lock.unlock()
    }

    // Foundation's `.zlib` is raw DEFLATE; strip the fixed 10-byte gzip
    // header (sentry-cocoa sets no optional fields) and the 8-byte trailer.
    private static func gunzip(_ data: Data) -> Data? {
        guard data.count > 18 else { return nil }
        let deflated = data.subdata(in: (data.startIndex + 10)..<(data.endIndex - 8))
        return try? (deflated as NSData).decompressed(using: .zlib) as Data
    }

    private static func parseEnvelope(_ data: Data) -> [Item] {
        let newline = UInt8(ascii: "\n")
        var items: [Item] = []
        guard var cursor = data.firstIndex(of: newline).map({ $0 + 1 }) else { return [] }
        while cursor < data.endIndex {
            let headerEnd = data[cursor...].firstIndex(of: newline) ?? data.endIndex
            guard
                let header = try? JSONSerialization.jsonObject(with: data[cursor..<headerEnd])
                    as? [String: Any]
            else { break }
            let payloadStart = min(headerEnd + 1, data.endIndex)
            let payloadEnd: Int
            if let length = header["length"] as? Int {
                payloadEnd = min(payloadStart + length, data.endIndex)
            } else {
                payloadEnd = data[payloadStart...].firstIndex(of: newline) ?? data.endIndex
            }
            let payload =
                (try? JSONSerialization.jsonObject(with: data[payloadStart..<payloadEnd]))
                as? [String: Any] ?? [:]
            items.append(Item(type: header["type"] as? String ?? "", payload: payload))
            cursor = min(payloadEnd + 1, data.endIndex)
        }
        return items
    }
}
