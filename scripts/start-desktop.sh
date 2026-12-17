#!/bin/sh
# 使用本地临时目录，避免同步文件夹的 FinderInfo 扩展属性导致签名失效。
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"
BUILD_ONLY=0
if [ "${1:-}" = "--build-only" ]; then
  BUILD_ONLY=1
fi
# 固定路径且仅在源码变化时重建，避免每次启动改变应用签名。
DEST="${SHIYI_NATIVE_APP:-$HOME/Applications/Shiyi.app}"
mkdir -p "$(dirname "$DEST")"
# 哈希不能放进已签名的 bundle，否则 codesign --verify --deep --strict 会失败。
DATA="${SHIYI_HOME:-$HOME/.shiyi}"
mkdir -p "$DATA"
STAMP="$DATA/source.sha256"
HASH=$(shasum -a 256 native/Shiyi.swift scripts/build-native.sh | shasum -a 256 | cut -d ' ' -f 1)
STALE="$DEST/Contents/source.sha256"
REMOVED_STALE=0
if [ -e "$STALE" ]; then
  rm -f "$STALE"
  REMOVED_STALE=1
fi
if [ ! -x "$DEST/Contents/MacOS/Shiyi" ] || [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$HASH" ]; then
  SHIYI_BUILD_APP="$DEST" sh scripts/build-native.sh
  printf '%s\n' "$HASH" > "$STAMP"
elif [ "$REMOVED_STALE" = 1 ]; then
  xattr -cr "$DEST"
  codesign --force --sign - --identifier com.raeqi.shiyi "$DEST"
fi
codesign --verify --deep --strict "$DEST"
if [ "$BUILD_ONLY" = 1 ]; then
  exit 0
fi
export SHIYI_NATIVE_APP="$DEST"
export SHIYI_NATIVE_BINARY="$DEST/Contents/MacOS/Shiyi"
exec node daemon/main.mjs --port "${SHIYI_PORT:-18746}"
