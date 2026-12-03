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
        print("OK: DesktopUpdateLogic assertions passed")
    }
}
