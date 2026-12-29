import XCTest
@testable import PeerLinkCore

final class TransferRateTests: XCTestCase {
    // Same timeline and expected rates as the website tests.
    func testRollingThroughputAndStall() throws {
        var rate = TransferRate()
        let total = 100_000_000
        XCTAssertNil(rate.sample(time: 0, bytes: 0, total: total)?.eta)
        XCTAssertEqual(rate.sample(time: 1000, bytes: 1_000_000, total: total)?.speed, 1_000_000)
        let sample = try XCTUnwrap(rate.sample(time: 2000, bytes: 5_000_000, total: total))
        XCTAssertEqual(sample.speed, 2_500_000)
        XCTAssertGreaterThan(try XCTUnwrap(sample.eta), 95_000_000 / 4_000_000.0)
        XCTAssertEqual(rate.sample(time: 3500, bytes: 11_000_000, total: total)?.speed, 3_500_000)
        XCTAssertEqual(rate.sample(time: 4500, bytes: 15_000_000, total: total)?.speed, 4_000_000)
        XCTAssertLessThan(try XCTUnwrap(rate.sample(time: 5500, bytes: 15_000_000, total: total)?.speed), 4_000_000)
        let stalled = try XCTUnwrap(rate.sample(time: 7500, bytes: 15_000_000, total: total))
        XCTAssertEqual(stalled.speed, 0)
        XCTAssertNil(stalled.eta)
    }

    func testResumeAndUnits() {
        var rate = TransferRate()
        let total = 100_000_000
        XCTAssertEqual(rate.sample(time: 0, bytes: 40_000_000, total: total)?.speed, 0)
        XCTAssertEqual(rate.sample(time: 1000, bytes: 42_000_000, total: total)?.speed, 2_000_000)
        rate.reset()
        XCTAssertNil(rate.sample(time: 2000, bytes: 42_000_000, total: total)?.eta)
        XCTAssertEqual(rate.sample(time: 3000, bytes: 44_000_000, total: total)?.speed, 2_000_000)
        XCTAssertNil(rate.sample(time: 9000, bytes: 45_000_000, total: total)?.eta)
        XCTAssertNil(rate.sample(time: 10000, bytes: 100, total: total)?.eta)
        XCTAssertNil(rate.sample(time: 10200, bytes: 200, total: total))
        XCTAssertEqual(TransferRate.formatSpeed(9_000_000), "9.0 MB/s")
        XCTAssertEqual(TransferRate.formatSpeed(500_000), "500 KB/s")
    }
}
