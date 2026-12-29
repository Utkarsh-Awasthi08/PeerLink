import XCTest
@testable import PeerLinkMac

final class FileSelectionTests: XCTestCase {
    @MainActor
    func testRemoveOnlySelectedFile() async {
        let model = AppModel()
        let first = URL(fileURLWithPath: "/tmp/first.txt")
        let second = URL(fileURLWithPath: "/tmp/second.txt")
        let third = URL(fileURLWithPath: "/tmp/third.txt")
        model.selected = [first, second, third]
        model.removeSelectedFile(second)
        XCTAssertEqual(model.selected, [first, third])
        model.removeSelectedFile(second)
        XCTAssertEqual(model.selected, [first, third])
        model.removeSelectedFile(first)
        model.removeSelectedFile(third)
        XCTAssertTrue(model.selected.isEmpty)
    }

    @MainActor
    func testSharedRoomSelectionCannotBeEdited() async {
        let model = AppModel()
        let file = URL(fileURLWithPath: "/tmp/shared.txt")
        model.selected = [file]
        model.state.room = "0123456789"
        model.removeSelectedFile(file)
        XCTAssertEqual(model.selected, [file])
    }
}
