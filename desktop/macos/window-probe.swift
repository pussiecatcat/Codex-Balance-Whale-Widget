import AppKit
import CoreGraphics
import Darwin
import Foundation

struct Options {
    var bundleIDs: Set<String>
    var overlayBundleIDs: Set<String>
    var appPath: String?
    var intervalMilliseconds = 16
    var once = false
}

func optionValues(_ name: String) -> [String] {
    var values: [String] = []
    var index = 1
    while index < CommandLine.arguments.count {
        if CommandLine.arguments[index] == name, index + 1 < CommandLine.arguments.count {
            values.append(CommandLine.arguments[index + 1])
            index += 2
            continue
        }
        index += 1
    }
    return values
}

func parseOptions() -> Options {
    let environment = ProcessInfo.processInfo.environment
    var identifiers = optionValues("--bundle-id").flatMap {
        $0.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
    }
    if identifiers.isEmpty, let configured = environment["WHALE_CODEX_BUNDLE_ID"], !configured.isEmpty {
        identifiers = configured.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespaces) }
    }
    if identifiers.isEmpty {
        identifiers = ["com.openai.codex"]
    }
    let interval = optionValues("--interval-ms").last.flatMap(Int.init) ?? 16
    var overlays = optionValues("--overlay-bundle-id")
    if overlays.isEmpty {
        overlays = ["com.api-balance-whale.codex.desktop"]
    }
    return Options(
        bundleIDs: Set(identifiers.filter { !$0.isEmpty }),
        overlayBundleIDs: Set(overlays.filter { !$0.isEmpty }),
        appPath: optionValues("--app-path").last ?? environment["WHALE_CODEX_APP_PATH"],
        intervalMilliseconds: max(8, interval),
        once: CommandLine.arguments.contains("--once")
    )
}

func expectedApplicationPaths(_ options: Options) -> Set<String> {
    var paths = Set<String>()
    if let appPath = options.appPath {
        paths.insert(URL(fileURLWithPath: appPath).standardizedFileURL.path)
    }
    for bundleID in options.bundleIDs {
        if let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) {
            paths.insert(url.standardizedFileURL.path)
        }
    }
    if options.bundleIDs.contains("com.openai.codex") {
        paths.insert("/Applications/ChatGPT.app")
    }
    return paths
}

func executablePath(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 4096)
    let length = proc_pidpath(pid, &buffer, UInt32(buffer.count))
    guard length > 0 else { return nil }
    return String(cString: buffer)
}

func matchingProcessIDs(_ options: Options) -> [pid_t] {
    let expectedPaths = expectedApplicationPaths(options)
    let estimatedBytes = proc_listpids(UInt32(PROC_ALL_PIDS), 0, nil, 0)
    let capacity = max(64, Int(estimatedBytes) / MemoryLayout<pid_t>.size + 32)
    var pids = [pid_t](repeating: 0, count: capacity)
    let bytes = pids.withUnsafeMutableBytes { buffer in
        proc_listpids(UInt32(PROC_ALL_PIDS), 0, buffer.baseAddress, Int32(buffer.count))
    }
    guard bytes > 0 else { return [] }
    let count = Int(bytes) / MemoryLayout<pid_t>.size
    return pids.prefix(count).filter { pid in
        guard pid > 0, let executable = executablePath(pid) else { return false }
        if expectedPaths.contains(where: { executable.hasPrefix($0 + "/Contents/MacOS/") }) {
            return true
        }
        return options.bundleIDs.contains("com.openai.codex")
            && executable.contains("/ChatGPT.app/Contents/MacOS/")
    }
}

func overlayProcessIDs(_ options: Options) -> Set<pid_t> {
    var pids = Set<pid_t>()
    for bundleID in options.overlayBundleIDs {
        for application in NSRunningApplication.runningApplications(withBundleIdentifier: bundleID) {
            pids.insert(application.processIdentifier)
        }
    }
    return pids
}

struct HostWindow {
    let windowNumber: UInt32
    let ownerPID: pid_t
    let bounds: CGRect
}

struct StackedWindow {
    let windowNumber: UInt32
    let ownerPID: pid_t
    let area: CGFloat
}

func onScreenWindows() -> [[String: Any]] {
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
}

// Visible normal-level windows, front to back, down to the host window.
func normalWindows(_ rawWindows: [[String: Any]], through hostWindowNumber: UInt32) -> [StackedWindow] {
    var stack: [StackedWindow] = []
    for info in rawWindows {
        guard let ownerPID = info[kCGWindowOwnerPID as String] as? pid_t,
              let windowNumber = info[kCGWindowNumber as String] as? UInt32,
              let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
              let width = boundsDictionary["Width"] as? CGFloat,
              let height = boundsDictionary["Height"] as? CGFloat,
              (info[kCGWindowLayer as String] as? Int ?? 0) == 0,
              (info[kCGWindowAlpha as String] as? Double ?? 1) > 0.01
        else { continue }
        stack.append(StackedWindow(windowNumber: windowNumber, ownerPID: ownerPID, area: width * height))
        if windowNumber == hostWindowNumber { break }
    }
    return stack
}

// Whether the widget overlay sits directly above the host window: in front of
// it, with nothing but the widget's own windows in between. nil when either
// window is not a visible normal-level window (for example while the overlay
// floats above everything because Codex is the active app).
func overlayPlaced(host: HostWindow?, overlayPIDs: Set<pid_t>, stack: [StackedWindow]) -> Bool? {
    guard let host, !overlayPIDs.isEmpty,
          let hostIndex = stack.firstIndex(where: { $0.windowNumber == host.windowNumber })
    else { return nil }
    let overlayIndex = stack.indices
        .filter { overlayPIDs.contains(stack[$0].ownerPID) }
        .max { stack[$0].area < stack[$1].area }
    guard let overlayIndex else { return nil }
    if overlayIndex > hostIndex { return false }
    return stack[(overlayIndex + 1)..<hostIndex].allSatisfy { overlayPIDs.contains($0.ownerPID) }
}

func hostWindow(for processIDs: [pid_t], in rawWindows: [[String: Any]]) -> HostWindow? {
    let processIDs = Set(processIDs)
    guard !processIDs.isEmpty else { return nil }

    let candidates: [HostWindow] = rawWindows.compactMap { info in
        guard let ownerPID = info[kCGWindowOwnerPID as String] as? pid_t,
              processIDs.contains(ownerPID),
              let windowNumber = info[kCGWindowNumber as String] as? UInt32,
              let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
              let x = boundsDictionary["X"] as? CGFloat,
              let y = boundsDictionary["Y"] as? CGFloat,
              let width = boundsDictionary["Width"] as? CGFloat,
              let height = boundsDictionary["Height"] as? CGFloat
        else { return nil }
        let bounds = CGRect(x: x, y: y, width: width, height: height)
        let layer = info[kCGWindowLayer as String] as? Int ?? 0
        let alpha = info[kCGWindowAlpha as String] as? Double ?? 1
        let onscreen = info[kCGWindowIsOnscreen as String] as? Bool ?? true
        guard layer == 0, alpha > 0.01, onscreen,
              bounds.width >= 320, bounds.height >= 200
        else { return nil }
        return HostWindow(windowNumber: windowNumber, ownerPID: ownerPID, bounds: bounds)
    }

    let frontmostPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
    return candidates.first(where: { $0.ownerPID == frontmostPID }) ?? candidates.first
}

func emit(_ state: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0a]))
}

let options = parseOptions()
var lastWindowNumber: UInt32 = 0
var lastOwnerPID: pid_t = 0
var lastBounds = CGRect.zero
var lastEncoded = ""
var lastHeartbeat = Date.distantPast
var cachedProcessIDs: [pid_t] = []
var cachedOverlayPIDs = Set<pid_t>()
var lastProcessScan = Date.distantPast

func sample() {
    autoreleasepool {
        if Date().timeIntervalSince(lastProcessScan) >= 0.25 {
            cachedProcessIDs = matchingProcessIDs(options)
            cachedOverlayPIDs = overlayProcessIDs(options)
            lastProcessScan = Date()
        }
        let processIDs = cachedProcessIDs
        let rawWindows = processIDs.isEmpty ? [] : onScreenWindows()
        let window = hostWindow(for: processIDs, in: rawWindows)
        let frontmostPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let hostFrontmost = frontmostPID.map { processIDs.contains($0) } ?? false
        // While Codex is active the overlay floats and its order is not used.
        let placed = hostFrontmost ? nil : window.flatMap {
            overlayPlaced(host: $0, overlayPIDs: cachedOverlayPIDs, stack: normalWindows(rawWindows, through: $0.windowNumber))
        }
        if let window {
            lastWindowNumber = window.windowNumber
            lastOwnerPID = window.ownerPID
            lastBounds = window.bounds
        }

        let hostAlive = !processIDs.isEmpty
        let visible = hostAlive && window != nil
        let bounds = window?.bounds ?? lastBounds
        let scale = window.flatMap { _ in NSScreen.main?.backingScaleFactor } ?? NSScreen.main?.backingScaleFactor ?? 1
        var state: [String: Any] = [
            "hostAlive": hostAlive,
            "hostPid": window?.ownerPID ?? lastOwnerPID,
            "window": String(window?.windowNumber ?? lastWindowNumber),
            "visible": visible,
            "attached": visible,
            "nativeFollowing": false,
            "hostFrontmost": hostFrontmost,
            "overlayPlaced": placed.map { $0 as Any } ?? NSNull(),
            "followMode": "macos-cgwindow-poll",
            "dpi": 72.0 * scale,
            "bounds": [
                "x": Double(bounds.origin.x),
                "y": Double(bounds.origin.y),
                "width": Double(bounds.width),
                "height": Double(bounds.height)
            ],
            "bundleId": hostAlive ? (options.bundleIDs.first ?? "unknown") : NSNull()
        ]
        if ProcessInfo.processInfo.environment["WHALE_PROBE_DEBUG"] == "1" {
            state["processIds"] = processIDs
        }

        do {
            let data = try JSONSerialization.data(withJSONObject: state, options: [.sortedKeys])
            let encoded = String(data: data, encoding: .utf8) ?? ""
            let now = Date()
            if encoded != lastEncoded || now.timeIntervalSince(lastHeartbeat) >= 1 {
                try emit(state)
                lastEncoded = encoded
                lastHeartbeat = now
            }
        } catch {
            FileHandle.standardError.write(Data("window probe serialization failed\n".utf8))
        }
    }
}

if options.once {
    sample()
} else {
    // Sample from a timer on the main run loop instead of a sleep loop:
    // NSWorkspace only updates frontmostApplication when its notifications are
    // delivered by this run loop, and a sleeping loop would freeze
    // hostFrontmost at its first value.
    let timer = Timer(timeInterval: Double(options.intervalMilliseconds) / 1000.0, repeats: true) { _ in sample() }
    RunLoop.main.add(timer, forMode: .common)
    sample()
    RunLoop.main.run()
}
