// Unit test for DesktopUpdateLogic: version/build comparison, URL trust guard,
// JSON parsing, and streaming SHA-256 calculation.
import Foundation

@main
enum UpdaterLogicTest {
    static func assertTrue(_ cond: Bool, _ msg: String) {
        if !cond {
            fputs("FAIL: \(msg)\n", stderr)
            exit(1)
        }
    }

    static func main() {
        let json = """
        {
          "ok": true,
          "versionName": "4.5.0",
          "build": 202612031,
          "arch": "arm64",
          "minMacOS": "14.0",
          "notes": "Desktop updater",
          "downloadUrl": "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.dmg",
          "updateUrl": "https://github.com/whtis/ownward/releases/download/v4.5.0/Ownward-macOS-arm64.zip",
          "updateSha256": "0123456789ABCDEF",
          "updateSizeBytes": 48234496,
          "minRequiredBuild": 202612000,
          "releaseUrl": "https://github.com/whtis/ownward/releases/tag/v4.5.0",
          "sha256": "ABCDEF0123456789"
        }
        """.data(using: .utf8)!
        guard let rel = DesktopRelease.parse(from: json) else {
            fputs("FAIL: failed to parse valid macos.json\n", stderr)
            exit(1)
        }
        assertTrue(rel.versionName == "4.5.0" && rel.build == 202612031, "parsed version/build mismatch")
        assertTrue(rel.sha256 == "abcdef0123456789", "sha256 should be lowercased")
        assertTrue(rel.updateSha256 == "0123456789abcdef", "updateSha256 should be lowercased")
        assertTrue(rel.updateSizeBytes == 48234496, "updateSizeBytes mismatch")
        assertTrue(rel.supportsSilentZipUpdate(feedURL: DesktopUpdateLogic.defaultFeedURL), "official zip update should be supported")
        assertTrue(rel.isMandatory(localBuild: 202611999), "build below minRequiredBuild should be mandatory")
        assertTrue(!rel.isMandatory(localBuild: 202612010), "build above minRequiredBuild should not be mandatory")

        assertTrue(DesktopUpdateLogic.hasUpdate(localBuild: 202612022, localVersion: "4.4.0", remote: rel), "higher remote build should trigger update")
        assertTrue(!DesktopUpdateLogic.hasUpdate(localBuild: 202612031, localVersion: "4.5.0", remote: rel), "equal build should be up to date")
        assertTrue(!DesktopUpdateLogic.hasUpdate(localBuild: 202612041, localVersion: "4.4.0", remote: rel), "newer local build should not downgrade")
        assertTrue(DesktopUpdateLogic.hasUpdate(localBuild: 0, localVersion: "4.4.0", remote: rel), "semver fallback when local build is 0")
        assertTrue(!DesktopUpdateLogic.hasUpdate(localBuild: 0, localVersion: "4.5.0", remote: rel), "equal semver fallback should be up to date")
        assertTrue(DesktopUpdateLogic.compareSemver("4.5.0", "4.5.0-beta.1") > 0, "stable beats prerelease")

        let defaultFeed = DesktopUpdateLogic.defaultFeedURL
        assertTrue(DesktopUpdateLogic.isTrustedDownloadURL(URL(string: rel.downloadUrl)!, feedURL: defaultFeed), "official GitHub download URL should be trusted")
        assertTrue(!DesktopUpdateLogic.isTrustedDownloadURL(URL(string: "https://evil.example.com/Ownward.dmg")!, feedURL: defaultFeed), "untrusted host must be rejected")
        assertTrue(!DesktopUpdateLogic.isTrustedDownloadURL(URL(string: "http://github.com/whtis/ownward/releases/download/v4.5.0/Ownward.dmg")!, feedURL: defaultFeed), "plain http github download must be rejected")

        let localFeed = URL(string: "http://127.0.0.1:4599/macos.json")!
        assertTrue(DesktopUpdateLogic.isTrustedDownloadURL(URL(string: "http://127.0.0.1:4599/Ownward.dmg")!, feedURL: localFeed), "custom feed same-origin download should be allowed")
        assertTrue(!DesktopUpdateLogic.isTrustedDownloadURL(URL(string: "http://127.0.0.1:4600/Ownward.dmg")!, feedURL: localFeed), "different port on custom feed must be rejected")

        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("ownward-sha-test-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: tmp) }
        try! Data("ownward-desktop".utf8).write(to: tmp)
        let sha = try! DesktopUpdateLogic.sha256Hex(of: tmp)
        assertTrue(sha == "8719358342e5238a19c999a38711dca771c82ccc823f2ad06b631fa079e46ff1", "unexpected sha256: \(sha)")

        // canAutoSwapBundle guard checks
        assertTrue(!DesktopUpdateLogic.canAutoSwapBundle(bundleURL: URL(fileURLWithPath: "/Volumes/Ownward/Ownward.app")), "mounted volume must not auto-swap")
        assertTrue(!DesktopUpdateLogic.canAutoSwapBundle(bundleURL: URL(fileURLWithPath: "/private/var/folders/xx/AppTranslocation/ABC/d/Ownward.app")), "translocated app must not auto-swap")

        // Stage validation + atomic swap helper roundtrip
        let fm = FileManager.default
        let sandbox = fm.temporaryDirectory.appendingPathComponent("ownward-swap-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: sandbox) }
        try! fm.createDirectory(at: sandbox, withIntermediateDirectories: true)
        let targetApp = sandbox.appendingPathComponent("Ownward.app", isDirectory: true)
        let stagedRoot = sandbox.appendingPathComponent("stage-202612031", isDirectory: true)
        let stagedApp = stagedRoot.appendingPathComponent("ready/Ownward.app", isDirectory: true)
        for (appDir, ver, build) in [(targetApp, "4.4.0", "202612022"), (stagedApp, "4.5.0", "202612031")] {
            try! fm.createDirectory(at: appDir.appendingPathComponent("Contents/MacOS", isDirectory: true), withIntermediateDirectories: true)
            let plist: [String: Any] = [
                "CFBundleIdentifier": "ai.ownward.desktop",
                "CFBundleName": "Ownward",
                "CFBundleExecutable": "Ownward",
                "CFBundleShortVersionString": ver,
                "CFBundleVersion": build,
            ]
            let pData = try! PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            try! pData.write(to: appDir.appendingPathComponent("Contents/Info.plist"))
            let bin = appDir.appendingPathComponent("Contents/MacOS/Ownward")
            try! Data("#!/bin/sh\necho \(ver)\n".utf8).write(to: bin)
            try! fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bin.path)
        }
        assertTrue(DesktopUpdateLogic.canAutoSwapBundle(bundleURL: targetApp), "writable local app should allow auto-swap")
        assertTrue(
            DesktopUpdateLogic.validateStagedApp(at: stagedApp, expectedBuild: 202612031, localBuild: 202612022, verifySignature: false) == nil,
            "valid staged app should pass metadata validation"
        )
        assertTrue(
            DesktopUpdateLogic.validateStagedApp(at: stagedApp, expectedBuild: 202612099, localBuild: 202612022, verifySignature: false) != nil,
            "mismatched expected build must be rejected"
        )
        assertTrue(
            DesktopUpdateLogic.validateStagedApp(at: stagedApp, expectedBuild: 202612031, localBuild: 202612031, verifySignature: false) != nil,
            "non-increasing build must be rejected"
        )

        let helper = sandbox.appendingPathComponent("swap.sh")
        try! DesktopUpdateLogic.swapHelperScript().write(to: helper, atomically: true, encoding: .utf8)
        try! fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: helper.path)
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = [helper.path, "0", targetApp.path, stagedApp.path, "0", stagedRoot.path]
        try! proc.run()
        proc.waitUntilExit()
        assertTrue(proc.terminationStatus == 0, "atomic swap helper exited with \(proc.terminationStatus)")
        let swappedPlist = NSDictionary(contentsOf: targetApp.appendingPathComponent("Contents/Info.plist")) as? [String: Any]
        assertTrue((swappedPlist?["CFBundleVersion"] as? String) == "202612031", "target app should now contain new build")
        assertTrue(!fm.fileExists(atPath: stagedRoot.path), "staging directory should be cleaned up after swap")

        print("OK: DesktopUpdateLogic assertions passed")
    }
}
