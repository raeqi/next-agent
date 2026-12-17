#!/bin/sh
# 用稳定的本地签名身份签署 Shiyi.app，避免每次重建都换 cdhash、丢掉 TCC 授权。
# 用法：sh scripts/sign-shiyi.sh /path/to/Shiyi.app
# 环境：
#   SHIYI_SIGN_IDENTITY     已有身份名称；设为 - 则强制 ad hoc
#   SHIYI_KEYCHAIN          查找和导入用的钥匙串，默认登录钥匙串
#   SHIYI_KEYCHAIN_PASSWORD 提供时解锁钥匙串并允许 codesign 使用私钥（CI）
set -eu
APP="${1:?需要 Shiyi.app 路径}"
SIGN_NAME="Shiyi Local Signing"
IDENTIFIER="com.raeqi.shiyi"

warn_adhoc() {
  echo "警告：未能创建稳定的本地签名身份，改用 ad hoc 签名。每次重建后，屏幕录制和辅助功能授权会失效。"
}

keychain_path() {
  if [ -n "${SHIYI_KEYCHAIN:-}" ]; then
    printf '%s\n' "$SHIYI_KEYCHAIN"
    return
  fi
  if [ -f "$HOME/Library/Keychains/login.keychain-db" ]; then
    printf '%s\n' "$HOME/Library/Keychains/login.keychain-db"
    return
  fi
  if [ -f "$HOME/Library/Keychains/login.keychain" ]; then
    printf '%s\n' "$HOME/Library/Keychains/login.keychain"
    return
  fi
  return 1
}

prepare_keychain() {
  KC="$1"
  if [ -z "${SHIYI_KEYCHAIN_PASSWORD:-}" ]; then
    return
  fi
  security unlock-keychain -p "$SHIYI_KEYCHAIN_PASSWORD" "$KC"
  if [ -n "${SHIYI_KEYCHAIN:-}" ]; then
    # codesign 只在用户搜索列表里的钥匙串中找身份。
    security list-keychains -d user -s "$KC" $(security list-keychains -d user | tr -d '"')
  fi
}

identity_present() {
  KC="$1"
  security find-identity -p codesigning "$KC" 2>/dev/null | grep -F "\"$SIGN_NAME\"" >/dev/null
}

allow_codesign() {
  KC="$1"
  if [ -z "${SHIYI_KEYCHAIN_PASSWORD:-}" ]; then
    return
  fi
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$SHIYI_KEYCHAIN_PASSWORD" "$KC" >/dev/null
}

create_identity() {
  KC="$1"
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  cat > "$TMP/codesign.cnf" <<'EOF'
[req]
distinguished_name = dn
x509_extensions = codesign_ext
prompt = no
[dn]
CN = Shiyi Local Signing
O = Shiyi Local
[codesign_ext]
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
1.2.840.113635.100.6.1.12 = critical,DER:05:00
EOF
  if ! openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes \
    -keyout "$TMP/key.pem" -out "$TMP/cert.pem" \
    -config "$TMP/codesign.cnf" -extensions codesign_ext >"$TMP/req.out" 2>"$TMP/req.err"; then
    cat "$TMP/req.err" >&2
    return 1
  fi
  # 空密码的 PKCS#12 在 macOS 上常被 security import 当成口令错误。这个口令只保护马上就删掉的临时文件。
  P12_PASS="shiyi-local"
  if openssl pkcs12 -help 2>&1 | grep -q -- '-legacy'; then
    PKCS12="openssl pkcs12 -export -legacy"
  else
    PKCS12="openssl pkcs12 -export"
  fi
  if ! $PKCS12 -inkey "$TMP/key.pem" -in "$TMP/cert.pem" \
    -out "$TMP/shiyi.p12" -name "$SIGN_NAME" -passout pass:"$P12_PASS" >"$TMP/p12.out" 2>"$TMP/p12.err"; then
    cat "$TMP/p12.err" >&2
    return 1
  fi
  security import "$TMP/shiyi.p12" -k "$KC" -f pkcs12 -P "$P12_PASS" -T /usr/bin/codesign -T /usr/bin/security >/dev/null || return 1
  allow_codesign "$KC" || return 1
  rm -rf "$TMP"
  trap - EXIT
  identity_present "$KC"
}

sign_with() {
  IDENTITY="$1"
  if [ -n "${SHIYI_KEYCHAIN:-}" ] && [ "$IDENTITY" != "-" ]; then
    codesign --force --sign "$IDENTITY" --keychain "$SHIYI_KEYCHAIN" --identifier "$IDENTIFIER" "$APP"
  else
    codesign --force --sign "$IDENTITY" --identifier "$IDENTIFIER" "$APP"
  fi
}

if [ "${SHIYI_SIGN_IDENTITY:-}" = "-" ]; then
  warn_adhoc
  sign_with -
  exit 0
fi

if [ -n "${SHIYI_SIGN_IDENTITY:-}" ]; then
  echo "签名身份：$SHIYI_SIGN_IDENTITY"
  sign_with "$SHIYI_SIGN_IDENTITY"
  exit 0
fi

if ! KC=$(keychain_path); then
  warn_adhoc
  sign_with -
  exit 0
fi
prepare_keychain "$KC"

if ! identity_present "$KC"; then
  if ! create_identity "$KC"; then
    warn_adhoc
    sign_with -
    exit 0
  fi
fi

echo "签名身份：$SIGN_NAME"
sign_with "$SIGN_NAME"
