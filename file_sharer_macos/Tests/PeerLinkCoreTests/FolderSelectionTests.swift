import XCTest
@testable import PeerLinkCore

final class FolderSelectionTests: XCTestCase {
    func testNestedFilesAndLimits() throws {
        let manager = FileManager.default
        let folder = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? manager.removeItem(at: folder) }
        let nested = folder.appendingPathComponent("nested")
        try manager.createDirectory(at: nested, withIntermediateDirectories: true)
        try Data([1]).write(to: folder.appendingPathComponent("a.txt"))
        try Data([2]).write(to: nested.appendingPathComponent("b.txt"))
        try manager.createSymbolicLink(at: folder.appendingPathComponent("shortcut"), withDestinationURL: nested)
        XCTAssertEqual(try FolderSelection.files(in: folder).map(\.lastPathComponent), ["a.txt", "b.txt"])
        XCTAssertThrowsError(try FolderSelection.files(in: folder, limit: 1))
        XCTAssertThrowsError(try FolderSelection.files(in: folder.appendingPathComponent("shortcut")))
    }
}
