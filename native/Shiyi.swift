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
