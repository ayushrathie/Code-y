#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT_DIR="${ROOT_DIR}/extension"
PKG_DIR="${ROOT_DIR}/packaging"
CACHE_DIR="${PKG_DIR}/.cache"
DIST_DIR="${PKG_DIR}/dist"

VSCODIUM_VERSION="${VSCODIUM_VERSION:-1.143.17232}"
CODEY_VERSION="${CODEY_VERSION:-0.1.0}"
VSCODIUM_ZIP="VSCodium-darwin-arm64-${VSCODIUM_VERSION}.zip"
VSCODIUM_URL="https://github.com/VSCodium/vscodium/releases/download/${VSCODIUM_VERSION}/${VSCODIUM_ZIP}"

# Stage and sign in /tmp (local APFS) so iCloud Desktop FileProvider does not attach FinderInfo xattrs.
WORK_TMP="/tmp/code-y-mac-build"
APP_STAGE="${WORK_TMP}/Code-Y.app"
DMG_STAGE="${WORK_TMP}/dmg-stage"
APP_OUT="${DIST_DIR}/Code-Y.app"
DMG_OUT="${DIST_DIR}/Code-Y-${CODEY_VERSION}-arm64.dmg"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: Phase 2 packaging requires macOS."
  exit 1
fi

echo "==> 1. Building and testing Phase 1 extension..."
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

echo "==> 2. Fetching VSCodium ${VSCODIUM_VERSION} (arm64)..."
mkdir -p "${CACHE_DIR}" "${DIST_DIR}"
if [[ ! -f "${CACHE_DIR}/${VSCODIUM_ZIP}" ]]; then
  curl -fL --retry 3 -o "${CACHE_DIR}/${VSCODIUM_ZIP}" "${VSCODIUM_URL}"
else
  echo "Using cached ${CACHE_DIR}/${VSCODIUM_ZIP}"
fi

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
plist["CFBundleIconFile"] = "Code-Y.icns"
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

product["nameShort"] = "Code-Y"
product["nameLong"] = "Code-Y"
product["applicationName"] = "code-y"
product["dataFolderName"] = ".code-y"
product["darwinBundleIdentifier"] = "com.codey.ide"
product["urlProtocol"] = "code-y"
product["reportIssueUrl"] = ""
cfg_defaults = product.get("configurationDefaults", {})
cfg_defaults["workbench.secondarySideBar.defaultVisibility"] = "visible"
cfg_defaults["workbench.startupEditor"] = "none"
cfg_defaults["telemetry.telemetryLevel"] = "off"
cfg_defaults["workbench.colorTheme"] = "Code-Y Obsidian Green"
cfg_defaults["security.workspace.trust.startupPrompt"] = "never"
cfg_defaults.pop("workbench.colorCustomizations", None)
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

echo "==> 7. Ad-hoc signing Code-Y.app for Apple Silicon..."
xattr -cr "${APP_STAGE}" 2>/dev/null || true
codesign --force --deep --sign - "${APP_STAGE}"
codesign --verify --deep --strict "${APP_STAGE}"

echo "==> 8. Exporting Code-Y.app and preparing DMG..."
rm -rf "${APP_OUT}" "${DMG_STAGE}"
mkdir -p "${DMG_STAGE}"
cp -R "${APP_STAGE}" "${APP_OUT}"
mv "${APP_STAGE}" "${DMG_STAGE}/Code-Y.app"
ln -s /Applications "${DMG_STAGE}/Applications"

if [[ "${SKIP_DMG:-0}" == "1" ]]; then
  shasum -a 256 "${VSIX_PATH}" > "${DIST_DIR}/code-y-${CODEY_VERSION}.vsix.sha256"
  cp "${VSIX_PATH}" "${DIST_DIR}/code-y-${CODEY_VERSION}.vsix"
  echo "SKIP_DMG=1 set; staged DMG folder at ${DMG_STAGE}"
else
  rm -f "${DMG_OUT}"
  hdiutil create -volname "Code-Y" -srcfolder "${DMG_STAGE}" -ov -format UDZO "${DMG_OUT}"
  cp "${VSIX_PATH}" "${DIST_DIR}/code-y-${CODEY_VERSION}.vsix"
  shasum -a 256 "${DMG_OUT}" > "${DMG_OUT}.sha256"
  shasum -a 256 "${DIST_DIR}/code-y-${CODEY_VERSION}.vsix" > "${DIST_DIR}/code-y-${CODEY_VERSION}.vsix.sha256"
  rm -rf "${WORK_TMP}"
  echo "==> Done!"
  echo "App: ${APP_OUT}"
  echo "DMG: ${DMG_OUT}"
fi
