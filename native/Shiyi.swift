// 拾遗.app：浮在所有窗口上方的桌宠 + 「眼睛」（白名单应用，本机 OCR）。
// 业务逻辑全部在本机 daemon（node daemon/main.mjs）里；这里只负责：
//   1) 透明置顶小窗，加载本机 daemon 的 /pet/（默认 http://127.0.0.1:18746）
//   2) 按设置的间隔：前台应用在白名单里、没暂停 → 截该窗口 → Vision OCR → POST /observe
//      白名单/间隔/暂停由桌宠页面从 daemon 读来再告诉这里；收到之前什么都不截（默认不看）
//   3) 前台应用变化 → POST /focus（daemon 判断私密名单、更新桌宠状态）
// 构建：scripts/build-native.sh

import Cocoa
import WebKit
import Vision
import ApplicationServices
import ScreenCaptureKit

struct DaemonLink {
    var base: URL
    var token: String
}

func shiyiHome() -> String {
    let env = ProcessInfo.processInfo.environment["SHIYI_HOME"] ?? ""
    if !env.isEmpty { return env }
    return (NSHomeDirectory() as NSString).appendingPathComponent(".shiyi")
}

func jsonInt(_ value: Any?) -> Int? {
    if let n = value as? Int { return n }
    if let n = value as? NSNumber { return n.intValue }
    return nil
}

/// 系统授予屏幕录制后会自己重启应用，启动参数会丢。端口和令牌从数据目录读。
func readDaemonLink() -> DaemonLink {
    var port = 18746
    var token = ""
    var haveFile = false
    let home = shiyiHome() as NSString
    let infoURL = URL(fileURLWithPath: home.appendingPathComponent("daemon.json"))
    if let data = try? Data(contentsOf: infoURL),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        haveFile = true
        if let p = jsonInt(obj["port"]), (1...65535).contains(p) { port = p }
        token = (obj["token"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if !haveFile, let raw = ProcessInfo.processInfo.environment["SHIYI_URL"], !raw.isEmpty, let url = URL(string: raw), url.host != nil {
        if token.isEmpty {
            token = (ProcessInfo.processInfo.environment["SHIYI_TOKEN"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if token.isEmpty {
            token = (try? String(contentsOfFile: home.appendingPathComponent("token"), encoding: .utf8))?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        }
        return DaemonLink(base: url, token: token)
    }
    if token.isEmpty {
        token = (ProcessInfo.processInfo.environment["SHIYI_TOKEN"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if token.isEmpty {
        token = (try? String(contentsOfFile: home.appendingPathComponent("token"), encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
    return DaemonLink(base: URL(string: "http://127.0.0.1:\(port)")!, token: token)
}

/// 输入监测只计次数：按下、拖动、松开，以及 ⌘Z / ⇧⌘Z / ⌘C / ⌘V。
/// 字符只用来判断这一下是不是这些组合键，不写进任何属性。没有权限就保持关闭。
/// 对任意前台应用生效，不绑定应用名或文件格式。
final class InputWatch {
    var post: ((String, [String: Any]) -> Void)?
    private var enabled = false
    private var askedListen = false
    private var askedAX = false
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var monitor: Any?
    private var flush: Timer?
    private var retry: Timer?
    private var pollTimer: Timer?
    private var clipTimer: Timer?
    private var observer: AXObserver?
    private var axPid: pid_t = 0
    private var bundle = ""
    private var appName = ""
    private var windowTitle = ""
    private var down = 0
    private var drag = 0
    private var up = 0
    private var undo = 0
    private var redo = 0
    private var copy = 0
    private var paste = 0
    private var lastInput: TimeInterval = 0
    private var dragging = false
    private var lastPoll: TimeInterval = 0
    private var lastAxPost: TimeInterval = 0
    private var lastClipCount = NSPasteboard.general.changeCount
    private var reportedInput: Bool?
    private var reportedAX: Bool?
    private let axNotes = [kAXFocusedUIElementChangedNotification, kAXSelectedChildrenChangedNotification, kAXFocusedWindowChangedNotification, kAXMainWindowChangedNotification]

    func sync(_ on: Bool) {
        if on == enabled {
            if on && tap == nil && monitor == nil { start() }
            return
        }
        enabled = on
        if on { start() } else { stop() }
    }

    private func start() {
        let trusted = CGPreflightListenEventAccess()
        if !trusted && !askedListen {
            askedListen = true
            _ = CGRequestListenEventAccess()
        }
        if !AXIsProcessTrusted() && !askedAX {
            askedAX = true
            let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        }
        reportAccess()
        if CGPreflightListenEventAccess() && tap == nil && monitor == nil {
            if !installTap() { installMonitor() }
        }
        if flush == nil {
            flush = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.flushCounts() }
        }
        if clipTimer == nil {
            clipTimer = Timer.scheduledTimer(withTimeInterval: 0.8, repeats: true) { [weak self] _ in self?.pollClipboard() }
        }
        if retry == nil {
            retry = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
                guard let self, self.enabled else { return }
                if self.tap == nil && self.monitor == nil { self.start() }
                else { self.reportAccess() }
            }
        }
        retargetAX()
    }

    private func stop() {
        flush?.invalidate(); flush = nil
        retry?.invalidate(); retry = nil
        pollTimer?.invalidate(); pollTimer = nil
        clipTimer?.invalidate(); clipTimer = nil
        if let tap { CGEvent.tapEnable(tap: tap, enable: false) }
        if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        self.tap = nil
        self.source = nil
        if let monitor { NSEvent.removeMonitor(monitor) }
        self.monitor = nil
        clearAX()
        down = 0; drag = 0; up = 0; undo = 0; redo = 0; copy = 0; paste = 0
        dragging = false
    }

    private func installTap() -> Bool {
        let types: [CGEventType] = [.leftMouseDown, .leftMouseDragged, .leftMouseUp, .rightMouseDown, .rightMouseDragged, .rightMouseUp, .keyDown]
        var mask: CGEventMask = 0
        for kind in types { mask |= CGEventMask(1) << CGEventMask(kind.rawValue) }
        let info = Unmanaged.passUnretained(self).toOpaque()
        guard let created = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, eventsOfInterest: mask, callback: { _, type, event, user in
            if let user { Unmanaged<InputWatch>.fromOpaque(user).takeUnretainedValue().note(type, event) }
            return Unmanaged.passUnretained(event)
        }, userInfo: info) else { return false }
        tap = created
        source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, created, 0)
        if let source { CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes) }
        CGEvent.tapEnable(tap: created, enable: true)
        return true
    }

    private func installMonitor() {
        let mask: NSEvent.EventTypeMask = [.leftMouseDown, .leftMouseDragged, .leftMouseUp, .rightMouseDown, .rightMouseDragged, .rightMouseUp, .keyDown]
        monitor = NSEvent.addGlobalMonitorForEvents(matching: mask) { [weak self] event in self?.noteNS(event) }
    }

    private func note(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }
        if type != .leftMouseDragged && type != .rightMouseDragged { bumpFront() }
        switch type {
        case .leftMouseDown, .rightMouseDown:
            down += 1; dragging = false; touch()
        case .leftMouseDragged, .rightMouseDragged:
            drag += 1; dragging = true; touch()
        case .leftMouseUp, .rightMouseUp:
            up += 1; dragging = false; touch(); schedulePoll()
        case .keyDown:
            let kind = chord(event)
            if kind == 1 { undo += 1; touch() }
            else if kind == 2 { redo += 1; touch() }
            else if kind == 3 { copy += 1; touch() }
            else if kind == 4 { paste += 1; touch() }
        default:
            break
        }
    }

    /// 1 = 撤销，2 = 重做，3 = 复制，4 = 粘贴。只比较组合键，不保存字符。
    private func chord(_ event: CGEvent) -> Int {
        guard event.flags.contains(.maskCommand) else { return 0 }
        let code = event.getIntegerValueField(.keyboardEventKeycode)
        if code == 6 || isLetter(event, 122, 90) { return event.flags.contains(.maskShift) ? 2 : 1 }
        if code == 8 || isLetter(event, 99, 67) { return 3 }
        if code == 9 || isLetter(event, 118, 86) { return 4 }
        return 0
    }

    private func isLetter(_ event: CGEvent, _ lower: UniChar, _ upper: UniChar) -> Bool {
        var length = 0
        var buffer = [UniChar](repeating: 0, count: 4)
        event.keyboardGetUnicodeString(maxStringLength: buffer.count, actualStringLength: &length, unicodeString: &buffer)
        return length == 1 && (buffer[0] == lower || buffer[0] == upper)
    }

    private func noteNS(_ event: NSEvent) {
        if event.type != .leftMouseDragged && event.type != .rightMouseDragged { bumpFront() }
        switch event.type {
        case .leftMouseDown, .rightMouseDown:
            down += 1; dragging = false; touch()
        case .leftMouseDragged, .rightMouseDragged:
            drag += 1; dragging = true; touch()
        case .leftMouseUp, .rightMouseUp:
            up += 1; dragging = false; touch(); schedulePoll()
        case .keyDown:
            guard event.modifierFlags.contains(.command) else { return }
            let chars = event.charactersIgnoringModifiers?.lowercased() ?? ""
            if event.keyCode == 6 || chars == "z" {
                if event.modifierFlags.contains(.shift) { redo += 1 } else { undo += 1 }
                touch()
            } else if event.keyCode == 8 || chars == "c" {
                copy += 1; touch()
            } else if event.keyCode == 9 || chars == "v" {
                paste += 1; touch()
            }
        default:
            break
        }
    }

    private func bumpFront() {
        guard let app = NSWorkspace.shared.frontmostApplication else { return }
        let next = app.bundleIdentifier ?? ""
        if next == bundle { return }
        flushCounts()
        let previous = bundle
        bundle = next
        appName = app.localizedName ?? ""
        windowTitle = ""
        retargetAX()
        if !previous.isEmpty {
            post?("behavior", [
                "kind": "switch", "bundle": bundle, "name": appName,
                "title": windowTitle, "at": Date().timeIntervalSince1970 * 1000,
            ])
        }
    }

    private func touch() { lastInput = Date().timeIntervalSince1970 }

    private func flushCounts() {
        guard enabled, down + drag + up + undo + redo + copy + paste > 0 else { return }
        post?("behavior", [
            "kind": "counts", "bundle": bundle, "name": appName, "title": windowTitle,
            "down": down, "drag": drag, "up": up, "undo": undo, "redo": redo,
            "copy": copy, "paste": paste,
            "dragging": dragging, "lastInputAt": lastInput * 1000,
            "at": Date().timeIntervalSince1970 * 1000,
        ])
        down = 0; drag = 0; up = 0; undo = 0; redo = 0; copy = 0; paste = 0
    }

    private func schedulePoll() {
        guard enabled, AXIsProcessTrusted() else { return }
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: false) { [weak self] _ in self?.pollUndo() }
    }

    private func pollUndo() {
        let now = Date().timeIntervalSince1970
        if now - lastPoll < 0.45 { return }
        lastPoll = now
        guard let app = NSWorkspace.shared.frontmostApplication, let bid = app.bundleIdentifier else { return }
        guard let title = undoTitle(pid: app.processIdentifier), title.count <= 80 else { return }
        post?("behavior", ["kind": "gesture", "bundle": bid, "title": title, "at": now * 1000])
    }

    /// 只在剪贴板变化时上报截断文本。后台会再做脱敏；这里不落盘。
    private func pollClipboard() {
        guard enabled else { return }
        let board = NSPasteboard.general
        let next = board.changeCount
        if next == lastClipCount { return }
        lastClipCount = next
        guard let text = board.string(forType: .string), !text.isEmpty else { return }
        post?("behavior", [
            "kind": "clipboard", "bundle": bundle, "name": appName,
            "text": String(text.prefix(400)),
            "at": Date().timeIntervalSince1970 * 1000,
        ])
    }

    private func reportAccess() {
        let input = CGPreflightListenEventAccess()
        let ax = AXIsProcessTrusted()
        if input == reportedInput && ax == reportedAX { return }
        reportedInput = input
        reportedAX = ax
        post?("behavior", ["kind": "access", "input": input, "accessibility": ax])
    }

    private func retargetAX() {
        clearAX()
        guard enabled, AXIsProcessTrusted(), let app = NSWorkspace.shared.frontmostApplication,
              app.bundleIdentifier != nil else { return }
        let pid = app.processIdentifier
        var created: AXObserver?
        let err = AXObserverCreate(pid, { _, element, notification, refcon in
            guard let refcon else { return }
            Unmanaged<InputWatch>.fromOpaque(refcon).takeUnretainedValue().onAX(notification as String, element)
        }, &created)
        guard err == .success, let created else { return }
        observer = created
        axPid = pid
        let appEl = AXUIElementCreateApplication(pid)
        let ref = Unmanaged.passUnretained(self).toOpaque()
        for name in axNotes { AXObserverAddNotification(created, appEl, name as CFString, ref) }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
    }

    private func clearAX() {
        if let observer, axPid != 0 {
            let appEl = AXUIElementCreateApplication(axPid)
            for name in axNotes { AXObserverRemoveNotification(observer, appEl, name as CFString) }
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        }
        observer = nil
        axPid = 0
    }

    private func onAX(_ note: String, _ element: AXUIElement) {
        let now = Date().timeIntervalSince1970
        if now - lastAxPost < 0.3 { return }
        lastAxPost = now
        guard let app = NSWorkspace.shared.frontmostApplication, let bid = app.bundleIdentifier else { return }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        let win = axElement(root, kAXFocusedWindowAttribute) ?? axElement(root, kAXMainWindowAttribute)
        let title = win.map { String(axString($0, kAXTitleAttribute).prefix(160)) } ?? ""
        if !title.isEmpty { windowTitle = title }
        var body: [String: Any] = [
            "kind": "ax", "bundle": bid, "name": app.localizedName ?? "",
            "at": now * 1000, "notification": axKind(note),
        ]
        if !title.isEmpty { body["title"] = title; body["doc"] = title }
        let path = documentPath(win)
        if !path.isEmpty { body["path"] = path }
        post?("behavior", body)
    }

    private func documentPath(_ window: AXUIElement?) -> String {
        guard let window else { return "" }
        let raw = axString(window, kAXDocumentAttribute)
        if raw.hasPrefix("file://"), let url = URL(string: raw) { return url.path }
        if raw.hasPrefix("/") { return raw }
        return ""
    }

    private func axKind(_ note: String) -> String {
        if note.contains("Selected") { return "selection" }
        if note.contains("Window") { return "window" }
        return "focus"
    }
}

private func axRaw(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}
private func axString(_ element: AXUIElement, _ key: String) -> String { axRaw(element, key) as? String ?? "" }
private func axElement(_ element: AXUIElement, _ key: String) -> AXUIElement? {
    guard let raw = axRaw(element, key), CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(raw, to: AXUIElement.self)
}
private func axChildren(_ element: AXUIElement) -> [AXUIElement] { axRaw(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] }

private func undoTitle(pid: pid_t) -> String? {
    let app = AXUIElementCreateApplication(pid)
    guard let bar = axElement(app, kAXMenuBarAttribute) else { return nil }
    for menu in axChildren(bar) {
        let title = axString(menu, kAXTitleAttribute)
        if title != "Edit" && title != "编辑" { continue }
        for node in axChildren(menu) {
            for item in [node] + axChildren(node) {
                let name = axString(item, kAXTitleAttribute)
                if name.hasPrefix("Undo") || name.hasPrefix("撤销") || name.hasPrefix("还原") { return name }
            }
        }
    }
    return nil
}


final class PetPanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

final class AppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    var panel: PetPanel!
    var web: WKWebView!
    var timer: Timer?
    var lastHash: UInt64 = 0
    var eyesOn = true
    var watchBundles: Set<String> = []   // 白名单（来自设置）
    var interval: Double = 2.5
    var busy = false
    var size = NSSize(width: 300, height: 210)
    var hitRects: [NSRect] = []          // 网页里可点的区域（左上角原点）；其余透明处点击穿透
    var dragging = false
    var hover: Timer?
    var outsideMonitor: Any?
    var daemon = readDaemonLink()
    let inputWatch = InputWatch()

    func applicationDidFinishLaunching(_ n: Notification) {
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "shiyi")
        web = WKWebView(frame: .zero, configuration: cfg)
        web.setValue(false, forKey: "drawsBackground")
        web.navigationDelegate = self

        panel = PetPanel(contentRect: NSRect(origin: .zero, size: size),
                         styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = false
        panel.contentView = web
        place()
        panel.orderFrontRegardless()
        loadPet()
        outsideMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            DispatchQueue.main.async { self?.web.evaluateJavaScript("window.shiyiDismiss?.()", completionHandler: nil) }
        }

        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(appChanged(_:)),
            name: NSWorkspace.didActivateApplicationNotification, object: nil)
        if !CGPreflightScreenCaptureAccess() { CGRequestScreenCaptureAccess() }
        inputWatch.post = { [weak self] path, body in self?.post(path, body) }
        restartTimer()
        hover = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in self?.updatePassThrough() }
        reportFocus(NSWorkspace.shared.frontmostApplication)
    }

    func restartTimer() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in self?.tick() }
    }

    func loadPet() {
        daemon = readDaemonLink()
        web.load(URLRequest(url: daemon.base.appendingPathComponent("pet/")))
    }

    // daemon 还没起来、或系统重启应用后连接文件刚写好：过 3 秒再读一次再连。
    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { retry() }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { retry() }
    func retry() { DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.loadPet() } }

    /// 以右下角为锚点放置窗口（窗口变大变小时桌宠不动）；锚点可拖动并记住。
    func place() {
        guard let screen = NSScreen.main else { return }
        let v = screen.visibleFrame
        let d = UserDefaults.standard
        var right = d.object(forKey: "anchorRight") as? Double ?? Double(v.maxX - 12)
        var bottom = d.object(forKey: "anchorBottom") as? Double ?? Double(v.minY + 8)
        right = min(max(right, Double(v.minX) + Double(size.width)), Double(v.maxX))
        bottom = min(max(bottom, Double(v.minY)), Double(v.maxY) - Double(size.height))
        panel.setFrame(NSRect(x: right - Double(size.width), y: bottom, width: size.width, height: size.height), display: true)
    }

    /// 鼠标不在桌宠、气泡或面板上时，让点击穿透到下面的应用。
    func updatePassThrough() {
        if dragging { panel.ignoresMouseEvents = false; return }
        let m = NSEvent.mouseLocation, f = panel.frame
        let p = NSPoint(x: m.x - f.minX, y: f.maxY - m.y)
        panel.ignoresMouseEvents = !hitRects.contains { $0.insetBy(dx: -2, dy: -2).contains(p) }
    }

    // 网页 → 原生：{size:{w,h}} 调整窗口；{hit:[[x,y,w,h]]} 可点区域；{drag:{dx,dy}} / {dragEnd} 拖动；{eyes}；{focus}；{quit}
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let body = m.body as? [String: Any] else { return }
        if let rs = body["hit"] as? [[Double]] {
            hitRects = rs.filter { $0.count == 4 }.map { NSRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) }
        }
        if let d = body["drag"] as? [String: Any], let dx = d["dx"] as? Double, let dy = d["dy"] as? Double {
            dragging = true
            var f = panel.frame
            f.origin.x += dx; f.origin.y -= dy
            panel.setFrame(f, display: true)
        }
        if body["dragEnd"] as? Bool == true {
            dragging = false
            UserDefaults.standard.set(Double(panel.frame.maxX), forKey: "anchorRight")
            UserDefaults.standard.set(Double(panel.frame.minY), forKey: "anchorBottom")
        }
        if let s = body["size"] as? [String: Any], let w = s["w"] as? Double, let h = s["h"] as? Double {
            size = NSSize(width: w, height: h); place()
        }
        if let e = body["eyes"] as? Bool { eyesOn = e; lastHash = 0 }
        if let w = body["watch"] as? [String: Any] {
            watchBundles = Set(w["bundles"] as? [String] ?? [])
            eyesOn = !(w["paused"] as? Bool ?? false)
            let iv = min(10, max(1, w["interval"] as? Double ?? 2.5))
            if iv != interval { interval = iv; restartTimer() }
            lastHash = 0
            if w["behavior"] != nil {
                let behavior = (w["behavior"] as? Bool) ?? (w["behavior"] as? NSNumber)?.boolValue ?? false
                inputWatch.sync(behavior)
            }
        }
        if body["focus"] as? Bool == true { NSApp.activate(); panel.makeKey() }
        if body["quit"] as? Bool == true { NSApp.terminate(nil) }
    }

    @objc func appChanged(_ n: Notification) {
        reportFocus(n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)
    }

    func reportFocus(_ app: NSRunningApplication?) {
        guard let app else { return }
        post("focus", ["bundle": app.bundleIdentifier ?? "", "name": app.localizedName ?? "",
                       "screenAccess": CGPreflightScreenCaptureAccess()])
    }

    // ── 眼睛 ──
    func tick() {
        guard eyesOn, !busy, let app = NSWorkspace.shared.frontmostApplication,
              let bid = app.bundleIdentifier, watchBundles.contains(bid) else { return }
        // 没有屏幕录制权限时不截图；启动时已经请求过一次。
        guard CGPreflightScreenCaptureAccess() else { return }
        busy = true
        let pid = app.processIdentifier
        let name = app.localizedName ?? bid
        Task {
            let shot = await self.captureMainWindow(pid: pid)
            var hash: UInt64 = 0
            var lines: [[String: Any]] = []
            if let shot {
                hash = self.fingerprint(shot.image)
                if hash != self.lastHash { lines = self.ocr(shot.image) }
            }
            let changed = shot != nil && hash != self.lastHash
            DispatchQueue.main.async {
                self.busy = false
                guard changed, let shot else { return }
                self.lastHash = hash
                self.post("observe", [
                    "app": name, "bundle": bid,
                    "window": ["w": shot.bounds.width, "h": shot.bounds.height],
                    "image": ["w": shot.image.width, "h": shot.image.height],
                    "lines": lines,
                ])
            }
        }
    }

    /// 该进程在屏幕上的最大普通窗口。没有权限或没有合适窗口时返回 nil。
    func captureMainWindow(pid: pid_t) async -> (image: CGImage, bounds: CGRect)? {
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        } catch {
            return nil
        }
        let candidates = content.windows.filter { w in
            w.owningApplication?.processID == pid && w.windowLayer == 0 && w.frame.width > 400 && w.frame.height > 300
        }
        guard let window = candidates.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { return nil }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        let scale = await MainActor.run { screenScale(for: window.frame) }
        config.width = max(1, Int((window.frame.width * scale).rounded()))
        config.height = max(1, Int((window.frame.height * scale).rounded()))
        config.showsCursor = false
        config.capturesAudio = false
        do {
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            return (image, window.frame)
        } catch {
            return nil
        }
    }

    /// 32×32 灰度缩略图的粗指纹，用来跳过没变化的画面。
    func fingerprint(_ img: CGImage) -> UInt64 {
        let n = 32
        var px = [UInt8](repeating: 0, count: n * n)
        guard let ctx = CGContext(data: &px, width: n, height: n, bitsPerComponent: 8, bytesPerRow: n,
                                  space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return 0 }
        ctx.interpolationQuality = .low
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: n, height: n))
        var h: UInt64 = 1469598103934665603
        for p in px { h = (h ^ UInt64(p >> 3)) &* 1099511628211 }
        return h
    }

    /// Vision 本机 OCR。坐标转换成「左上角为原点、0~1 归一化」。
    func ocr(_ img: CGImage) -> [[String: Any]] {
        let req = VNRecognizeTextRequest()
        req.recognitionLevel = .accurate
        req.recognitionLanguages = ["zh-Hans", "en-US"]
        req.usesLanguageCorrection = true
        try? VNImageRequestHandler(cgImage: img, options: [:]).perform([req])
        return (req.results ?? []).compactMap { o in
            guard let c = o.topCandidates(1).first else { return nil }
            let b = o.boundingBox
            return ["text": c.string, "conf": c.confidence,
                    "x": b.minX, "y": 1 - b.maxY, "w": b.width, "h": b.height]
        }
    }

    func post(_ path: String, _ body: [String: Any]) {
        daemon = readDaemonLink()
        var req = URLRequest(url: daemon.base.appendingPathComponent(path))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "content-type")
        if !daemon.token.isEmpty { req.setValue(daemon.token, forHTTPHeaderField: "X-Shiyi-Token") }
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)
        URLSession.shared.dataTask(with: req).resume()
    }
}

// 可访问性操作桥：稳定元素索引仅对当前窗口快照有效。
func axValue(_ e: AXUIElement, _ key: String) -> AnyObject? {
    var v: CFTypeRef?; AXUIElementCopyAttributeValue(e, key as CFString, &v); return v
}
func axElements(_ root: AXUIElement) -> [AXUIElement] {
    var out: [AXUIElement] = []
    func walk(_ e: AXUIElement, _ depth: Int) {
        if out.count >= 300 || depth > 12 { return }; out.append(e)
        for child in axValue(e, kAXChildrenAttribute) as? [AXUIElement] ?? [] { walk(child, depth + 1) }
    }
    walk(root, 0); return out
}
if CommandLine.arguments.count >= 2 && CommandLine.arguments[1] == "--document" {
    func output(_ obj: [String: Any]) { let d = try! JSONSerialization.data(withJSONObject: obj); FileHandle.standardOutput.write(d) }
    guard AXIsProcessTrusted() else { output(["path": ""]); exit(0) }
    guard let app = NSWorkspace.shared.frontmostApplication else { output(["path": ""]); exit(0) }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    var value: CFTypeRef?
    let win: AXUIElement? = {
        guard AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &value) == .success, let raw = value, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(raw, to: AXUIElement.self)
    }()
    var path = ""
    if let win {
        var doc: CFTypeRef?
        if AXUIElementCopyAttributeValue(win, kAXDocumentAttribute as CFString, &doc) == .success, let text = doc as? String {
            if text.hasPrefix("file://"), let url = URL(string: text) { path = url.path }
            else if text.hasPrefix("/") { path = text }
        }
    }
    output(["path": path, "bundle": app.bundleIdentifier ?? "", "title": app.localizedName ?? ""])
    exit(0)
}

if CommandLine.arguments.count >= 3 && ["--inspect", "--execute"].contains(CommandLine.arguments[1]) {
    func output(_ obj: [String: Any]) { let d = try! JSONSerialization.data(withJSONObject: obj); FileHandle.standardOutput.write(d) }
    guard AXIsProcessTrusted() else { output(["error": "需要在系统设置中授予 Shiyi 辅助功能权限"]); exit(1) }
    let bundle = CommandLine.arguments[2]
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first,
          NSWorkspace.shared.frontmostApplication?.bundleIdentifier == bundle else { output(["error": "目标应用必须在前台"]); exit(1) }
    let root = AXUIElementCreateApplication(app.processIdentifier)
    let elements = axElements(root)
    if CommandLine.arguments[1] == "--inspect" {
        output(["bundle": bundle, "elements": elements.enumerated().map { i, e -> [String: Any] in
            ["id": i, "role": axValue(e, kAXRoleAttribute) as? String ?? "", "title": axValue(e, kAXTitleAttribute) as? String ?? "", "value": String((axValue(e, kAXValueAttribute) as? String ?? "").prefix(2000))]
        }]); exit(0)
    }
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard let command = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let id = command["id"] as? Int, elements.indices.contains(id) else { output(["error": "无效操作"]); exit(1) }
    let e = elements[id]
    guard axValue(e, kAXRoleAttribute) as? String != "AXSecureTextField" else { output(["error": "禁止操作密码框"]); exit(1) }
    let op = command["op"] as? String ?? ""
    var result = AXError.failure
    if op == "setValue", let text = command["text"] as? String { result = AXUIElementSetAttributeValue(e, kAXValueAttribute as CFString, text as CFTypeRef) }
    if op == "press" { result = AXUIElementPerformAction(e, kAXPressAction as CFString) }
    output(["ok": result == .success, "code": result.rawValue, "value": axValue(e, kAXValueAttribute) as? String ?? ""]); exit(result == .success ? 0 : 1)
}

// 调试：Shiyi --ocr <图片>  → 打印 OCR 结果 JSON（不启动界面）
if CommandLine.arguments.count >= 3, CommandLine.arguments[1] == "--ocr" {
    guard let ns = NSImage(contentsOfFile: CommandLine.arguments[2]),
          let cg = ns.cgImage(forProposedRect: nil, context: nil, hints: nil) else { print("读不到图片"); exit(1) }
    let lines = AppDelegate().ocr(cg)
    let data = try! JSONSerialization.data(withJSONObject: ["image": ["w": cg.width, "h": cg.height], "lines": lines], options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    exit(0)
}

/// 窗口所在屏幕的像素倍率。必须在主线程读 NSScreen。
func screenScale(for frame: CGRect) -> CGFloat {
    let center = CGPoint(x: frame.midX, y: frame.midY)
    let screen = NSScreen.screens.first { $0.frame.contains(center) } ?? NSScreen.main
    return screen?.backingScaleFactor ?? 2
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
