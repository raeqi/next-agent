#!/bin/sh
# 构建 native/build/Shiyi.app（拾遗桌宠 + 屏幕观察）。需要 Xcode Command Line Tools。
set -e
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
APP="${SHIYI_BUILD_APP:-$ROOT/native/build/Shiyi.app}"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.raeqi.shiyi</string>
  <key>CFBundleName</key><string>Shiyi</string>
  <key>CFBundleDisplayName</key><string>拾遗</string>
  <key>CFBundleExecutable</key><string>Shiyi</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSAppleEventsUsageDescription</key><string>拾遗只在你同意代改幻灯片之后，才会让 Keynote 或 PowerPoint 打开副本并套用排版。不会自动改原件。</string>
</dict></plist>
PLIST
# 部署目标 macOS 14：窗口截图用 ScreenCaptureKit，不再用 macOS 15 已移除的 CGWindowListCreateImage。
ARCH=$(uname -m)
swiftc -O -target "${ARCH}-apple-macosx14.0" \
  -o "$APP/Contents/MacOS/Shiyi" "$ROOT/native/Shiyi.swift" \
  -framework Cocoa -framework WebKit -framework Vision -framework ScreenCaptureKit -framework ApplicationServices -framework CoreGraphics
xattr -cr "$APP"
sh "$ROOT/scripts/sign-shiyi.sh" "$APP"
echo "✅ $APP"
