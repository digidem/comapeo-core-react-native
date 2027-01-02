import Foundation
import XCTest

/// The fixtures shared with the backend and Kotlin tests:
/// test-support/protocol/README.md.
enum ProtocolFixtures {
    typealias Case = [String: Any]

    static let controlFrames = load("control-frames.json")
    static let wireFraming = load("wire-framing.json")

    static var nodeToNativeCases: [Case] { controlFrames["nodeToNative"] as! [Case] }
    static var nativeToNodeCases: [Case] { controlFrames["nativeToNode"] as! [Case] }

    static func types(_ direction: String) -> Set<String> {
        let types = controlFrames["types"] as! [String: [String]]
        return Set(types[direction]!)
    }

    private static func load(_ name: String) -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()  // Helpers
            .deletingLastPathComponent()  // Tests
            .deletingLastPathComponent()  // ios
            .deletingLastPathComponent()
            .appendingPathComponent("test-support/protocol/\(name)")
        let data = try! Data(contentsOf: url)
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }

    static func name(_ fixtureCase: Case) -> String { fixtureCase["name"] as! String }

    static func wireText(_ fixtureCase: Case) -> String {
        if let raw = fixtureCase["raw"] as? String { return raw }
        let data = try! JSONSerialization.data(
            withJSONObject: fixtureCase["frame"]!, options: [.fragmentsAllowed]
        )
        return String(data: data, encoding: .utf8)!
    }

    static func frameType(_ fixtureCase: Case) -> String? {
        (fixtureCase["frame"] as? [String: Any])?["type"] as? String
    }

    static func data(hex: String) -> Data {
        var data = Data(capacity: hex.count / 2)
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            data.append(UInt8(hex[index..<next], radix: 16)!)
            index = next
        }
        return data
    }

    static func hex(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    /// Two JSON texts with the same content, whatever the key order.
    static func assertSameJSON(
        _ actual: String, _ expected: Any, _ message: String,
        file: StaticString = #filePath, line: UInt = #line
    ) {
        let parsed = try? JSONSerialization.jsonObject(
            with: Data(actual.utf8), options: [.fragmentsAllowed]
        )
        XCTAssertEqual(
            parsed as? NSObject, expected as? NSObject,
            "\(message): got \(actual)", file: file, line: line
        )
    }
}
