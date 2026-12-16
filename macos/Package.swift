// swift-tools-version: 6.0
import PackageDescription

// HivemindKit holds everything testable without AppKit, a network or a child
// process; the two apps are thin shells over it (macos/build.sh).
let package = Package(
  name: "HivemindMac",
  platforms: [.macOS(.v13)],
  products: [
    .library(name: "HivemindKit", targets: ["HivemindKit"]),
    .executable(name: "Hivemind", targets: ["HivemindApp"]),
    .executable(name: "HivemindServer", targets: ["HivemindServerApp"]),
  ],
  targets: [
    // The CLI screen patterns live in src/shared (Resources/cli-screen-patterns.json links there), embedded in the
    // code so the apps need no resource bundle (CLIScreenPatterns.swift).
    .target(name: "HivemindKit", resources: [.embedInCode("Resources/cli-screen-patterns.json")]),
    .executableTarget(name: "HivemindApp", dependencies: ["HivemindKit"]),
    .executableTarget(name: "HivemindServerApp", dependencies: ["HivemindKit"]),
    .testTarget(name: "HivemindKitTests", dependencies: ["HivemindKit"]),
  ]
)
