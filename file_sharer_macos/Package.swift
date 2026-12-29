// swift-tools-version: 5.10
import PackageDescription
import Foundation

// Core-only mode permits offline protocol tests without the 45 MB binary.
// Normal app builds require the pinned, checksum-verified XCFramework.
let coreOnly = ProcessInfo.processInfo.environment["PEERLINK_CORE_ONLY"] == "1"
var targets: [Target] = [
    .target(name: "PeerLinkCore"),
    .executableTarget(name: "ProtocolHarness", dependencies: ["PeerLinkCore"]),
    .testTarget(name: "PeerLinkCoreTests", dependencies: ["PeerLinkCore"])
]
if !coreOnly {
    targets += [
        .binaryTarget(name: "WebRTC", path: "Vendor/WebRTC.xcframework"),
        .target(name: "PeerLinkTransport", dependencies: ["PeerLinkCore", "WebRTC"]),
        .executableTarget(name: "PeerLinkMac", dependencies: ["PeerLinkCore", "PeerLinkTransport"]),
        .testTarget(name: "PeerLinkTransportTests", dependencies: ["PeerLinkCore", "PeerLinkTransport"]),
        .testTarget(name: "PeerLinkMacTests", dependencies: ["PeerLinkMac"])
    ]
}
let package = Package(
    name: "PeerLinkMac", platforms: [.macOS(.v13)],
    products: [.executable(name: "ProtocolHarness", targets: ["ProtocolHarness"])] + (coreOnly ? [] : [.executable(name: "PeerLink", targets: ["PeerLinkMac"])]),
    targets: targets
)
