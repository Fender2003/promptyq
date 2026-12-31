// PromptyQ — Native macOS Floating Collapsible Side Panel Utility
// Zero Electron overhead (~2 MB binary) · Swift 5.9+ · AppKit + WebKit + Carbon
//
// Features:
//   - Q-Aperture native menu bar status item + global ⌘⇧P right-edge floating NSPanel
//   - Smoothly animates between Expanded (332px), Collapsed Edge Rail (44px), and Hidden
//   - Works beside full-screen T3 Code, Cursor, VS Code, Ghostty, iTerm2, Claude, Codex, Gemini
//   - Auto-syncs active project via kqueue DispatchSource watching ~/.promptyq/projects.json
//   - 1-click .dmg first-launch bootstrap + zero-login /auth/web-handoff session cookie
//   - Strictly validates server URLs (https:// or http://127.0.0.1 / http://localhost only)
//   - Persistent WKWebsiteDataStore cookies; never logs or passes tokens in URLs or args

import Cocoa
import CommonCrypto
import CoreFoundation
import QuartzCore
import WebKit
import Carbon

let DEFAULT_HOSTED_SERVER_URL = "https://v3.92-5-14-65.sslip.io"

// MARK: - Client Version & Update Helpers

enum ClientVersion {
    static let defaultVersion = "3.4.4"

    static let current: String = {
        if let raw = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
        return defaultVersion
    }()

    static func parseSemver(_ raw: String) -> (Int, Int, Int)? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            trimmed = String(trimmed.dropFirst())
        }
        if let cutIdx = trimmed.firstIndex(where: { $0 == "-" || $0 == "+" }) {
            trimmed = String(trimmed[..<cutIdx])
        }
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: ".", omittingEmptySubsequences: false)
        guard (1...3).contains(parts.count) else { return nil }
        var nums: [Int] = []
        for part in parts {
            guard !part.isEmpty, part.allSatisfy({ $0.isNumber }), let val = Int(part) else {
                return nil
            }
            nums.append(val)
        }
        let major = nums[0]
        let minor = nums.count > 1 ? nums[1] : 0
        let patch = nums.count > 2 ? nums[2] : 0
        return (major, minor, patch)
    }

    static func isNewer(_ latest: String, than current: String) -> Bool {
        guard let l = parseSemver(latest), let c = parseSemver(current) else {
            return false
        }
        if l == (0, 0, 0) {
            return false
        }
        return l > c
    }

    static func validatedHTTPSURL(_ raw: String?) -> URL? {
        guard let raw = raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 512 else { return nil }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        guard trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        guard let components = URLComponents(string: trimmed),
              components.user == nil,
              components.password == nil,
              let scheme = components.scheme?.lowercased(),
              scheme == "https",
              let host = components.host,
              !host.isEmpty else {
            return nil
        }
        return components.url
    }

    static func fallbackProjectIdentity(for folderPath: String) -> (projectId: String, name: String) {
        let canonicalURL = URL(fileURLWithPath: folderPath).standardizedFileURL.resolvingSymlinksInPath()
        let canonicalPath = canonicalURL.path
        let folderName = canonicalURL.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        let displayName = folderName.isEmpty ? "project" : folderName
        return (projectId: sha256HexPrefix(canonicalPath, length: 16), name: displayName)
    }

    private static func sha256HexPrefix(_ input: String, length: Int = 16) -> String {
        let data = Data(input.utf8)
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        data.withUnsafeBytes { bytes in
            _ = CC_SHA256(bytes.baseAddress, CC_LONG(data.count), &digest)
        }
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return String(hex.prefix(length))
    }
}

// MARK: - Strict Server URL Validation

enum ServerURLValidator {
    struct LaunchURLOverride: Equatable {
        let serverURL: String
        let projectId: String?
        let sessionId: String?
    }

    static let defaultServerURL = DEFAULT_HOSTED_SERVER_URL
    private static let allowedLoopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]

    /// Returns true if `raw` is a validated loopback URL (http/https on 127.0.0.1, localhost, or ::1).
    static func isLoopbackURL(_ raw: String) -> Bool {
        guard let normalized = normalizedBaseURL(raw),
              let components = URLComponents(string: normalized),
              let host = components.host?.lowercased() else {
            return false
        }
        return allowedLoopbackHosts.contains(host)
    }

    /// Returns the explicit validated integer port (`1024...65535`) if `raw` is a loopback
    /// `http://127.0.0.1:<port>` or `http://localhost:<port>` URL; returns `nil` otherwise.
    static func loopbackPort(for raw: String) -> Int? {
        guard let components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              scheme == "http",
              let host = components.host?.lowercased(),
              host == "127.0.0.1" || host == "localhost" else {
            return nil
        }
        guard let port = components.port, (1024...65535).contains(port) else {
            return nil
        }
        return port
    }

    /// Validates that a server URL uses https:// or loopback http:// (127.0.0.1 / localhost / ::1),
    /// contains no embedded credentials, and returns a normalized base URL without trailing slash.
    static func normalizedBaseURL(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 512 else { return nil }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        guard var components = URLComponents(string: trimmed) else { return nil }
        guard components.user == nil, components.password == nil else { return nil }
        guard let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }

        if scheme == "https" {
            // Valid remote or local TLS host.
        } else if scheme == "http" {
            guard allowedLoopbackHosts.contains(host) else { return nil }
        } else {
            return nil
        }

        components.query = nil
        components.fragment = nil
        let cleanPath = components.path.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        components.path = cleanPath
        guard let url = components.url else { return nil }
        return url.absoluteString.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
    }

    /// Parses a CLI `--url` value (e.g. `https://host/mini?project=<id>` or `http://127.0.0.1:8765`),
    /// validates via `normalizedBaseURL`, and extracts the validated origin plus optional `project` query item.
    static func parseLaunchURL(_ raw: String) -> LaunchURLOverride? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 1024 else { return nil }
        guard trimmed.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        guard let components = URLComponents(string: trimmed) else { return nil }
        guard components.user == nil, components.password == nil else { return nil }
        guard let scheme = components.scheme?.lowercased(),
              let host = components.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }

        if scheme == "https" {
            // Valid remote or local TLS host.
        } else if scheme == "http" {
            guard allowedLoopbackHosts.contains(host) else { return nil }
        } else {
            return nil
        }

        var originComponents = components
        originComponents.path = ""
        originComponents.query = nil
        originComponents.fragment = nil
        guard let originString = originComponents.url?.absoluteString,
              let normalizedOrigin = normalizedBaseURL(originString) else {
            return nil
        }

        let projectId = components.queryItems?
            .first(where: { item in
                (item.name == "project" || item.name == "project_id") &&
                !(item.value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            })?
            .value?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        let sessionId = components.queryItems?
            .first(where: { item in
                (item.name == "session" || item.name == "session_id") &&
                !(item.value?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            })?
            .value?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        return LaunchURLOverride(serverURL: normalizedOrigin, projectId: projectId, sessionId: sessionId)
    }

    static func isSafeExternalBrowserURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(), !host.isEmpty else {
            return false
        }
        if scheme == "https" { return true }
        if scheme == "http" { return allowedLoopbackHosts.contains(host) }
        return false
    }

    static func originKey(_ url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              let rawHost = url.host?.lowercased(),
              !rawHost.isEmpty else {
            return nil
        }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let port: Int
        if let explicitPort = url.port {
            port = explicitPort
        } else if scheme == "https" {
            port = 443
        } else if scheme == "http" {
            port = 80
        } else {
            return nil
        }
        return "\(scheme)://\(host):\(port)"
    }

    static func originKey(_ origin: WKSecurityOrigin) -> String? {
        let scheme = origin.`protocol`.lowercased()
        let rawHost = origin.host.lowercased()
        guard !scheme.isEmpty, !rawHost.isEmpty else { return nil }
        let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let port: Int
        if origin.port > 0 {
            port = origin.port
        } else if scheme == "https" {
            port = 443
        } else if scheme == "http" {
            port = 80
        } else {
            return nil
        }
        return "\(scheme)://\(host):\(port)"
    }
}

// MARK: - Local Config & Auto-Project File Watcher

struct ActiveProjectInfo: Equatable {
    let projectId: String?
    let projectName: String?
}

final class ProjectsFileWatcher {
    private let promptyqDirURL: URL
    private let projectsFileURL: URL
    private let configFileURL: URL
    private let queue = DispatchQueue(label: "io.promptyq.mini.filewatcher", qos: .utility)

    private var dirSource: DispatchSourceFileSystemObject?
    private var fileSource: DispatchSourceFileSystemObject?
    private var fallbackTimer: DispatchSourceTimer?
    private var lastProject: ActiveProjectInfo?
    private var lastConfigServerURL: String?

    var onActiveProjectChanged: ((ActiveProjectInfo) -> Void)?
    var onConfigServerURLChanged: ((String) -> Void)?

    init(homeDirectory: URL = FileManager.default.homeDirectoryForCurrentUser) {
        self.promptyqDirURL = homeDirectory.appendingPathComponent(".promptyq", isDirectory: true)
        self.projectsFileURL = promptyqDirURL.appendingPathComponent("projects.json", isDirectory: false)
        self.configFileURL = promptyqDirURL.appendingPathComponent("config.json", isDirectory: false)
    }

    func seedInitialState(project: ActiveProjectInfo, configServerURL: String?) {
        queue.sync {
            self.lastProject = project
            self.lastConfigServerURL = configServerURL
        }
    }

    func start() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.armWatchers()
            self.scanNow()
            self.startFallbackTimer()
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.cancelSources()
            self.fallbackTimer?.cancel()
            self.fallbackTimer = nil
        }
    }

    func readActiveProjectSync() -> ActiveProjectInfo {
        return Self.parseProjectsFile(at: projectsFileURL)
    }

    func readConfiguredServerURLSync() -> String? {
        return Self.parseConfigServerURL(at: configFileURL)
    }

    func hasAPITokenSync() -> Bool {
        return readAPITokenForHandoffSync() != nil
    }

    /// Reads api_token (or legacy token) from ~/.promptyq/config.json strictly for
    /// Authorization: Bearer /auth/web-handoff exchange. Never log or place in URLs.
    func readAPITokenForHandoffSync() -> String? {
        guard let data = try? Data(contentsOf: configFileURL),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []),
              let dict = raw as? [String: Any] else {
            return nil
        }
        for key in ["api_token", "token"] {
            if let val = dict[key] as? String {
                let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    return trimmed
                }
            }
        }
        return nil
    }

    private func cancelSources() {
        dirSource?.cancel()
        dirSource = nil
        fileSource?.cancel()
        fileSource = nil
    }

    private func armWatchers() {
        cancelSources()

        let dirFD = open(promptyqDirURL.path, O_EVTONLY)
        if dirFD >= 0 {
            let src = DispatchSource.makeFileSystemObjectSource(
                fileDescriptor: dirFD,
                eventMask: [.write, .rename, .delete, .extend, .attrib],
                queue: queue
            )
            src.setEventHandler { [weak self, weak src] in
                guard let self = self, let src = src else { return }
                let flags = src.data
                self.scanNow()
                if flags.contains(.delete) || flags.contains(.rename) {
                    self.queue.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                        self?.armWatchers()
                    }
                } else if self.fileSource == nil {
                    self.armProjectsFileSource()
                }
            }
            src.setCancelHandler {
                close(dirFD)
            }
            src.resume()
            dirSource = src
        }

        armProjectsFileSource()
    }

    private func armProjectsFileSource() {
        fileSource?.cancel()
        fileSource = nil

        let fileFD = open(projectsFileURL.path, O_EVTONLY)
        guard fileFD >= 0 else { return }
        let src = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fileFD,
            eventMask: [.write, .rename, .delete, .extend],
            queue: queue
        )
        src.setEventHandler { [weak self, weak src] in
            guard let self = self, let src = src else { return }
            let flags = src.data
            self.scanNow()
            if flags.contains(.delete) || flags.contains(.rename) {
                self.queue.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                    self?.armProjectsFileSource()
                    self?.scanNow()
                }
            }
        }
        src.setCancelHandler {
            close(fileFD)
        }
        src.resume()
        fileSource = src
    }

    private func startFallbackTimer() {
        fallbackTimer?.cancel()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 4.0, repeating: 4.0)
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            if self.dirSource == nil || self.fileSource == nil {
                self.armWatchers()
            }
            self.scanNow()
        }
        timer.resume()
        fallbackTimer = timer
    }

    private func scanNow() {
        let current = Self.parseProjectsFile(at: projectsFileURL)
        if current != lastProject {
            lastProject = current
            DispatchQueue.main.async { [weak self] in
                self?.onActiveProjectChanged?(current)
            }
        }
        if let cfgURL = Self.parseConfigServerURL(at: configFileURL), cfgURL != lastConfigServerURL {
            lastConfigServerURL = cfgURL
            DispatchQueue.main.async { [weak self] in
                self?.onConfigServerURLChanged?(cfgURL)
            }
        }
    }

    private static func parseProjectsFile(at url: URL) -> ActiveProjectInfo {
        guard let data = try? Data(contentsOf: url),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []),
              let dict = raw as? [String: Any] else {
            return ActiveProjectInfo(projectId: nil, projectName: nil)
        }

        var activeId: String?
        for key in ["active_project_id", "current_project_id", "activeProjectId"] {
            if let value = dict[key] as? String {
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    activeId = trimmed
                    break
                }
            }
        }
        if activeId == nil {
            if let str = dict["active_project"] as? String {
                let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { activeId = trimmed }
            } else if let obj = dict["active_project"] as? [String: Any],
                      let id = (obj["project_id"] as? String) ?? (obj["id"] as? String) {
                let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { activeId = trimmed }
            }
        }

        var activeName: String?
        if let pid = activeId {
            if let projMap = dict["projects"] as? [String: Any],
               let entry = projMap[pid] as? [String: Any],
               let name = entry["name"] as? String,
               !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                activeName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            } else if let projArr = dict["projects"] as? [[String: Any]] {
                for entry in projArr {
                    let entryId = (entry["project_id"] as? String) ?? (entry["id"] as? String)
                    if entryId == pid, let name = entry["name"] as? String,
                       !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        activeName = name.trimmingCharacters(in: .whitespacesAndNewlines)
                        break
                    }
                }
            }
        }

        return ActiveProjectInfo(projectId: activeId, projectName: activeName)
    }

    /// Reads ONLY the server_url field from ~/.promptyq/config.json — never reads or logs tokens.
    private static func parseConfigServerURL(at url: URL) -> String? {
        guard let data = try? Data(contentsOf: url),
              let raw = try? JSONSerialization.jsonObject(with: data, options: []),
              let dict = raw as? [String: Any] else {
            return nil
        }
        for key in ["server_url", "serverUrl", "api_url"] {
            if let val = dict[key] as? String,
               let normalized = ServerURLValidator.normalizedBaseURL(val) {
                return normalized
            }
        }
        return nil
    }
}

// MARK: - Global ⌘⇧P Hotkey via Carbon

final class GlobalHotKey {
    private var hotKeyRef: EventHotKeyRef?
    private var eventHandlerRef: EventHandlerRef?
    private let handler: () -> Void
    private let signature: OSType = 0x50514D4E // 'PQMN'
    private let hotKeyId: UInt32 = 1

    init(keyCode: UInt32, modifiers: UInt32, handler: @escaping () -> Void) {
        self.handler = handler
        register(keyCode: keyCode, modifiers: modifiers)
    }

    deinit {
        unregister()
    }

    private func register(keyCode: UInt32, modifiers: UInt32) {
        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let callback: EventHandlerUPP = { _, eventRef, userData in
            guard let eventRef = eventRef, let userData = userData else {
                return OSStatus(eventNotHandledErr)
            }
            let instance = Unmanaged<GlobalHotKey>.fromOpaque(userData).takeUnretainedValue()
            var hkID = EventHotKeyID()
            let status = GetEventParameter(
                eventRef,
                EventParamName(kEventParamDirectObject),
                EventParamType(typeEventHotKeyID),
                nil,
                MemoryLayout<EventHotKeyID>.size,
                nil,
                &hkID
            )
            if status == noErr && hkID.signature == instance.signature && hkID.id == instance.hotKeyId {
                DispatchQueue.main.async {
                    instance.handler()
                }
                return noErr
            }
            return OSStatus(eventNotHandledErr)
        }

        InstallEventHandler(
            GetApplicationEventTarget(),
            callback,
            1,
            &eventSpec,
            selfPtr,
            &eventHandlerRef
        )

        let id = EventHotKeyID(signature: signature, id: hotKeyId)
        RegisterEventHotKey(
            keyCode,
            modifiers,
            id,
            GetApplicationEventTarget(),
            0,
            &hotKeyRef
        )
    }

    func unregister() {
        if let ref = hotKeyRef {
            UnregisterEventHotKey(ref)
            hotKeyRef = nil
        }
        if let handlerRef = eventHandlerRef {
            RemoveEventHandler(handlerRef)
            eventHandlerRef = nil
        }
    }
}

// MARK: - Native Top Drag Handle Strip

final class DragHandleView: NSView {
    var isCollapsedRail: Bool = false {
        didSet {
            if oldValue != isCollapsedRail {
                needsDisplay = true
            }
        }
    }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor
        toolTip = "Drag to move PromptyQ Mini"
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        return true
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let pillWidth: CGFloat = isCollapsedRail ? 18.0 : 28.0
        let pillHeight: CGFloat = isCollapsedRail ? 3.0 : 3.5
        let pillRect = NSRect(
            x: (bounds.width - pillWidth) / 2.0,
            y: (bounds.height - pillHeight) / 2.0,
            width: pillWidth,
            height: pillHeight
        )
        let path = NSBezierPath(
            roundedRect: pillRect,
            xRadius: pillHeight / 2.0,
            yRadius: pillHeight / 2.0
        )
        NSColor.labelColor.withAlphaComponent(0.22).setFill()
        path.fill()
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        addCursorRect(bounds, cursor: .openHand)
    }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

// MARK: - Dynamic Appearance Container

final class VisualEffectContainerView: NSVisualEffectView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        updateBorderColor()
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        updateBorderColor()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateBorderColor()
    }

    private func updateBorderColor() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            self.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.35).cgColor
        }
    }
}

// MARK: - Floating Non-Activating Draggable Panel

final class FloatingMiniPanel: NSPanel {
    private(set) var lastLeftMouseDownEvent: NSEvent?

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.nonactivatingPanel, .borderless, .resizable],
            backing: .buffered,
            defer: false
        )
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = false
        hidesOnDeactivate = false
        isOpaque = false
        backgroundColor = .clear
        appearance = NSAppearance(named: .darkAqua)
        hasShadow = true
        minSize = NSSize(width: 44, height: 120)
        maxSize = NSSize(width: 440, height: 4000)
        isMovable = true
        isMovableByWindowBackground = false
    }

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown {
            lastLeftMouseDownEvent = event
        } else if event.type == .leftMouseUp {
            lastLeftMouseDownEvent = nil
        }
        super.sendEvent(event)
    }

    override var canBecomeKey: Bool { return true }
    override var canBecomeMain: Bool { return false }
}

// MARK: - App Delegate & Controller

enum DrawerState {
    case expanded
    case collapsed
    case hidden
}

final class PromptyQMiniAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    static let clientVersion: String = ClientVersion.current
    private static let serverURLDefaultsKey = "promptyq.serverUrl"
    private static let panelOriginRightXKey = "promptyq.panelOriginRightX"
    private static let panelTopYKey = "promptyq.panelTopY"
    private static let autoStartCooldownSeconds: TimeInterval = 10.0
    private static let autoStartTimeoutSeconds: TimeInterval = 18.0
    private static let remoteTailSyncIntervalSeconds: TimeInterval = 30.0
    private static let remoteTailSyncTimeoutSeconds: TimeInterval = 60.0
    private static let expandedWidth: CGFloat = 332
    private static let collapsedWidth: CGFloat = 44
    private static let dragBarHeight: CGFloat = 14
    private static let edgeMargin: CGFloat = 8
    private static let verticalInset: CGFloat = 12
    private static let pKeyCode: UInt32 = 35 // kVK_ANSI_P

    private var statusItem: NSStatusItem?
    private var projectMenuItem: NSMenuItem?
    private var updateMenuItem: NSMenuItem?
    private var toggleRailMenuItem: NSMenuItem?
    private var addProjectMenuItem: NSMenuItem?
    private var panel: FloatingMiniPanel?
    private var dragHandleView: DragHandleView?
    private var webView: WKWebView?
    private var hotKey: GlobalHotKey?
    private let watcher = ProjectsFileWatcher()

    private var drawerState: DrawerState = .hidden
    private var preferredExpandedHeight: CGFloat = 460
    private var preferredCollapsedHeight: CGFloat = 156
    private var programmaticFrameUpdateCount: Int = 0
    private var isProgrammaticFrameUpdate: Bool {
        return programmaticFrameUpdateCount > 0
    }
    private var serverURL: String = ServerURLValidator.defaultServerURL
    private var cliLaunchOverride: ServerURLValidator.LaunchURLOverride?
    private var activeProject: ActiveProjectInfo = ActiveProjectInfo(projectId: nil, projectName: nil)
    private var isMiniLoaded = false
    private var miniLoadGeneration: UInt64 = 0
    private var isBootstrappingClient = false
    private var isRemoteTailSyncRunning = false
    private var pendingRemoteTailSyncMaxAgeDays: Int?
    private var pendingRemoteTailSyncNotify = false
    private var pendingRemoteTailSyncAgain = false
    private var remoteTailSyncTimer: Timer?
    private var lastAutoStartAttempt: Date?
    private var isAutoStartingLocalServer = false
    private var isFolderPickerOpen = false
    private var pendingPickedFolderPath: String?
    private var pendingRemoteEnabledProject: (projectId: String, name: String)?
    private var availableUpdateVersion: String?
    private var availableUpdateURL: URL?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        installMainMenu()

        cliLaunchOverride = Self.parseCLIURLOverride()
        let initialDiskProject = watcher.readActiveProjectSync()
        let initialDiskServerURL = watcher.readConfiguredServerURLSync()
        watcher.seedInitialState(project: initialDiskProject, configServerURL: initialDiskServerURL)

        resolveInitialServerURL(diskConfigServerURL: initialDiskServerURL)
        if let cliProjectId = cliLaunchOverride?.projectId, !cliProjectId.isEmpty {
            if initialDiskProject.projectId == cliProjectId {
                activeProject = initialDiskProject
            } else {
                activeProject = ActiveProjectInfo(projectId: cliProjectId, projectName: nil)
            }
        } else {
            activeProject = initialDiskProject
        }

        setupStatusBar()
        setupFloatingPanel()
        setupGlobalHotKey()
        setupWatcher()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenParametersChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )

        setDrawerState(.expanded, animated: true)
        if !ServerURLValidator.isLoopbackURL(serverURL) && !watcher.hasAPITokenSync() {
            runFirstLaunchBootstrapIfNeeded { [weak self] in
                guard let self = self else { return }
                self.loadMiniURL(clearCache: true)
                self.syncLocalTranscriptsIfRemote(notifyWebViewOnDone: true)
            }
        } else {
            loadMiniURL(clearCache: true)
            syncLocalTranscriptsIfRemote(notifyWebViewOnDone: true)
        }
        startRemoteTailSyncTimer()
        checkForClientUpdate()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        setDrawerState(.expanded, animated: true)
        panel?.orderFrontRegardless()
        panel?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        remoteTailSyncTimer?.invalidate()
        remoteTailSyncTimer = nil
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "promptyq")
        hotKey?.unregister()
        watcher.stop()
        NotificationCenter.default.removeObserver(self)
    }

    // MARK: Standard App & Edit Menu (⌘Q, ⌘Z, ⇧⌘Z, ⌘X, ⌘C, ⌘V, ⌘A)

    private func installMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu(title: "PromptyQ")
        appMenu.addItem(
            NSMenuItem(
                title: "Quit PromptyQ",
                action: #selector(NSApplication.terminate(_:)),
                keyEquivalent: "q"
            )
        )
        appMenuItem.submenu = appMenu

        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z"))

        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)

        editMenu.addItem(.separator())
        editMenu.addItem(NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))

        editMenuItem.submenu = editMenu
        NSApp.mainMenu = mainMenu
    }

    // MARK: Server URL & CLI Configuration

    private static func isMiniPath(_ path: String) -> Bool {
        return path == "/mini" || path == "/mini/"
    }

    private static func parseCLIURLOverride(from args: [String] = CommandLine.arguments) -> ServerURLValidator.LaunchURLOverride? {
        var result: ServerURLValidator.LaunchURLOverride?
        var idx = 1
        while idx < args.count {
            let arg = args[idx]
            if arg == "--url" {
                if idx + 1 < args.count {
                    if let parsed = ServerURLValidator.parseLaunchURL(args[idx + 1]) {
                        result = parsed
                    }
                    idx += 2
                } else {
                    idx += 1
                }
            } else if arg.hasPrefix("--url=") {
                let raw = String(arg.dropFirst("--url=".count))
                if let parsed = ServerURLValidator.parseLaunchURL(raw) {
                    result = parsed
                }
                idx += 1
            } else {
                idx += 1
            }
        }
        return result
    }

    private func resolveInitialServerURL(diskConfigServerURL: String? = nil) {
        if let cliURL = cliLaunchOverride?.serverURL {
            serverURL = cliURL
            return
        }
        if let saved = UserDefaults.standard.string(forKey: Self.serverURLDefaultsKey),
           let valid = ServerURLValidator.normalizedBaseURL(saved) {
            serverURL = valid
            return
        }
        if let fromConfig = diskConfigServerURL ?? watcher.readConfiguredServerURLSync() {
            serverURL = fromConfig
            return
        }
        serverURL = ServerURLValidator.defaultServerURL
    }

    private func buildMiniURL() -> URL? {
        guard var components = URLComponents(string: "\(serverURL)/mini") else { return nil }
        var items: [URLQueryItem] = []
        if let pid = activeProject.projectId, !pid.isEmpty {
            items.append(URLQueryItem(name: "project", value: pid))
        }
        if let sid = cliLaunchOverride?.sessionId, !sid.isEmpty {
            items.append(URLQueryItem(name: "session", value: sid))
        }
        items.append(URLQueryItem(name: "collapsed", value: (drawerState == .collapsed) ? "1" : "0"))
        items.append(URLQueryItem(name: "client_version", value: Self.clientVersion))
        components.queryItems = items
        return components.url
    }

    // MARK: Status Bar Menu (Option 1 Q-Aperture Template Icon)

    private static func makeQApertureMenuBarIcon() -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else {
                return false
            }

            // 1. Centered geometric Q rounded-square frame
            let frameRect = NSRect(x: 2.75, y: 2.75, width: 11.5, height: 11.5)
            let framePath = NSBezierPath(roundedRect: frameRect, xRadius: 3.1, yRadius: 3.1)
            framePath.lineWidth = 1.9
            NSColor.black.setStroke()
            framePath.stroke()

            // 2. Crisp 45° aperture notch carved out of the bottom-right corner
            ctx.saveGState()
            ctx.setBlendMode(.clear)
            ctx.setLineCap(.round)
            ctx.setLineWidth(3.8)
            ctx.move(to: CGPoint(x: 10.2, y: 10.2))
            ctx.addLine(to: CGPoint(x: 15.8, y: 15.8))
            ctx.strokePath()
            ctx.restoreGState()

            // 3. 45° calibration cut stroke
            let cutPath = NSBezierPath()
            cutPath.lineWidth = 1.85
            cutPath.lineCapStyle = .round
            cutPath.move(to: NSPoint(x: 10.6, y: 10.6))
            cutPath.line(to: NSPoint(x: 15.5, y: 15.5))
            NSColor.black.setStroke()
            cutPath.stroke()

            // 4. Subtle center aperture signal dot
            let dotRect = NSRect(x: 7.1, y: 7.1, width: 2.8, height: 2.8)
            let dotPath = NSBezierPath(ovalIn: dotRect)
            NSColor.black.setFill()
            dotPath.fill()

            return true
        }
        image.isTemplate = true
        return image
    }

    private func setupStatusBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            button.image = Self.makeQApertureMenuBarIcon()
            button.imagePosition = .imageOnly
            button.title = ""
            button.toolTip = "PromptyQ"
            button.setAccessibilityLabel("PromptyQ")
        }

        let menu = NSMenu()

        let projItem = NSMenuItem(title: projectMenuTitle(), action: nil, keyEquivalent: "")
        projItem.isEnabled = false
        menu.addItem(projItem)
        projectMenuItem = projItem

        let updItem = NSMenuItem(title: "Update Available…", action: #selector(menuOpenUpdate), keyEquivalent: "")
        updItem.target = self
        updItem.isHidden = true
        menu.addItem(updItem)
        updateMenuItem = updItem

        menu.addItem(.separator())

        let toggleItem = NSMenuItem(title: "Toggle Sidebar (⌘⇧P)", action: #selector(menuToggleSidebar), keyEquivalent: "")
        toggleItem.target = self
        menu.addItem(toggleItem)

        let railItem = NSMenuItem(title: "Collapse to Edge Rail", action: #selector(menuToggleEdgeRail), keyEquivalent: "")
        railItem.target = self
        menu.addItem(railItem)
        toggleRailMenuItem = railItem

        let resetPosItem = NSMenuItem(title: "Reset Position to Right Edge", action: #selector(menuResetPosition), keyEquivalent: "")
        resetPosItem.target = self
        menu.addItem(resetPosItem)

        let reloadItem = NSMenuItem(title: "Reload Sidebar", action: #selector(menuReload), keyEquivalent: "r")
        reloadItem.target = self
        menu.addItem(reloadItem)

        let addProjectItem = NSMenuItem(title: "Add Project Folder…", action: #selector(menuAddProjectFolder), keyEquivalent: "")
        addProjectItem.target = self
        addProjectItem.isEnabled = true
        menu.addItem(addProjectItem)
        addProjectMenuItem = addProjectItem

        menu.addItem(.separator())

        let serverItem = NSMenuItem(title: "Set Server URL…", action: #selector(menuSetServerURL), keyEquivalent: "")
        serverItem.target = self
        menu.addItem(serverItem)

        let loginInfoItem = NSMenuItem(title: "Launch at Login Info", action: #selector(menuLaunchAtLoginInfo), keyEquivalent: "")
        loginInfoItem.target = self
        menu.addItem(loginInfoItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "Quit PromptyQ", action: #selector(menuQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
        statusItem = item
    }

    private func projectMenuTitle() -> String {
        if let name = activeProject.projectName, !name.isEmpty {
            return "Project: \(name)"
        }
        if let pid = activeProject.projectId, !pid.isEmpty {
            return "Project: \(pid)"
        }
        return "Project: Auto-detect (~/.promptyq)"
    }

    private func updateMenuLabels() {
        projectMenuItem?.title = projectMenuTitle()
        toggleRailMenuItem?.title = (drawerState == .collapsed) ? "Expand Edge Rail" : "Collapse to Edge Rail"
        addProjectMenuItem?.isEnabled = true
    }

    // MARK: Floating Panel & WKWebView Setup

    private func setupFloatingPanel() {
        let initialFrame = frameForState(.expanded)
        let floatingPanel = FloatingMiniPanel(contentRect: initialFrame)

        let blurView = VisualEffectContainerView(frame: NSRect(origin: .zero, size: initialFrame.size))
        blurView.autoresizingMask = [.width, .height]
        blurView.appearance = NSAppearance(named: .darkAqua)
        blurView.material = .hudWindow
        blurView.blendingMode = .behindWindow
        blurView.state = .active
        blurView.layer?.backgroundColor = NSColor(
            srgbRed: 26.0 / 255.0,
            green: 25.0 / 255.0,
            blue: 24.0 / 255.0,
            alpha: 0.96
        ).cgColor

        let dragFrame = NSRect(
            x: 0,
            y: max(0, blurView.bounds.height - Self.dragBarHeight),
            width: blurView.bounds.width,
            height: Self.dragBarHeight
        )
        let dragHandle = DragHandleView(frame: dragFrame)
        dragHandle.autoresizingMask = [.width, .minYMargin]

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.applicationNameForUserAgent = "PromptyQMini/3.4.4"
        config.userContentController.add(self, name: "promptyq")
        config.preferences.javaScriptCanOpenWindowsAutomatically = false

        let webFrame = NSRect(
            x: 0,
            y: 0,
            width: blurView.bounds.width,
            height: max(0, blurView.bounds.height - Self.dragBarHeight)
        )
        let wv = WKWebView(frame: webFrame, configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.setValue(false, forKey: "drawsBackground")
        wv.underPageBackgroundColor = NSColor(
            srgbRed: 26.0 / 255.0,
            green: 25.0 / 255.0,
            blue: 24.0 / 255.0,
            alpha: 1.0
        )

        blurView.addSubview(wv)
        blurView.addSubview(dragHandle)
        floatingPanel.contentView = blurView

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handlePanelDidMove(_:)),
            name: NSWindow.didMoveNotification,
            object: floatingPanel
        )

        panel = floatingPanel
        dragHandleView = dragHandle
        webView = wv
    }

    private func activeScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        if let underMouse = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) }) {
            return underMouse
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

    private func screenContainingOrNearest(to point: NSPoint) -> NSScreen? {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return activeScreen() }
        if let exact = screens.first(where: { $0.frame.contains(point) }) {
            return exact
        }
        var bestScreen = screens[0]
        var bestDistSq: CGFloat = .greatestFiniteMagnitude
        for screen in screens {
            let r = screen.visibleFrame
            let cx = min(max(point.x, r.minX), r.maxX)
            let cy = min(max(point.y, r.minY), r.maxY)
            let dx = point.x - cx
            let dy = point.y - cy
            let distSq = (dx * dx) + (dy * dy)
            if distSq < bestDistSq {
                bestDistSq = distSq
                bestScreen = screen
            }
        }
        return bestScreen
    }

    private func savedTopRightAnchor() -> NSPoint? {
        let defaults = UserDefaults.standard
        guard let xNum = defaults.object(forKey: Self.panelOriginRightXKey) as? NSNumber,
              let yNum = defaults.object(forKey: Self.panelTopYKey) as? NSNumber,
              CFGetTypeID(xNum) != CFBooleanGetTypeID(),
              CFGetTypeID(yNum) != CFBooleanGetTypeID() else {
            return nil
        }
        let rx = CGFloat(xNum.doubleValue)
        let ty = CGFloat(yNum.doubleValue)
        guard rx.isFinite, ty.isFinite else { return nil }
        return NSPoint(x: rx, y: ty)
    }

    private func saveTopRightAnchor(maxX: CGFloat, maxY: CGFloat) {
        guard maxX.isFinite, maxY.isFinite else { return }
        let defaults = UserDefaults.standard
        defaults.set(Double(maxX), forKey: Self.panelOriginRightXKey)
        defaults.set(Double(maxY), forKey: Self.panelTopYKey)
    }

    private func clearSavedTopRightAnchor() {
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: Self.panelOriginRightXKey)
        defaults.removeObject(forKey: Self.panelTopYKey)
    }

    private func beginProgrammaticFrameUpdate() {
        programmaticFrameUpdateCount += 1
    }

    private func endProgrammaticFrameUpdate() {
        programmaticFrameUpdateCount = max(0, programmaticFrameUpdateCount - 1)
    }

    private func clampedHeight(forCollapsed collapsed: Bool, in visible: NSRect) -> CGFloat {
        let maxH = max(240, visible.height - (Self.verticalInset * 2))
        let minH: CGFloat = collapsed ? 120 : 200
        let preferred = collapsed ? preferredCollapsedHeight : preferredExpandedHeight
        return min(max(preferred, minH), maxH).rounded()
    }

    private func clampFrame(_ rect: NSRect, to visible: NSRect) -> NSRect {
        let margin = Self.edgeMargin
        let availW = max(Self.collapsedWidth, visible.width - (margin * 2))
        let availH = max(120, visible.height - margin)
        let w = min(max(rect.width, Self.collapsedWidth), availW)
        let h = min(max(rect.height, 120), availH)

        let minX = visible.minX + margin
        let maxX = max(minX, visible.maxX - w - margin)
        let minY = visible.minY + margin
        let maxY = max(minY, visible.maxY - h)

        let x = min(max(rect.origin.x, minX), maxX)
        let y = min(max(rect.origin.y, minY), maxY)
        return NSRect(x: x.rounded(), y: y.rounded(), width: w.rounded(), height: h.rounded())
    }

    private func visibleFrameForState(_ state: DrawerState) -> NSRect {
        let isCollapsed = (state == .collapsed)
        let w = isCollapsed ? Self.collapsedWidth : Self.expandedWidth

        if let savedAnchor = savedTopRightAnchor() {
            let visible = screenContainingOrNearest(to: savedAnchor)?.visibleFrame
                ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            let h = clampedHeight(forCollapsed: isCollapsed, in: visible)
            let rawRect = NSRect(x: savedAnchor.x - w, y: savedAnchor.y - h, width: w, height: h)
            return clampFrame(rawRect, to: visible)
        }

        let visible = activeScreen()?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let h = clampedHeight(forCollapsed: isCollapsed, in: visible)
        let x = visible.maxX - w - Self.edgeMargin
        let y = visible.maxY - h - Self.verticalInset
        return clampFrame(NSRect(x: x, y: y, width: w, height: h), to: visible)
    }

    private func frameForState(_ targetState: DrawerState, fromState: DrawerState? = nil) -> NSRect {
        switch targetState {
        case .expanded:
            return visibleFrameForState(.expanded)
        case .collapsed:
            return visibleFrameForState(.collapsed)
        case .hidden:
            let previous = fromState ?? drawerState
            let refState: DrawerState = (previous == .collapsed) ? .collapsed : .expanded
            let shownFrame = visibleFrameForState(refState)
            if savedTopRightAnchor() != nil {
                return NSRect(
                    x: shownFrame.origin.x + 24,
                    y: shownFrame.origin.y,
                    width: shownFrame.width,
                    height: shownFrame.height
                )
            }
            let visible = activeScreen()?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
            return NSRect(
                x: visible.maxX + 12,
                y: shownFrame.origin.y,
                width: shownFrame.width,
                height: shownFrame.height
            )
        }
    }

    private func setDrawerState(_ next: DrawerState, animated: Bool, notifyWeb: Bool = true) {
        guard let panel = panel else { return }
        let previousState = drawerState
        let targetFrame = frameForState(next, fromState: previousState)
        drawerState = next
        dragHandleView?.isCollapsedRail = (next == .collapsed)
        updateMenuLabels()

        if next == .hidden {
            if animated {
                beginProgrammaticFrameUpdate()
                NSAnimationContext.runAnimationGroup({ ctx in
                    ctx.duration = 0.16
                    ctx.timingFunction = CAMediaTimingFunction(name: .easeIn)
                    panel.animator().setFrame(targetFrame, display: true)
                    panel.animator().alphaValue = 0.0
                }, completionHandler: { [weak self] in
                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        if self.drawerState == .hidden {
                            panel.orderOut(nil)
                            panel.alphaValue = 1.0
                        }
                        self.endProgrammaticFrameUpdate()
                    }
                })
            } else {
                panel.orderOut(nil)
            }
            return
        }

        if previousState == .hidden {
            let startX = (savedTopRightAnchor() != nil) ? (targetFrame.origin.x + 24) : (targetFrame.maxX + 24)
            let startFrame = NSRect(
                x: startX,
                y: targetFrame.minY,
                width: targetFrame.width,
                height: targetFrame.height
            )
            beginProgrammaticFrameUpdate()
            panel.setFrame(startFrame, display: false)
            endProgrammaticFrameUpdate()
            panel.alphaValue = 0.0
            panel.orderFrontRegardless()
        } else {
            panel.orderFrontRegardless()
        }

        if animated {
            beginProgrammaticFrameUpdate()
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.18
                ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().setFrame(targetFrame, display: true)
                panel.animator().alphaValue = 1.0
            }, completionHandler: { [weak self] in
                DispatchQueue.main.async {
                    self?.endProgrammaticFrameUpdate()
                }
            })
        } else {
            beginProgrammaticFrameUpdate()
            panel.setFrame(targetFrame, display: true)
            endProgrammaticFrameUpdate()
            panel.alphaValue = 1.0
        }

        if notifyWeb && isMiniLoaded {
            let collapsedBool = (next == .collapsed) ? "true" : "false"
            webView?.evaluateJavaScript(
                "window.PQMini && window.PQMini.setCollapsed(\(collapsedBool));",
                completionHandler: nil
            )
        }
    }

    private static func parsePositiveFiniteCGFloat(_ raw: Any?) -> CGFloat? {
        guard let raw = raw else { return nil }
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return nil
            }
            let val = num.doubleValue
            guard val.isFinite, val > 0 else { return nil }
            return CGFloat(val)
        }
        if let d = raw as? Double, d.isFinite, d > 0 {
            return CGFloat(d)
        }
        if let i = raw as? Int, i > 0 {
            return CGFloat(i)
        }
        return nil
    }

    private func handleResizeHeight(body: [String: Any]) {
        guard let rawContentHeight = Self.parsePositiveFiniteCGFloat(body["height"]) else {
            return
        }
        let isCollapsedTarget: Bool
        if let flag = body["collapsed"] as? Bool {
            isCollapsedTarget = flag
        } else {
            isCollapsedTarget = (drawerState == .collapsed)
        }

        let targetScreen: NSScreen?
        if let currentPanel = panel {
            targetScreen = currentPanel.screen
                ?? screenContainingOrNearest(to: NSPoint(x: currentPanel.frame.maxX, y: currentPanel.frame.maxY))
                ?? activeScreen()
        } else {
            targetScreen = activeScreen()
        }
        let visible = targetScreen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let maxH = max(240, visible.height - (Self.verticalInset * 2))
        let minH: CGFloat = isCollapsedTarget ? 120 : 200
        let totalH = rawContentHeight.rounded(.up) + Self.dragBarHeight
        let clampedH = min(max(totalH, minH), maxH).rounded()

        let previousPreferred = isCollapsedTarget ? preferredCollapsedHeight : preferredExpandedHeight
        if isCollapsedTarget {
            preferredCollapsedHeight = clampedH
        } else {
            preferredExpandedHeight = clampedH
        }

        guard let panel = panel,
              drawerState != .hidden,
              isCollapsedTarget == (drawerState == .collapsed) else {
            return
        }

        let targetFrame: NSRect
        if isProgrammaticFrameUpdate {
            guard abs(clampedH - previousPreferred) >= 2.0 else {
                return
            }
            let targetWidth: CGFloat = isCollapsedTarget ? Self.collapsedWidth : Self.expandedWidth
            if let savedAnchor = savedTopRightAnchor() {
                let anchorVisible = screenContainingOrNearest(to: savedAnchor)?.visibleFrame ?? visible
                let anchorH = clampedHeight(forCollapsed: isCollapsedTarget, in: anchorVisible)
                let rawRect = NSRect(
                    x: savedAnchor.x - targetWidth,
                    y: savedAnchor.y - anchorH,
                    width: targetWidth,
                    height: anchorH
                )
                targetFrame = clampFrame(rawRect, to: anchorVisible)
            } else {
                let x = visible.maxX - targetWidth - Self.edgeMargin
                let y = visible.maxY - clampedH - Self.verticalInset
                targetFrame = clampFrame(
                    NSRect(x: x, y: y, width: targetWidth, height: clampedH),
                    to: visible
                )
            }
        } else {
            let currentFrame = panel.frame
            let targetWidth: CGFloat = isCollapsedTarget
                ? Self.collapsedWidth
                : min(max(currentFrame.width, Self.expandedWidth), 440).rounded()
            guard abs(clampedH - currentFrame.height) >= 2.0 || abs(targetWidth - currentFrame.width) >= 1.0 else {
                return
            }

            // Keep top edge (maxY) pinned; if growing downward would cross bottom margin, clamp minY >= visible.minY + 8.
            let topY = min(currentFrame.maxY, visible.maxY)
            let rawY = topY - clampedH
            let minY = visible.minY + Self.edgeMargin
            let maxYOrigin = max(minY, visible.maxY - clampedH)
            let nextY = min(max(rawY, minY), maxYOrigin).rounded()

            let rawX = currentFrame.maxX - targetWidth
            let minX = visible.minX + Self.edgeMargin
            let maxX = max(minX, visible.maxX - targetWidth - Self.edgeMargin)
            let nextX = min(max(rawX, minX), maxX).rounded()

            targetFrame = NSRect(
                x: nextX,
                y: nextY,
                width: targetWidth,
                height: clampedH
            )
        }

        beginProgrammaticFrameUpdate()
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.12
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().setFrame(targetFrame, display: true)
        }, completionHandler: { [weak self] in
            DispatchQueue.main.async {
                self?.endProgrammaticFrameUpdate()
            }
        })
    }

    private static func isValidHandoffCode(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.count <= 256 else { return false }
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            let isAlphaNum = (v >= 48 && v <= 57) || (v >= 65 && v <= 90) || (v >= 97 && v <= 122)
            if !isAlphaNum && v != 45 && v != 95 { // '-' or '_'
                return false
            }
        }
        return true
    }

    private func clearWebViewCaches(completion: @escaping () -> Void) {
        let cacheTypes: Set<String> = [
            WKWebsiteDataTypeDiskCache,
            WKWebsiteDataTypeMemoryCache
        ]
        WKWebsiteDataStore.default().removeData(
            ofTypes: cacheTypes,
            modifiedSince: Date.distantPast
        ) {
            DispatchQueue.main.async {
                completion()
            }
        }
    }

    private func loadMiniURL(clearCache: Bool = false) {
        guard let baseURL = buildMiniURL() else { return }
        let requestedServer = serverURL
        miniLoadGeneration &+= 1
        let generation = miniLoadGeneration
        isMiniLoaded = false

        let performLoad: () -> Void = { [weak self] in
            guard let self = self,
                  self.miniLoadGeneration == generation,
                  self.serverURL == requestedServer else {
                return
            }

            // For non-loopback servers with a saved api_token, exchange via POST /auth/web-handoff
            // (Authorization: Bearer header only; token never enters URLs or logs) so WKWebView
            // receives an HttpOnly pq_session cookie matching the CLI user_id with zero login prompt.
            if !ServerURLValidator.isLoopbackURL(requestedServer),
               let token = self.watcher.readAPITokenForHandoffSync(),
               let normalized = ServerURLValidator.normalizedBaseURL(requestedServer),
               let handoffURL = URL(string: "\(normalized)/auth/web-handoff") {
                var req = URLRequest(url: handoffURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 6.0)
                req.httpMethod = "POST"
                req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                req.setValue("application/json", forHTTPHeaderField: "Accept")
                req.setValue("PromptyQMini/\(Self.clientVersion)", forHTTPHeaderField: "User-Agent")

                URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
                    var finalURL = baseURL
                    if error == nil,
                       let http = response as? HTTPURLResponse,
                       (200...299).contains(http.statusCode),
                       let data = data,
                       let raw = try? JSONSerialization.jsonObject(with: data, options: []),
                       let dict = raw as? [String: Any],
                       let codeRaw = dict["code"] as? String {
                        let code = codeRaw.trimmingCharacters(in: .whitespacesAndNewlines)
                        if Self.isValidHandoffCode(code),
                           var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) {
                            comps.fragment = "handoff=\(code)"
                            if let handoffTarget = comps.url {
                                finalURL = handoffTarget
                            }
                        }
                    }
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self,
                              self.miniLoadGeneration == generation,
                              self.serverURL == requestedServer else {
                            return
                        }
                        self.webView?.load(
                            URLRequest(url: finalURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
                        )
                    }
                }.resume()
                return
            }

            self.webView?.load(
                URLRequest(url: baseURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            )
        }

        if clearCache {
            clearWebViewCaches(completion: performLoad)
        } else {
            performLoad()
        }
    }

    // MARK: 1-Click .dmg First-Launch Bootstrap (Zero Terminal Required)

    private static func findBundledBootstrapScript() -> (scriptURL: URL, clientRoot: URL)? {
        guard let resURL = Bundle.main.resourceURL else { return nil }
        let clientRoot = resURL.appendingPathComponent("client", isDirectory: true)
        let candidates = [
            clientRoot.appendingPathComponent("bootstrap_app.py", isDirectory: false),
            clientRoot.appendingPathComponent("promptyq_client/bootstrap_app.py", isDirectory: false)
        ]
        let fm = FileManager.default
        for cand in candidates {
            if fm.isReadableFile(atPath: cand.path) {
                return (scriptURL: cand, clientRoot: clientRoot)
            }
        }
        return nil
    }

    private static func findPython3Path() -> String? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidates = [
            "\(home)/.promptyq/venv/bin/python",
            "/opt/homebrew/bin/python3",
            "/usr/local/bin/python3",
            "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
            "/usr/bin/python3"
        ]
        let fm = FileManager.default
        for path in candidates {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: path, isDirectory: &isDir),
               !isDir.boolValue,
               fm.isExecutableFile(atPath: path) {
                return path
            }
        }
        return nil
    }

    private func runFirstLaunchBootstrapIfNeeded(completion: @escaping () -> Void) {
        guard !isBootstrappingClient else {
            completion()
            return
        }
        guard !ServerURLValidator.isLoopbackURL(serverURL), !watcher.hasAPITokenSync() else {
            completion()
            return
        }
        let targetServer = serverURL
        isBootstrappingClient = true

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            defer {
                DispatchQueue.main.async { [weak self] in
                    self?.isBootstrappingClient = false
                    completion()
                }
            }

            let process = Process()
            if let bundled = Self.findBundledBootstrapScript(),
               let pythonPath = Self.findPython3Path() {
                process.executableURL = URL(fileURLWithPath: pythonPath)
                process.arguments = [bundled.scriptURL.path, "--server", targetServer, "--method", "dmg"]
                var env = ProcessInfo.processInfo.environment
                if let existingPyPath = env["PYTHONPATH"], !existingPyPath.isEmpty {
                    env["PYTHONPATH"] = "\(bundled.clientRoot.path):\(existingPyPath)"
                } else {
                    env["PYTHONPATH"] = bundled.clientRoot.path
                }
                process.environment = env
            } else if let pqPath = Self.findExecutablePQPath() {
                process.executableURL = URL(fileURLWithPath: pqPath)
                process.arguments = ["init", "--server", targetServer]
            } else {
                return
            }

            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice

            let exitSemaphore = DispatchSemaphore(value: 0)
            process.terminationHandler = { _ in
                exitSemaphore.signal()
            }

            do {
                try process.run()
            } catch {
                process.terminationHandler = nil
                return
            }

            let waitResult = exitSemaphore.wait(timeout: .now() + 12.0)
            if waitResult != .success && process.isRunning {
                process.terminate()
            }
        }
    }

    // MARK: Automatic Remote Transcript Sync

    private func startRemoteTailSyncTimer() {
        remoteTailSyncTimer?.invalidate()
        let timer = Timer.scheduledTimer(
            withTimeInterval: Self.remoteTailSyncIntervalSeconds,
            repeats: true
        ) { [weak self] _ in
            self?.syncLocalTranscriptsIfRemote(notifyWebViewOnDone: true)
        }
        timer.tolerance = 3.0
        remoteTailSyncTimer = timer
    }

    private func syncLocalTranscriptsIfRemote(maxAgeDays: Int? = nil, notifyWebViewOnDone: Bool = true) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.syncLocalTranscriptsIfRemote(maxAgeDays: maxAgeDays, notifyWebViewOnDone: notifyWebViewOnDone)
            }
            return
        }
        let targetServerURL = serverURL
        guard !ServerURLValidator.isLoopbackURL(targetServerURL),
              let pqBin = Self.findExecutablePQPath() else {
            return
        }
        if isRemoteTailSyncRunning {
            pendingRemoteTailSyncAgain = true
            pendingRemoteTailSyncNotify = pendingRemoteTailSyncNotify || notifyWebViewOnDone
            if let days = maxAgeDays {
                pendingRemoteTailSyncMaxAgeDays = max(pendingRemoteTailSyncMaxAgeDays ?? 0, days)
            }
            return
        }
        isRemoteTailSyncRunning = true
        let timeoutSeconds = Self.remoteTailSyncTimeoutSeconds
        var tailArgs = ["tail", "--once", "--flush"]
        if let days = maxAgeDays, days > 0 {
            tailArgs.append(contentsOf: ["--max-age-days", String(days)])
        }

        DispatchQueue.global(qos: .utility).async { [weak self] in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: pqBin)
            process.arguments = tailArgs
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice

            let exitSemaphore = DispatchSemaphore(value: 0)
            process.terminationHandler = { _ in
                exitSemaphore.signal()
            }

            do {
                try process.run()
                let waitResult = exitSemaphore.wait(timeout: .now() + timeoutSeconds)
                if waitResult != .success && process.isRunning {
                    process.terminate()
                }
            } catch {
                process.terminationHandler = nil
            }

            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                self.isRemoteTailSyncRunning = false
                if self.pendingRemoteTailSyncAgain {
                    let nextDays = self.pendingRemoteTailSyncMaxAgeDays
                    let nextNotify = self.pendingRemoteTailSyncNotify
                    self.pendingRemoteTailSyncAgain = false
                    self.pendingRemoteTailSyncMaxAgeDays = nil
                    self.pendingRemoteTailSyncNotify = false
                    self.syncLocalTranscriptsIfRemote(maxAgeDays: nextDays, notifyWebViewOnDone: nextNotify)
                    return
                }
                guard notifyWebViewOnDone,
                      self.isMiniLoaded,
                      self.serverURL == targetServerURL,
                      !ServerURLValidator.isLoopbackURL(self.serverURL),
                      let wv = self.webView,
                      let currentURL = wv.url,
                      let base = URL(string: self.serverURL),
                      ServerURLValidator.originKey(currentURL) == ServerURLValidator.originKey(base),
                      Self.isMiniPath(currentURL.path) else {
                    return
                }
                wv.evaluateJavaScript(
                    "if(window.PQMini){if(typeof window.PQMini.onLocalTailSynced==='function'){window.PQMini.onLocalTailSynced();}else if(typeof window.PQMini.refresh==='function'){window.PQMini.refresh();}}",
                    completionHandler: nil
                )
            }
        }
    }

    private func syncProjectIntoWebView() {
        guard let wv = webView else { return }
        guard let pid = activeProject.projectId, !pid.isEmpty else { return }
        if isMiniLoaded,
           let currentURL = wv.url,
           let base = URL(string: serverURL),
           ServerURLValidator.originKey(currentURL) == ServerURLValidator.originKey(base),
           Self.isMiniPath(currentURL.path),
           let jsonData = try? JSONSerialization.data(withJSONObject: [pid], options: []),
           let jsonArray = String(data: jsonData, encoding: .utf8) {
            let js = "if(window.PQMini&&typeof window.PQMini.setProject==='function'){window.PQMini.setProject((\(jsonArray))[0]);}"
            wv.evaluateJavaScript(js) { [weak self] _, err in
                if err != nil {
                    self?.loadMiniURL()
                }
            }
            return
        }
        loadMiniURL()
    }

    // MARK: Global Hotkey & Watcher

    private func setupGlobalHotKey() {
        hotKey = GlobalHotKey(
            keyCode: Self.pKeyCode,
            modifiers: UInt32(cmdKey | shiftKey)
        ) { [weak self] in
            self?.toggleSidebarAction()
        }
    }

    private func setupWatcher() {
        watcher.onActiveProjectChanged = { [weak self] info in
            guard let self = self else { return }
            self.activeProject = info
            self.updateMenuLabels()
            self.syncProjectIntoWebView()
        }
        watcher.onConfigServerURLChanged = { [weak self] newURL in
            guard let self = self else { return }
            if self.cliLaunchOverride == nil,
               UserDefaults.standard.string(forKey: Self.serverURLDefaultsKey) == nil,
               newURL != self.serverURL {
                self.serverURL = newURL
                self.pendingRemoteEnabledProject = nil
                if !ServerURLValidator.isLoopbackURL(newURL) {
                    self.pendingPickedFolderPath = nil
                }
                self.updateMenuLabels()
                self.loadMiniURL()
                self.checkForClientUpdate()
            }
        }
        watcher.start()
    }

    private func toggleSidebarAction() {
        switch drawerState {
        case .hidden, .collapsed:
            setDrawerState(.expanded, animated: true)
        case .expanded:
            setDrawerState(.hidden, animated: true)
        }
    }

    // MARK: Menu Actions

    @objc private func menuToggleSidebar() {
        toggleSidebarAction()
    }

    @objc private func menuToggleEdgeRail() {
        switch drawerState {
        case .expanded:
            setDrawerState(.collapsed, animated: true)
        case .collapsed, .hidden:
            setDrawerState(.expanded, animated: true)
        }
    }

    @objc private func menuResetPosition() {
        clearSavedTopRightAnchor()
        let wasHidden = (drawerState == .hidden)
        let targetState: DrawerState = wasHidden ? .expanded : drawerState
        setDrawerState(targetState, animated: true, notifyWeb: wasHidden)
    }

    @objc private func menuReload() {
        loadMiniURL(clearCache: true)
        syncLocalTranscriptsIfRemote(notifyWebViewOnDone: true)
    }

    @objc private func menuOpenUpdate() {
        if let url = availableUpdateURL {
            NSWorkspace.shared.open(url)
            return
        }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString("pq update", forType: .string)
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Update PromptyQ"
        let verLabel = availableUpdateVersion.map { "v\($0)" } ?? "the latest release"
        alert.informativeText = "Copied 'pq update' to your clipboard. Run it in Terminal to upgrade to \(verLabel)."
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func checkForClientUpdate() {
        let requestedServerURL = serverURL
        guard let normalized = ServerURLValidator.normalizedBaseURL(requestedServerURL),
              let url = URL(string: "\(normalized)/api/v3/client/version") else {
            return
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5.0)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("promptyq-mini/\(Self.clientVersion)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard error == nil,
                  let http = response as? HTTPURLResponse,
                  http.statusCode == 200,
                  let data = data,
                  let raw = try? JSONSerialization.jsonObject(with: data, options: []),
                  let dict = raw as? [String: Any],
                  let latestRaw = dict["latest_version"] as? String else {
                return
            }
            let latestVersion = latestRaw.trimmingCharacters(in: .whitespacesAndNewlines)
            let isNewer = ClientVersion.isNewer(latestVersion, than: Self.clientVersion)
            let safeReleaseURL = ClientVersion.validatedHTTPSURL(dict["release_url"] as? String)

            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.serverURL == requestedServerURL else { return }
                if isNewer {
                    self.availableUpdateVersion = latestVersion
                    self.availableUpdateURL = safeReleaseURL
                    self.updateMenuItem?.title = "Update Available (v\(latestVersion))…"
                    self.updateMenuItem?.isHidden = false
                } else {
                    self.availableUpdateVersion = nil
                    self.availableUpdateURL = nil
                    self.updateMenuItem?.isHidden = true
                }
            }
        }.resume()
    }

    @objc private func menuAddProjectFolder() {
        openProjectFolderPicker()
    }

    private func openProjectFolderPicker() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.openProjectFolderPicker()
            }
            return
        }
        guard ServerURLValidator.normalizedBaseURL(serverURL) != nil else { return }
        guard !isFolderPickerOpen else { return }
        isFolderPickerOpen = true

        panel?.level = .normal
        defer {
            panel?.level = .floating
            if drawerState != .hidden {
                panel?.orderFrontRegardless()
            }
            isFolderPickerOpen = false
        }

        NSApp.activate(ignoringOtherApps: true)
        let openPanel = NSOpenPanel()
        openPanel.title = "Add Project to PromptyQ"
        openPanel.message = "Choose a project folder to track across Claude Code, Codex CLI, and Gemini CLI."
        openPanel.prompt = "Track Project"
        openPanel.canChooseDirectories = true
        openPanel.canChooseFiles = false
        openPanel.allowsMultipleSelection = false
        openPanel.canCreateDirectories = false
        openPanel.showsHiddenFiles = false
        openPanel.directoryURL = FileManager.default.homeDirectoryForCurrentUser

        let response = openPanel.runModal()
        guard response == .OK,
              let folderPath = openPanel.url?.path,
              !folderPath.isEmpty else {
            return
        }

        if drawerState == .hidden || drawerState == .collapsed {
            setDrawerState(.expanded, animated: true)
        }

        if ServerURLValidator.isLoopbackURL(serverURL) {
            if !deliverPickedFolderToWebView(folderPath) {
                pendingPickedFolderPath = folderPath
                loadMiniURL()
            }
        } else {
            enableRemoteProjectFolderLocally(folderPath)
        }
    }

    private func enableRemoteProjectFolderLocally(_ folderPath: String, notifyWebView: Bool = true) {
        let targetServerURL = serverURL
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var resolved: (projectId: String, name: String)?
            let pqPath = Self.findExecutablePQPath()

            if let pqBin = pqPath {
                if let parsed = Self.runLocalPQEnable(pqPath: pqBin, folderPath: folderPath) {
                    resolved = parsed
                }
            }

            let finalProject = resolved ?? ClientVersion.fallbackProjectIdentity(for: folderPath)
            DispatchQueue.main.async { [weak self] in
                guard let self = self,
                      self.serverURL == targetServerURL,
                      !ServerURLValidator.isLoopbackURL(self.serverURL) else {
                    return
                }
                if notifyWebView {
                    if !self.deliverRemoteFolderEnabledToWebView(projectId: finalProject.projectId, name: finalProject.name) {
                        self.pendingRemoteEnabledProject = finalProject
                        self.loadMiniURL()
                    }
                }
                self.syncLocalTranscriptsIfRemote(maxAgeDays: 14, notifyWebViewOnDone: true)
            }
        }
    }

    private static func runLocalPQEnable(pqPath: String, folderPath: String) -> (projectId: String, name: String)? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: pqPath)
        process.arguments = ["enable", folderPath, "--async-backfill", "--json"]
        process.standardInput = FileHandle.nullDevice
        let outPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = FileHandle.nullDevice

        let exitSemaphore = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in
            exitSemaphore.signal()
        }

        do {
            try process.run()
        } catch {
            process.terminationHandler = nil
            return nil
        }

        var outData = Data()
        let readGroup = DispatchGroup()
        readGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            readGroup.leave()
        }

        let waitResult = exitSemaphore.wait(timeout: .now() + 20.0)
        if waitResult != .success {
            if process.isRunning {
                process.terminate()
            }
            return nil
        }
        _ = readGroup.wait(timeout: .now() + 2.0)
        guard process.terminationStatus == 0,
              let raw = try? JSONSerialization.jsonObject(with: outData, options: []),
              let dict = raw as? [String: Any] else {
            return nil
        }

        let projDict = dict["project"] as? [String: Any]
        let rawId = (dict["project_id"] as? String) ?? (projDict?["id"] as? String) ?? ""
        let rawName = (dict["name"] as? String) ?? (projDict?["name"] as? String) ?? ""
        let pid = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pid.isEmpty else { return nil }
        let displayName = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        return (projectId: pid, name: displayName.isEmpty ? pid : displayName)
    }

    @discardableResult
    private func deliverRemoteFolderEnabledToWebView(projectId: String, name: String) -> Bool {
        guard !ServerURLValidator.isLoopbackURL(serverURL),
              isMiniLoaded,
              let wv = webView,
              let currentURL = wv.url,
              let base = URL(string: serverURL),
              ServerURLValidator.originKey(currentURL) == ServerURLValidator.originKey(base),
              Self.isMiniPath(currentURL.path),
              let jsonData = try? JSONSerialization.data(withJSONObject: [projectId, name], options: []),
              let jsonArray = String(data: jsonData, encoding: .utf8) else {
            return false
        }
        let js = "if(window.PQMini&&typeof window.PQMini.onRemoteFolderEnabled==='function'){var _pq=\(jsonArray);window.PQMini.onRemoteFolderEnabled(_pq[0],_pq[1]);}"
        wv.evaluateJavaScript(js, completionHandler: nil)
        return true
    }

    @discardableResult
    private func deliverPickedFolderToWebView(_ folderPath: String) -> Bool {
        guard ServerURLValidator.isLoopbackURL(serverURL),
              isMiniLoaded,
              let wv = webView,
              let currentURL = wv.url,
              let base = URL(string: serverURL),
              ServerURLValidator.originKey(currentURL) == ServerURLValidator.originKey(base),
              Self.isMiniPath(currentURL.path),
              let jsonData = try? JSONSerialization.data(withJSONObject: [folderPath], options: []),
              let jsonArray = String(data: jsonData, encoding: .utf8) else {
            return false
        }
        let js = "if(window.PQMini&&typeof window.PQMini.onFolderPicked==='function'){window.PQMini.onFolderPicked((\(jsonArray))[0]);}"
        wv.evaluateJavaScript(js, completionHandler: nil)
        return true
    }

    private static func runPQJSONCommand(pqPath: String, arguments: [String], timeoutSec: Double) -> [String: Any]? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: pqPath)
        process.arguments = arguments
        process.standardInput = FileHandle.nullDevice
        let outPipe = Pipe()
        process.standardOutput = outPipe
        process.standardError = FileHandle.nullDevice

        let exitSemaphore = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in
            exitSemaphore.signal()
        }
        do {
            try process.run()
        } catch {
            process.terminationHandler = nil
            return nil
        }

        var outData = Data()
        let readGroup = DispatchGroup()
        readGroup.enter()
        DispatchQueue.global(qos: .utility).async {
            outData = outPipe.fileHandleForReading.readDataToEndOfFile()
            readGroup.leave()
        }

        let waitResult = exitSemaphore.wait(timeout: .now() + timeoutSec)
        if waitResult != .success {
            if process.isRunning {
                process.terminate()
            }
            return nil
        }
        _ = readGroup.wait(timeout: .now() + 2.0)
        guard let raw = try? JSONSerialization.jsonObject(with: outData, options: []),
              let dict = raw as? [String: Any] else {
            return nil
        }
        return dict
    }

    private func deliverJSONCallbackToWebView(methodName: String, payload: [String: Any]) {
        guard isMiniLoaded,
              let wv = webView,
              let currentURL = wv.url,
              let base = URL(string: serverURL),
              ServerURLValidator.originKey(currentURL) == ServerURLValidator.originKey(base),
              Self.isMiniPath(currentURL.path),
              let jsonData = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let jsonString = String(data: jsonData, encoding: .utf8) else {
            return
        }
        let js = "if(window.PQMini&&typeof window.PQMini.\(methodName)==='function'){window.PQMini.\(methodName)(\(jsonString));}"
        wv.evaluateJavaScript(js, completionHandler: nil)
    }

    private func fetchAndDeliverLocalSessionsCatalog() {
        let pqPath = Self.findExecutablePQPath()
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var result: [String: Any] = ["agents": [], "sessions": []]
            if let pqBin = pqPath,
               let parsed = Self.runPQJSONCommand(
                   pqPath: pqBin,
                   arguments: ["sessions", "--include-agents", "--days", "90", "--limit", "80", "--json"],
                   timeoutSec: 15.0
               ) {
                result = parsed
            }
            DispatchQueue.main.async { [weak self] in
                self?.deliverJSONCallbackToWebView(methodName: "onLocalSessionsCatalog", payload: result)
            }
        }
    }

    private func evaluateSelectedSessionLocally(agent: String, sessionId: String, sourcePath: String, silent: Bool) {
        let pqPath = Self.findExecutablePQPath()
        let targetServer = serverURL
        let cleanSid = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanAgent = agent.trimmingCharacters(in: .whitespacesAndNewlines)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            var args = ["evaluate-session", "--session-id=\(cleanSid)", "--server=\(targetServer)", "--json"]
            if !cleanAgent.isEmpty {
                args.append("--agent=\(cleanAgent)")
            }
            var result: [String: Any]
            if let pqBin = pqPath,
               var parsed = Self.runPQJSONCommand(pqPath: pqBin, arguments: args, timeoutSec: 45.0) {
                parsed["silent"] = silent
                result = parsed
            } else {
                result = ["ok": false, "error": "Could not run local pq evaluate-session.", "silent": silent]
            }
            DispatchQueue.main.async { [weak self] in
                self?.deliverJSONCallbackToWebView(methodName: "onSessionEvaluated", payload: result)
                self?.fetchAndDeliverLocalSessionsCatalog()
            }
        }
    }

    @objc private func menuSetServerURL() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Set PromptyQ Server URL"
        alert.informativeText = "Enter http://127.0.0.1:8765 for local zero-login mode, or an https:// URL for a remote server."
        alert.alertStyle = .informational
        alert.addButton(withTitle: "Save")
        alert.addButton(withTitle: "Reset Default")
        alert.addButton(withTitle: "Cancel")

        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        input.stringValue = serverURL
        input.placeholderString = ServerURLValidator.defaultServerURL
        alert.accessoryView = input

        let response = alert.runModal()
        if response == .alertFirstButtonReturn {
            guard let normalized = ServerURLValidator.normalizedBaseURL(input.stringValue) else {
                let errAlert = NSAlert()
                errAlert.messageText = "Invalid Server URL"
                errAlert.informativeText = "Only https:// URLs or loopback http://127.0.0.1 / http://localhost URLs are permitted."
                errAlert.alertStyle = .warning
                errAlert.runModal()
                return
            }
            cliLaunchOverride = nil
            serverURL = normalized
            pendingRemoteEnabledProject = nil
            if !ServerURLValidator.isLoopbackURL(normalized) {
                pendingPickedFolderPath = nil
            }
            UserDefaults.standard.set(normalized, forKey: Self.serverURLDefaultsKey)
            updateMenuLabels()
            loadMiniURL(clearCache: true)
            checkForClientUpdate()
        } else if response == .alertSecondButtonReturn {
            cliLaunchOverride = nil
            UserDefaults.standard.removeObject(forKey: Self.serverURLDefaultsKey)
            resolveInitialServerURL()
            pendingRemoteEnabledProject = nil
            if !ServerURLValidator.isLoopbackURL(serverURL) {
                pendingPickedFolderPath = nil
            }
            updateMenuLabels()
            loadMiniURL(clearCache: true)
            checkForClientUpdate()
        }
    }

    @objc private func menuLaunchAtLoginInfo() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Launch PromptyQ at Login"
        alert.informativeText = "1. Drag PromptyQ.app into your /Applications folder.\n2. Open System Settings → General → Login Items.\n3. Click '+' under 'Open at Login' and select PromptyQ.app."
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    @objc private func menuQuit() {
        NSApp.terminate(nil)
    }

    @objc private func handleScreenParametersChanged() {
        if drawerState != .hidden {
            setDrawerState(drawerState, animated: false, notifyWeb: false)
        }
    }

    @objc private func handlePanelDidMove(_ notification: Notification) {
        guard !isProgrammaticFrameUpdate,
              drawerState != .hidden,
              let panel = panel else {
            return
        }
        saveTopRightAnchor(maxX: panel.frame.maxX, maxY: panel.frame.maxY)
    }

    // MARK: WKScriptMessageHandler (JS -> Swift Bridge)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "promptyq",
              message.frameInfo.isMainFrame,
              let base = URL(string: serverURL),
              let expectedOrigin = ServerURLValidator.originKey(base),
              ServerURLValidator.originKey(message.frameInfo.securityOrigin) == expectedOrigin,
              let frameURL = message.frameInfo.request.url,
              ServerURLValidator.originKey(frameURL) == expectedOrigin,
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else {
            return
        }
        switch type {
        case "setCollapsed":
            let collapsed = (body["collapsed"] as? Bool) ?? false
            setDrawerState(collapsed ? .collapsed : .expanded, animated: true, notifyWeb: false)
        case "startDrag":
            guard let panel = panel, (NSEvent.pressedMouseButtons & 1) != 0 else {
                break
            }
            let dragEvent: NSEvent?
            if let down = panel.lastLeftMouseDownEvent,
               down.type == .leftMouseDown,
               down.window === panel,
               abs(ProcessInfo.processInfo.systemUptime - down.timestamp) < 1.0 {
                dragEvent = down
            } else if let ev = NSApp.currentEvent,
                      ev.type == .leftMouseDown,
                      ev.window === panel {
                dragEvent = ev
            } else {
                dragEvent = nil
            }
            if let event = dragEvent {
                panel.performDrag(with: event)
            }
        case "resizeHeight":
            handleResizeHeight(body: body)
        case "openExternal":
            if let raw = body["url"] as? String,
               let url = URL(string: raw),
               ServerURLValidator.isSafeExternalBrowserURL(url) {
                NSWorkspace.shared.open(url)
            }
        case "pickProjectFolder":
            if Self.isMiniPath(frameURL.path) {
                DispatchQueue.main.async { [weak self] in
                    self?.openProjectFolderPicker()
                }
            }
        case "listAgentsAndSessions":
            if Self.isMiniPath(frameURL.path) {
                fetchAndDeliverLocalSessionsCatalog()
            }
        case "selectSession":
            if Self.isMiniPath(frameURL.path) {
                let agent = (body["agent"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let sessionId = (body["sessionId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let sourcePath = (body["sourcePath"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                let silent = (body["silent"] as? Bool) ?? false
                if !sessionId.isEmpty {
                    evaluateSelectedSessionLocally(agent: agent, sessionId: sessionId, sourcePath: sourcePath, silent: silent)
                }
            }
        case "syncLocalTail":
            if Self.isMiniPath(frameURL.path) {
                syncLocalTranscriptsIfRemote(maxAgeDays: 14, notifyWebViewOnDone: true)
            }
        case "syncRemoteTracking":
            if Self.isMiniPath(frameURL.path) {
                let rawPath = (body["path"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !rawPath.isEmpty && FileManager.default.fileExists(atPath: rawPath) {
                    enableRemoteProjectFolderLocally(rawPath, notifyWebView: false)
                } else {
                    syncLocalTranscriptsIfRemote(maxAgeDays: 14, notifyWebViewOnDone: true)
                }
            }
        case "reload":
            loadMiniURL(clearCache: true)
            syncLocalTranscriptsIfRemote(notifyWebViewOnDone: true)
        default:
            break
        }
    }

    // MARK: WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let url = webView.url,
              let base = URL(string: serverURL),
              ServerURLValidator.originKey(url) == ServerURLValidator.originKey(base) else {
            return
        }
        isMiniLoaded = Self.isMiniPath(url.path)
        if isMiniLoaded && (drawerState == .collapsed || drawerState == .expanded) {
            let collapsedBool = (drawerState == .collapsed) ? "true" : "false"
            webView.evaluateJavaScript(
                "window.PQMini && window.PQMini.setCollapsed(\(collapsedBool));",
                completionHandler: nil
            )
        }
        if isMiniLoaded, let pending = pendingPickedFolderPath {
            pendingPickedFolderPath = nil
            _ = deliverPickedFolderToWebView(pending)
        }
        if isMiniLoaded, let pendingRemote = pendingRemoteEnabledProject {
            pendingRemoteEnabledProject = nil
            _ = deliverRemoteFolderEnabledToWebView(projectId: pendingRemote.projectId, name: pendingRemote.name)
        }
        if isMiniLoaded {
            fetchAndDeliverLocalSessionsCatalog()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(error)
    }

    private static func findExecutablePQPath() -> String? {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let candidates = [
            "\(home)/.promptyq/bin/pq",
            "\(home)/.promptyq/venv/bin/pq",
            "\(home)/.local/bin/pq",
            "/opt/homebrew/bin/pq",
            "/usr/local/bin/pq"
        ]
        let fm = FileManager.default
        for path in candidates {
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: path, isDirectory: &isDir),
               !isDir.boolValue,
               fm.isExecutableFile(atPath: path) {
                return path
            }
        }
        return nil
    }

    private static func isConnectionRefusedError(_ error: NSError) -> Bool {
        guard error.domain == NSURLErrorDomain else { return false }
        return error.code == NSURLErrorCannotConnectToHost ||
               error.code == NSURLErrorNetworkConnectionLost
    }

    /// Automatically starts the local PromptyQ sidecar server (`pq up --no-app --port <port>`)
    /// when pointing at a loopback URL, rate-limited to at most once every 10 seconds.
    private func attemptAutoStartLocalServer(completion: @escaping (Bool) -> Void) {
        guard let port = ServerURLValidator.loopbackPort(for: serverURL) else {
            completion(false)
            return
        }
        guard !isAutoStartingLocalServer else {
            completion(false)
            return
        }
        let now = Date()
        if let lastAttempt = lastAutoStartAttempt,
           now.timeIntervalSince(lastAttempt) < Self.autoStartCooldownSeconds {
            completion(false)
            return
        }
        guard let pqPath = Self.findExecutablePQPath() else {
            completion(false)
            return
        }

        lastAutoStartAttempt = now
        isAutoStartingLocalServer = true
        let timeoutSeconds = Self.autoStartTimeoutSeconds

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: pqPath)
            process.arguments = ["up", "--no-app", "--port", String(port)]
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice

            let exitSemaphore = DispatchSemaphore(value: 0)
            process.terminationHandler = { _ in
                exitSemaphore.signal()
            }

            var started = false
            do {
                try process.run()
                let waitResult = exitSemaphore.wait(timeout: .now() + timeoutSeconds)
                if waitResult == .success {
                    started = (process.terminationStatus == 0)
                } else {
                    if process.isRunning {
                        process.terminate()
                    }
                    started = false
                }
            } catch {
                process.terminationHandler = nil
                started = false
            }

            DispatchQueue.main.async {
                guard let self = self else { return }
                self.isAutoStartingLocalServer = false
                completion(started)
            }
        }
    }

    private func handleNavigationFailure(_ error: Error) {
        let nsErr = error as NSError
        if (nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled) ||
           (nsErr.domain == "WebKitErrorDomain" && nsErr.code == 102) {
            return
        }
        isMiniLoaded = false

        let failedServerURL = serverURL
        let fallbackMessage = error.localizedDescription
        if Self.isConnectionRefusedError(nsErr),
           ServerURLValidator.loopbackPort(for: failedServerURL) != nil {
            attemptAutoStartLocalServer { [weak self] started in
                guard let self = self else { return }
                guard self.serverURL == failedServerURL else { return }
                if started {
                    self.loadMiniURL()
                } else if !self.isMiniLoaded {
                    self.renderOfflineFallback(message: fallbackMessage)
                }
            }
            return
        }

        renderOfflineFallback(message: fallbackMessage)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        if navigationResponse.isForMainFrame,
           let http = navigationResponse.response as? HTTPURLResponse,
           http.statusCode >= 400 {
            isMiniLoaded = false
            decisionHandler(.cancel)
            let fallbackMessage = "Server returned HTTP \(http.statusCode) for \(serverURL)/mini. Run: pq up or click Set Server URL."
            DispatchQueue.main.async { [weak self] in
                self?.renderOfflineFallback(message: fallbackMessage)
            }
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }

        // Local action link from offline fallback view (zero inline JS)
        if url.scheme == "pq-mini-action" {
            if url.host == "reload" {
                loadMiniURL(clearCache: true)
            } else if url.host == "set-server" {
                menuSetServerURL()
            }
            decisionHandler(.cancel)
            return
        }

        if url.scheme == "about" {
            decisionHandler(.allow)
            return
        }

        guard let base = URL(string: serverURL),
              ServerURLValidator.isSafeExternalBrowserURL(url) else {
            decisionHandler(.cancel)
            return
        }

        let sameOrigin = ServerURLValidator.originKey(url) == ServerURLValidator.originKey(base)
        let isMainFrameTarget = (navigationAction.targetFrame?.isMainFrame == true)
        let isNewWindowTarget = (navigationAction.targetFrame == nil)
        let allowedInDrawer = sameOrigin && (
            Self.isMiniPath(url.path) ||
            url.path.hasPrefix("/auth/") ||
            url.path.hasPrefix("/static/")
        )

        if allowedInDrawer && isMainFrameTarget {
            decisionHandler(.allow)
            return
        }

        // Open Settings, Admin, or external URLs in the default browser ONLY for clicks or new-window targets.
        if navigationAction.navigationType == .linkActivated || isNewWindowTarget {
            NSWorkspace.shared.open(url)
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if (navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil),
           let url = navigationAction.request.url,
           ServerURLValidator.isSafeExternalBrowserURL(url) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    private func renderOfflineFallback(message: String) {
        let escapedURL = escapeHTML(serverURL)
        let escapedMsg = escapeHTML(message)
        let html = """
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
          <style>
            body { margin: 0; padding: 16px 12px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: transparent; color: #ecebe6; font-size: 12.5px; line-height: 1.5; }
            .card { padding: 14px; border-radius: 10px; background: rgba(35, 34, 32, 0.96); border: 1px solid rgba(255, 255, 250, 0.10); }
            h1 { margin: 0 0 6px; font-size: 13.5px; font-weight: 600; color: #f5f4ef; }
            p { margin: 0 0 10px; color: #a3a098; word-break: break-word; }
            code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #e3e1da; background: rgba(255, 255, 250, 0.06); padding: 1px 4px; border-radius: 4px; }
            .hint { margin: 0 0 10px; padding: 6px 8px; border-radius: 6px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #e3e1da; background: rgba(255, 255, 250, 0.06); border: 1px solid rgba(255, 255, 250, 0.09); }
            .actions { display: flex; gap: 8px; margin-top: 12px; }
            a { display: inline-block; padding: 6px 11px; border-radius: 7px; text-decoration: none; font-weight: 600; font-size: 12px; }
            .primary { background: #d97757; color: #1a1918; }
            .secondary { background: rgba(255, 255, 250, 0.06); color: #ecebe6; border: 1px solid rgba(255, 255, 250, 0.12); }
            @media (prefers-color-scheme: light) {
              body { color: #1e1d1b; }
              .card { background: rgba(255, 255, 255, 0.96); border-color: rgba(30, 29, 27, 0.10); }
              h1 { color: #1e1d1b; }
              p { color: #5b5851; }
              code { color: #2f2d29; background: rgba(30, 29, 27, 0.06); }
              .hint { color: #2f2d29; background: rgba(30, 29, 27, 0.05); border-color: rgba(30, 29, 27, 0.10); }
              .primary { background: #c96442; color: #ffffff; }
              .secondary { background: rgba(30, 29, 27, 0.05); color: #1e1d1b; border-color: rgba(30, 29, 27, 0.12); }
            }
          </style>
        </head>
        <body>
          <div class="card">
            <h1>PromptyQ Mini is offline</h1>
            <p>Could not reach <code>\(escapedURL)/mini</code>.</p>
            <p>\(escapedMsg)</p>
            <p class="hint">Run: pq up</p>
            <div class="actions">
              <a class="primary" href="pq-mini-action://reload">Retry</a>
              <a class="secondary" href="pq-mini-action://set-server">Set Server URL</a>
            </div>
          </div>
        </body>
        </html>
        """
        webView?.loadHTMLString(html, baseURL: nil)
    }

    private func escapeHTML(_ text: String) -> String {
        return text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }
}

// MARK: - Application Entry Point

let app = NSApplication.shared
let delegate = PromptyQMiniAppDelegate()
app.delegate = delegate
app.run()
