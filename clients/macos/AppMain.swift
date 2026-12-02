import Cocoa

@main
enum OwnwardMain {
    static func main() {
        MainActor.assumeIsolated {
            let app = NSApplication.shared
            let delegate = AppDelegate()
            AppDelegate.shared = delegate
            app.delegate = delegate
            app.setActivationPolicy(Snapshot.requested ? .accessory : .regular)
            app.run()
        }
    }
}
