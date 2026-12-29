import Foundation
import CryptoKit
import Security

public enum PeerLinkError: LocalizedError, Equatable {
    case invalid(String), storage(String), connection(String)
    public var errorDescription: String? {
        switch self {
        case .invalid(let s), .storage(let s), .connection(let s): return s
        }
    }
}

public enum Wire {
    public static let version = 6
    public static let chunk = 256 * 1024
    public static let checksumBlock = 4 * 1024 * 1024
    public static let algorithm = "sha256-chain-4m-v1"
    public static let window = 16
    public static let zero = String(repeating: "0", count: 64)
    public static let safeInteger = 9_007_199_254_740_991
    public static let alphabet = Array("0123456789abcdefghjkmnpqrstvwxyz")
    public static let chunkSizes = [256, 128, 64, 32, 16].map { $0 * 1024 }

    public static func randomBytes(_ count: Int) throws -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: count)
        guard SecRandomCopyBytes(kSecRandomDefault, count, &bytes) == errSecSuccess else {
            throw PeerLinkError.connection("Secure randomness unavailable.")
        }
        return bytes
    }
    public static func code() throws -> String { String(try randomBytes(10).map { alphabet[Int($0 & 31)] }) }
    public static func id() throws -> String { hex(Data(try randomBytes(16))) }
    public static func validCode(_ code: String) -> Bool { code.count == 10 && code.allSatisfy { alphabet.contains($0) } }
    public static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }
    public static func validHex(_ value: String, length: Int) -> Bool {
        value.utf8.count == length && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }
    public static func unhex(_ value: String) throws -> Data {
        guard validHex(value, length: 64) else { throw PeerLinkError.invalid("Invalid checksum.") }
        let bytes = Array(value.utf8)
        return Data(stride(from: 0, to: bytes.count, by: 2).map {
            func nibble(_ n: UInt8) -> UInt8 { n <= 57 ? n - 48 : n - 87 }
            return nibble(bytes[$0]) << 4 | nibble(bytes[$0 + 1])
        })
    }
    public static func chain(_ previous: String, _ block: Data) throws -> String {
        var hash = SHA256()
        hash.update(data: try unhex(previous))
        hash.update(data: block)
        return hex(Data(hash.finalize()))
    }
    public static func validCheckpoint(_ offset: Int, size: Int, hash: String) -> Bool {
        size >= 0 && size <= safeInteger && offset >= 0 && offset <= size &&
        (offset % checksumBlock == 0 || offset == size) &&
        validHex(hash, length: 64) && (offset != 0 || hash == zero)
    }
    public static func safeName(_ name: String) throws -> String {
        let reserved = ["con","prn","aux","nul"] + (1...9).flatMap { ["com\($0)", "lpt\($0)"] }
        guard !name.isEmpty, name.utf16.count <= 180,
              !name.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 || "/\\:*?\"<>|".unicodeScalars.contains($0) }),
              !name.hasSuffix("."), !name.hasSuffix(" "),
              !reserved.contains(name.lowercased().split(separator: ".", omittingEmptySubsequences: false).first.map(String.init) ?? "") else {
            throw PeerLinkError.invalid("Unsafe file name. Rename the file before sharing.")
        }
        return name.precomposedStringWithCanonicalMapping
    }
    public static func validate(_ items: [SharedFile]) throws -> [SharedFile] {
        guard items.count <= 2000 else { throw PeerLinkError.invalid("Too many files.") }
        let json = try JSONEncoder().encode(items)
        guard String(decoding: json, as: UTF8.self).utf16.count <= 30_000 else { throw PeerLinkError.invalid("Manifest too large.") }
        var ids = Set<String>(), indices = Set<Int>(), names = Set<String>()
        return try items.map { file in
            let name = try safeName(file.name)
            guard validHex(file.id, length: 32), (0...safeInteger).contains(file.index), (0...safeInteger).contains(file.size),
                  ids.insert(file.id).inserted, indices.insert(file.index).inserted, names.insert(name.lowercased()).inserted else {
                throw PeerLinkError.invalid("Invalid manifest or duplicate filename.")
            }
            return SharedFile(id: file.id, index: file.index, name: name, size: file.size)
        }
    }
    /// Native libwebrtc does not expose RTCSctpTransport.maxMessageSize via its Obj-C API.
    /// Stay at 64 KiB when the remote SDP does not explicitly advertise a larger limit.
    public static func selectChunk(remoteSDP: String?) -> Int {
        let limit = remoteSDP?.components(separatedBy: .newlines).compactMap { line -> Int? in
            guard line.hasPrefix("a=max-message-size:") else { return nil }
            return Int(line.dropFirst("a=max-message-size:".count).trimmingCharacters(in: .whitespacesAndNewlines))
        }.first ?? 65_536
        // zero means unlimited
        return chunkSizes.first { limit == 0 || $0 <= limit } ?? 0
    }
}

public struct SharedFile: Codable, Equatable, Identifiable, Sendable {
    public let id: String
    public let index: Int
    public let name: String
    public let size: Int
    public init(id: String, index: Int, name: String, size: Int) {
        self.id = id; self.index = index; self.name = name; self.size = size
    }
}

public struct SourceFile: Equatable {
    public let file: SharedFile
    public let url: URL
    public init(url: URL, index: Int) throws {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard values.isRegularFile == true, let size = values.fileSize, size >= 0 && size <= Wire.safeInteger else {
            throw PeerLinkError.storage("Select a regular file, not a folder or special device.")
        }
        self.file = SharedFile(id: try Wire.id(), index: index, name: try Wire.safeName(url.lastPathComponent), size: size)
        self.url = url
    }
}

public struct ChecksumProgress: Codable, Equatable {
    public var checkedBytes: Int
    public var totalBytes: Int
    public var elapsedMs: Int
    public var complete: Bool
}

public struct Control: Codable, Equatable {
    public var v = Wire.version
    public var type: String
    public var id: String?
    public var index: Int?
    public var files: [SharedFile]?
    public var name: String?
    public var size: Int?
    public var offset: Int?
    public var hash: String?
    public var windowChunks: Int?
    public var algorithm: String?
    public var prefixHash: String?
    public var chunkSize: Int?
    public var checksum: String?
    public var checksumProgress: ChecksumProgress?
    public var token: String?
    public var reason: String?
    public init(_ type: String, id: String? = nil, offset: Int? = nil) {
        self.type = type; self.id = id; self.offset = offset
    }
    public func encode() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        return try encoder.encode(self)
    }
    public static func decode(_ data: Data) throws -> Control {
        guard !data.isEmpty, data.count <= 64 * 1024 else { throw PeerLinkError.invalid("Oversized control message.") }
        let m = try JSONDecoder().decode(Control.self, from: data)
        guard m.v == Wire.version else { throw PeerLinkError.invalid("Incompatible transfer protocol. Update both devices.") }
        return m
    }
}

public enum Frame: Equatable {
    case control(Data), binary(Data)
}
