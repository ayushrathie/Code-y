#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="${ROOT_DIR}/extension"
PKG_DIR="${ROOT_DIR}/packaging"
CACHE_DIR="${PKG_DIR}/.cache"
DIST_DIR="${PKG_DIR}/dist"

DEFAULT_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "${EXT_DIR}/package.json")"
VSCODIUM_VERSION="${VSCODIUM_VERSION:-1.143.17232}"
CODEY_VERSION="${CODEY_VERSION:-${DEFAULT_VERSION}}"
VSCODIUM_ZIP="VSCodium-darwin-arm64-${VSCODIUM_VERSION}.zip"
VSCODIUM_URL="https://github.com/VSCodium/vscodium/releases/download/${VSCODIUM_VERSION}/${VSCODIUM_ZIP}"
VSCODIUM_SHA_URL="${VSCODIUM_URL}.sha256"

# Stage and sign in /tmp (local APFS) so iCloud Desktop FileProvider does not attach FinderInfo xattrs.
WORK_TMP="/tmp/code-y-mac-build"
APP_STAGE="${WORK_TMP}/Code-Y.app"
DMG_STAGE="${WORK_TMP}/dmg-stage"
KEYCHAIN_PATH="${WORK_TMP}/build.keychain-db"
CERT_PATH="${WORK_TMP}/devid.p12"
APP_OUT="${DIST_DIR}/Code-Y.app"
DMG_OUT="${DIST_DIR}/Code-Y.dmg"
VSIX_OUT="${DIST_DIR}/code-y.vsix"

cleanup_sensitive() {
  if [[ -f "${KEYCHAIN_PATH}" ]]; then
    security delete-keychain "${KEYCHAIN_PATH}" >/dev/null 2>&1 || true
  fi
  rm -f "${CERT_PATH}"
}
trap cleanup_sensitive EXIT

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: macOS packaging requires Darwin."
  exit 1
fi

echo "==> 1. Building and testing extension (${CODEY_VERSION})..."
node "${PKG_DIR}/assets/generate-icon.mjs" "${EXT_DIR}/media/code-y-logo.png"
pushd "${EXT_DIR}" >/dev/null
npm run typecheck
npm run build
npm test
./node_modules/.bin/vsce package --allow-missing-repository -o "${EXT_DIR}/code-y-${CODEY_VERSION}.vsix"
popd >/dev/null

VSIX_PATH="${EXT_DIR}/code-y-${CODEY_VERSION}.vsix"
if [[ ! -f "${VSIX_PATH}" ]]; then
  echo "Error: VSIX not found at ${VSIX_PATH}"
  exit 1
fi

echo "==> 2. Fetching and verifying VSCodium ${VSCODIUM_VERSION} (arm64)..."
mkdir -p "${CACHE_DIR}" "${DIST_DIR}"
curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${CACHE_DIR}/${VSCODIUM_ZIP}.sha256" "${VSCODIUM_SHA_URL}"
if [[ ! -f "${CACHE_DIR}/${VSCODIUM_ZIP}" ]]; then
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${CACHE_DIR}/${VSCODIUM_ZIP}" "${VSCODIUM_URL}"
else
  echo "Using cached ${CACHE_DIR}/${VSCODIUM_ZIP}"
fi

EXPECTED_VSCODIUM_SHA="$(awk 'NR==1 {print $1}' "${CACHE_DIR}/${VSCODIUM_ZIP}.sha256" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
ACTUAL_VSCODIUM_SHA="$(shasum -a 256 "${CACHE_DIR}/${VSCODIUM_ZIP}" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
if [[ -z "${EXPECTED_VSCODIUM_SHA}" || ! "${EXPECTED_VSCODIUM_SHA}" =~ ^[0-9a-f]{64}$ || "${EXPECTED_VSCODIUM_SHA}" != "${ACTUAL_VSCODIUM_SHA}" ]]; then
  echo "Error: SHA-256 verification failed for ${VSCODIUM_ZIP}."
  rm -f "${CACHE_DIR}/${VSCODIUM_ZIP}"
  exit 1
fi
echo "Verified VSCodium SHA-256: ${ACTUAL_VSCODIUM_SHA}"

echo "==> 3. Extracting VSCodium.app -> ${APP_STAGE}..."
rm -rf "${WORK_TMP}"
mkdir -p "${WORK_TMP}/extract"
unzip -q "${CACHE_DIR}/${VSCODIUM_ZIP}" -d "${WORK_TMP}/extract"
mv "${WORK_TMP}/extract/VSCodium.app" "${APP_STAGE}"
rm -rf "${WORK_TMP}/extract"

echo "==> 4. Generating Code-Y.icns app icon..."
node "${PKG_DIR}/assets/generate-icon.mjs" "${APP_STAGE}/Contents/Resources/Code-Y.icns"

echo "==> 5. Rebranding Info.plist, helper apps, bin/codium, and product.json..."
python3 - "${APP_STAGE}" "${CODEY_VERSION}" <<'PYEOF'
import json, plistlib, sys, pathlib

app_dir = pathlib.Path(sys.argv[1])
codey_ver = sys.argv[2]

main_exec = app_dir / "Contents" / "MacOS" / "VSCodium"
new_exec = app_dir / "Contents" / "MacOS" / "Code-Y"
if main_exec.exists():
    main_exec.rename(new_exec)

info_path = app_dir / "Contents" / "Info.plist"
with open(info_path, "rb") as f:
    plist = plistlib.load(f)

plist["CFBundleName"] = "Code-Y"
plist["CFBundleDisplayName"] = "Code-Y"
plist["CFBundleExecutable"] = "Code-Y"
plist["CFBundleIdentifier"] = "com.codey.ide"
plist["CFBundleShortVersionString"] = codey_ver
plist["CFBundleVersion"] = codey_ver
plist["CFBundleIconFile"] = "Code-Y.icns"
plist["NSHumanReadableCopyright"] = "Copyright © 2026 Ayush Rathee"
if isinstance(plist.get("CFBundleURLTypes"), list):
    for item in plist["CFBundleURLTypes"]:
        if isinstance(item, dict) and "CFBundleURLSchemes" in item:
            item["CFBundleURLSchemes"] = ["code-y"]
            item["CFBundleURLName"] = "Code-Y"

with open(info_path, "wb") as f:
    plistlib.dump(plist, f)

frameworks_dir = app_dir / "Contents" / "Frameworks"
helpers = [
    ("VSCodium Helper", "Code-Y Helper", "com.codey.ide.helper"),
    ("VSCodium Helper (GPU)", "Code-Y Helper (GPU)", "com.codey.ide.helper.gpu"),
    ("VSCodium Helper (Plugin)", "Code-Y Helper (Plugin)", "com.codey.ide.helper.plugin"),
    ("VSCodium Helper (Renderer)", "Code-Y Helper (Renderer)", "com.codey.ide.helper.renderer"),
]
for old_name, new_name, new_bid in helpers:
    old_app = frameworks_dir / f"{old_name}.app"
    new_app = frameworks_dir / f"{new_name}.app"
    if old_app.exists():
        old_bin = old_app / "Contents" / "MacOS" / old_name
        new_bin = old_app / "Contents" / "MacOS" / new_name
        if old_bin.exists():
            old_bin.rename(new_bin)
        h_plist_path = old_app / "Contents" / "Info.plist"
        with open(h_plist_path, "rb") as f:
            h_plist = plistlib.load(f)
        h_plist["CFBundleName"] = new_name
        h_plist["CFBundleExecutable"] = new_name
        h_plist["CFBundleIdentifier"] = new_bid
        with open(h_plist_path, "wb") as f:
            plistlib.dump(h_plist, f)
        old_app.rename(new_app)

bin_codium = app_dir / "Contents" / "Resources" / "app" / "bin" / "codium"
if bin_codium.exists():
    txt = bin_codium.read_text(encoding="utf-8").replace(
        'ELECTRON="$CONTENTS/MacOS/VSCodium"',
        'ELECTRON="$CONTENTS/MacOS/Code-Y"',
    )
    bin_codium.write_text(txt, encoding="utf-8")

product_path = app_dir / "Contents" / "Resources" / "app" / "product.json"
with open(product_path, "r", encoding="utf-8") as f:
    product = json.load(f)

gallery_url = str(product.get("extensionsGallery", {}).get("serviceUrl", ""))
if "open-vsx.org" not in gallery_url:
    raise SystemExit(f"Error: Expected Open VSX gallery, found: {gallery_url}")

product["nameShort"] = "Code-Y"
product["nameLong"] = "Code-Y"
product["applicationName"] = "code-y"
product["dataFolderName"] = ".code-y"
product["darwinBundleIdentifier"] = "com.codey.ide"
product["urlProtocol"] = "code-y"
product["reportIssueUrl"] = "https://github.com/ayushrathie/Code-y/issues"
cfg_defaults = product.get("configurationDefaults", {})
cfg_defaults["workbench.secondarySideBar.defaultVisibility"] = "visible"
cfg_defaults["workbench.startupEditor"] = "none"
cfg_defaults["telemetry.telemetryLevel"] = "off"
cfg_defaults["workbench.colorTheme"] = "Code-Y Obsidian Green"
cfg_defaults.pop("workbench.colorCustomizations", None)
cfg_defaults.pop("security.workspace.trust.startupPrompt", None)
product["configurationDefaults"] = cfg_defaults

with open(product_path, "w", encoding="utf-8") as f:
    json.dump(product, f, indent=2)

# Disable Chromium OSCrypt login keychain prompt ("VSCodium Safe Storage") for ad-hoc builds;
# Code-Y's SecretStore uses macOS /usr/bin/security directly under "Code-Y Cloud API Key".
main_js_path = app_dir / "Contents" / "Resources" / "app" / "out" / "main.js"
if main_js_path.exists():
    main_src = main_js_path.read_text(encoding="utf-8")
    shim = (
        'import { app as __codeyApp } from "electron";\n'
        '__codeyApp.commandLine.appendSwitch("use-mock-keychain");\n'
        '__codeyApp.commandLine.appendSwitch("password-store", "basic");\n'
        'process.env.CODEY_USE_MAC_KEYCHAIN_CLI = "1";\n'
    )
    if "CODEY_USE_MAC_KEYCHAIN_CLI" not in main_src:
        main_js_path.write_text(shim + main_src, encoding="utf-8")
PYEOF

echo "==> 6. Preinstalling Code-Y extension into Code-Y.app..."
BUILTIN_EXT_DIR="${APP_STAGE}/Contents/Resources/app/extensions/code-y"
mkdir -p "${WORK_TMP}/vsix"
unzip -q "${VSIX_PATH}" "extension/*" -d "${WORK_TMP}/vsix"
mv "${WORK_TMP}/vsix/extension" "${BUILTIN_EXT_DIR}"
rm -rf "${WORK_TMP}/vsix"

BUNDLED_VERSION="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "${BUILTIN_EXT_DIR}/package.json")"
if [[ "${BUNDLED_VERSION}" != "${CODEY_VERSION}" ]]; then
  echo "Error: Bundled extension version (${BUNDLED_VERSION}) != CODEY_VERSION (${CODEY_VERSION})."
  exit 1
fi
echo "Verified bundled extension version: ${BUNDLED_VERSION}"

xattr -cr "${APP_STAGE}" 2>/dev/null || true

HAS_SIGNING_SECRETS=0
if [[ -n "${APPLE_CERT_P12:-}" && -n "${APPLE_CERT_PASSWORD:-}" && -n "${APPLE_ID:-}" && -n "${APPLE_TEAM_ID:-}" && -n "${APPLE_APP_PASSWORD:-}" ]]; then
  HAS_SIGNING_SECRETS=1
fi

if (( HAS_SIGNING_SECRETS == 1 )); then
  echo "==> 7. Signing Code-Y.app with Developer ID (Hardened Runtime)..."
  echo "${APPLE_CERT_P12}" | base64 --decode > "${CERT_PATH}"
  KEYCHAIN_PW="$(openssl rand -hex 24)"
  security create-keychain -p "${KEYCHAIN_PW}" "${KEYCHAIN_PATH}"
  security set-keychain-settings -lut 21600 "${KEYCHAIN_PATH}"
  security unlock-keychain -p "${KEYCHAIN_PW}" "${KEYCHAIN_PATH}"
  security import "${CERT_PATH}" -k "${KEYCHAIN_PATH}" -P "${APPLE_CERT_PASSWORD}" -T /usr/bin/codesign -T /usr/bin/security
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${KEYCHAIN_PW}" "${KEYCHAIN_PATH}"
  security list-keychains -d user -s "${KEYCHAIN_PATH}" login.keychain-db

  SIGN_IDENTITY="$(security find-identity -v -p codesigning "${KEYCHAIN_PATH}" | awk -F'"' '/Developer ID Application/ {print $2; exit}')"
  if [[ -z "${SIGN_IDENTITY}" ]]; then
    echo "Error: No Developer ID Application identity found in imported certificate."
    exit 1
  fi

  codesign --force --deep --options runtime --timestamp --entitlements "${PKG_DIR}/entitlements.mac.plist" --sign "${SIGN_IDENTITY}" "${APP_STAGE}"
  codesign --verify --deep --strict "${APP_STAGE}"
  SIGNING_STATE="SIGNED_NOTARIZED"
else
  echo "==> 7. Signing Code-Y.app ad-hoc (unsigned by Apple; signing secrets not configured)..."
  codesign --force --deep --sign - "${APP_STAGE}"
  codesign --verify --deep --strict "${APP_STAGE}"
  SIGNING_STATE="UNSIGNED"
fi

echo "==> 8. Exporting Code-Y.app and preparing Code-Y.dmg..."
rm -rf "${APP_OUT}" "${DMG_STAGE}"
mkdir -p "${DMG_STAGE}"
cp -R "${APP_STAGE}" "${APP_OUT}"
mv "${APP_STAGE}" "${DMG_STAGE}/Code-Y.app"
ln -s /Applications "${DMG_STAGE}/Applications"

if [[ "${SKIP_DMG:-0}" == "1" ]]; then
  cp "${VSIX_PATH}" "${VSIX_OUT}"
  (cd "${DIST_DIR}" && shasum -a 256 "code-y.vsix" > "code-y.vsix.sha256")
  printf '%s\n' "${SIGNING_STATE}" > "${DIST_DIR}/SIGNING_STATUS"
  echo "SKIP_DMG=1 set; staged DMG folder at ${DMG_STAGE}"
else
  rm -f "${DMG_OUT}" "${DMG_OUT}.sha256"
  hdiutil create -volname "Code-Y" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_OUT}"

  if (( HAS_SIGNING_SECRETS == 1 )); then
    echo "==> 9. Signing, notarizing, and stapling Code-Y.dmg..."
    codesign --force --timestamp --sign "${SIGN_IDENTITY}" "${DMG_OUT}"
    xcrun notarytool submit "${DMG_OUT}" \
      --apple-id "${APPLE_ID}" \
      --team-id "${APPLE_TEAM_ID}" \
      --password "${APPLE_APP_PASSWORD}" \
      --wait
    xcrun stapler staple "${DMG_OUT}"
    xcrun stapler validate "${DMG_OUT}"
  fi

  cp "${VSIX_PATH}" "${VSIX_OUT}"
  (cd "${DIST_DIR}" && shasum -a 256 "Code-Y.dmg" > "Code-Y.dmg.sha256")
  (cd "${DIST_DIR}" && shasum -a 256 "code-y.vsix" > "code-y.vsix.sha256")
  printf '%s\n' "${SIGNING_STATE}" > "${DIST_DIR}/SIGNING_STATUS"
  rm -rf "${WORK_TMP}"

  echo "==> Done (${SIGNING_STATE})!"
  echo "App: ${APP_OUT}"
  echo "DMG: ${DMG_OUT}"
  cat "${DIST_DIR}/Code-Y.dmg.sha256"
fi
