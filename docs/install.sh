#!/usr/bin/env bash
# Code-Y Installer
# - Extension (.vsix): macOS and Linux (VS Code, VSCodium, or Antigravity)
# - Standalone App (--app): Apple Silicon Macs (arm64, 16 GB+ RAM recommended)
# Usage:
#   curl -fsSL https://codey.ratheefamily.com/install.sh | bash
#   curl -fsSL https://codey.ratheefamily.com/install.sh | bash -s -- --app
#
# Uninstall Code-Y:
#   1. Remove Code-Y.app from Applications (if installed via --app)
#      or remove extension from your editor:
#        code --uninstall-extension code-y.code-y
#        codium --uninstall-extension code-y.code-y
#        antigravity --uninstall-extension code-y.code-y
#   2. Optional: remove local models downloaded via Ollama:
#        ollama rm qwen2.5-coder:7b
set -euo pipefail

REPO="ayushrathie/Code-y"
BASE_URL="https://github.com/${REPO}/releases/latest/download"
VSIX_URL="${BASE_URL}/code-y.vsix"
VSIX_SHA_URL="${BASE_URL}/code-y.vsix.sha256"
DMG_URL="${BASE_URL}/Code-Y.dmg"
DMG_SHA_URL="${BASE_URL}/Code-Y.dmg.sha256"
MODEL="${CODEY_MODEL:-qwen2.5-coder:7b}"
INSTALL_APP="${CODEY_INSTALL_APP:-0}"

for arg in "$@"; do
  case "${arg}" in
    --app)
      INSTALL_APP=1
      ;;
    --help|-h)
      echo "Usage: install.sh [--app]"
      echo "  --app   Download, SHA-256 verify, and install Code-Y.app to Applications without browser quarantine."
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: ${arg}"
      exit 1
      ;;
  esac
done

if [[ -z "${MODEL}" || ! "${MODEL}" =~ ^[A-Za-z0-9._:/-]+$ ]]; then
  echo "Error: Invalid CODEY_MODEL value."
  exit 1
fi

OS_NAME="$(uname -s)"
ARCH_NAME="$(uname -m)"

echo "==> 1. Checking platform and memory..."
if [[ "${INSTALL_APP}" == "1" ]]; then
  if [[ "${OS_NAME}" != "Darwin" || "${ARCH_NAME}" != "arm64" ]]; then
    echo "Error: Standalone Code-Y.app requires an Apple Silicon (arm64) Mac."
    echo "Tip: Omit --app on Intel Mac or Linux to install the VS Code extension instead."
    exit 1
  fi
elif [[ "${OS_NAME}" != "Darwin" && "${OS_NAME}" != "Linux" ]]; then
  echo "Error: install.sh supports macOS and Linux. On Windows, download code-y.vsix from Releases and run: code --install-extension code-y.vsix"
  exit 1
fi

MEM_GB=0
if [[ "${OS_NAME}" == "Darwin" ]]; then
  MEM_BYTES="$(sysctl -n hw.memsize)"
  MEM_GB=$((MEM_BYTES / 1024 / 1024 / 1024))
elif [[ -r /proc/meminfo ]]; then
  MEM_KB="$(awk '/MemTotal:/ {print $2}' /proc/meminfo)"
  if [[ -n "${MEM_KB}" ]]; then
    MEM_GB=$((MEM_KB / 1024 / 1024))
  fi
fi

if (( MEM_GB > 0 && MEM_GB < 16 )); then
  echo "Note: Detected ~${MEM_GB} GB RAM (16 GB+ recommended for local 7B models)."
  if [[ -z "${CODEY_MODEL:-}" ]]; then
    MODEL="qwen2.5-coder:3b"
    echo "Using lighter default local model: ${MODEL} (Cloud BYOK works on any RAM)."
  fi
fi

TMP_DIR="$(mktemp -d)"
MOUNT_DIR="${TMP_DIR}/mnt"
cleanup() {
  if [[ -d "${MOUNT_DIR}" ]]; then
    hdiutil detach "${MOUNT_DIR}" -quiet >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

verify_sha256() {
  local file_path="${1}"
  local sha_path="${2}"
  local label="${3}"
  local expected_sha=""
  local actual_sha=""
  expected_sha="$(awk 'NR==1 {print $1}' "${sha_path}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
  if [[ -z "${expected_sha}" || ! "${expected_sha}" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Error: Missing or invalid SHA-256 checksum file for ${label}."
    exit 1
  fi
  if command -v shasum >/dev/null 2>&1; then
    actual_sha="$(shasum -a 256 "${file_path}" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
  elif command -v sha256sum >/dev/null 2>&1; then
    actual_sha="$(sha256sum "${file_path}" | awk '{print $1}' | tr '[:upper:]' '[:lower:]')"
  else
    echo "Error: Neither shasum nor sha256sum is installed."
    exit 1
  fi
  if [[ -z "${actual_sha}" || "${expected_sha}" != "${actual_sha}" ]]; then
    echo "Error: SHA-256 verification failed for ${label}."
    echo "  Expected: ${expected_sha}"
    echo "  Actual:   ${actual_sha}"
    exit 1
  fi
  echo "Verified SHA-256: ${actual_sha}"
}

if [[ "${INSTALL_APP}" == "1" ]]; then
  echo "==> 2. Downloading Code-Y.dmg and SHA-256 checksum..."
  curl -fL --progress-bar --proto '=https' --tlsv1.2 --retry 3 -o "${TMP_DIR}/Code-Y.dmg" "${DMG_URL}"
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${TMP_DIR}/Code-Y.dmg.sha256" "${DMG_SHA_URL}"
  verify_sha256 "${TMP_DIR}/Code-Y.dmg" "${TMP_DIR}/Code-Y.dmg.sha256" "Code-Y.dmg"

  echo "==> 3. Installing Code-Y.app..."
  mkdir -p "${MOUNT_DIR}"
  hdiutil attach "${TMP_DIR}/Code-Y.dmg" -nobrowse -readonly -mountpoint "${MOUNT_DIR}" -quiet
  if [[ ! -d "${MOUNT_DIR}/Code-Y.app" ]]; then
    echo "Error: Code-Y.app not found inside Code-Y.dmg."
    exit 1
  fi

  APP_BASE_DIR="${CODEY_APP_DIR:-/Applications}"
  if [[ -z "${CODEY_APP_DIR:-}" && ! -w "${APP_BASE_DIR}" ]]; then
    APP_BASE_DIR="${HOME}/Applications"
  fi
  mkdir -p "${APP_BASE_DIR}"
  APP_TARGET="${APP_BASE_DIR}/Code-Y.app"
  APP_STAGE="${APP_BASE_DIR}/.Code-Y.app.tmp.$$"
  rm -rf "${APP_STAGE}"
  cp -R "${MOUNT_DIR}/Code-Y.app" "${APP_STAGE}"
  xattr -cr "${APP_STAGE}" >/dev/null 2>&1 || true
  if [[ -d "${APP_TARGET}" ]]; then
    rm -rf "${APP_TARGET}"
  fi
  mv "${APP_STAGE}" "${APP_TARGET}"
  hdiutil detach "${MOUNT_DIR}" -quiet
  echo "Installed ${APP_TARGET}"
else
  echo "==> 2. Downloading code-y.vsix and SHA-256 checksum..."
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${TMP_DIR}/code-y.vsix" "${VSIX_URL}"
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${TMP_DIR}/code-y.vsix.sha256" "${VSIX_SHA_URL}"
  verify_sha256 "${TMP_DIR}/code-y.vsix" "${TMP_DIR}/code-y.vsix.sha256" "code-y.vsix"

  LOCAL_VSIX="${HOME}/Downloads/code-y.vsix"
  mkdir -p "${HOME}/Downloads"
  cp "${TMP_DIR}/code-y.vsix" "${LOCAL_VSIX}"

  echo "==> 3. Installing Code-Y extension..."
  CLIS=()
  is_codey_app_path() {
    local p="${1}"
    case "${p}" in
      *Code-Y.app*) return 0 ;;
    esac
    if [[ -L "${p}" ]]; then
      local target=""
      target="$(readlink "${p}" 2>/dev/null || true)"
      case "${target}" in
        *Code-Y.app*) return 0 ;;
      esac
    fi
    return 1
  }

  add_cli() {
    local candidate="${1}"
    if [[ -z "${candidate}" ]]; then
      return 0
    fi
    if is_codey_app_path "${candidate}"; then
      return 0
    fi
    local existing=""
    if (( ${#CLIS[@]} > 0 )); then
      for existing in "${CLIS[@]}"; do
        if [[ "${existing}" == "${candidate}" ]]; then
          return 0
        fi
      done
    fi
    CLIS+=("${candidate}")
  }

  for cmd_name in code codium antigravity; do
    if command -v "${cmd_name}" >/dev/null 2>&1; then
      add_cli "$(command -v "${cmd_name}")"
    fi
  done

  if [[ "${OS_NAME}" == "Darwin" ]]; then
    for app_base in "/Applications" "${HOME}/Applications"; do
      for app_name in "Visual Studio Code.app" "VSCodium.app" "Antigravity.app"; do
        bin_dir="${app_base}/${app_name}/Contents/Resources/app/bin"
        if [[ -d "${bin_dir}" ]]; then
          for bin_file in "${bin_dir}"/*; do
            if [[ -f "${bin_file}" && -x "${bin_file}" ]]; then
              add_cli "${bin_file}"
            fi
          done
        fi
      done
    done
  fi

  SUCCESS_COUNT=0
  if (( ${#CLIS[@]} > 0 )); then
    for cli in "${CLIS[@]}"; do
      if is_codey_app_path "${cli}"; then
        continue
      fi
      echo "Installing into ${cli}..."
      if "${cli}" --install-extension "${LOCAL_VSIX}" --force; then
        SUCCESS_COUNT=$((SUCCESS_COUNT + 1))
      else
        echo "Warning: Failed to install Code-Y into ${cli}; continuing."
      fi
    done
  fi

  if (( SUCCESS_COUNT == 0 )); then
    echo "No editor accepted automatic CLI installation (Code-Y.app already bundles Code-Y)."
    echo "Saved extension to: ${LOCAL_VSIX}"
    echo "Manual install: Open Extensions -> '...' menu -> Install from VSIX... -> select ${LOCAL_VSIX}"
  fi
fi

echo "==> 4. Ensuring Ollama is installed and running..."
if ! command -v ollama >/dev/null 2>&1; then
  if [[ "${OS_NAME}" == "Darwin" ]] && command -v brew >/dev/null 2>&1; then
    echo "Installing Ollama via Homebrew..."
    brew install ollama
  else
    echo "Ollama was not found. Download it from https://ollama.com/download (or skip Ollama and attach a Cloud API key with 'Code-Y: Set API Key')."
    echo "After installing Ollama later, run: ollama serve & ollama pull ${MODEL}"
    exit 0
  fi
fi

if ! curl -fsS "http://localhost:11434/api/tags" >/dev/null 2>&1; then
  echo "Starting Ollama server..."
  OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 \
    nohup ollama serve >/tmp/code-y-ollama.log 2>&1 &
  WAITED=0
  OLLAMA_READY=0
  while (( WAITED < 40 )); do
    if curl -fsS "http://localhost:11434/api/tags" >/dev/null 2>&1; then
      OLLAMA_READY=1
      break
    fi
    WAITED=$((WAITED + 1))
    sleep 0.5
  done
  if (( OLLAMA_READY == 0 )); then
    echo "Warning: Ollama did not respond within 20 seconds; continuing."
  fi
fi

echo "==> 5. Pulling default local model (${MODEL})..."
if ! ollama pull "${MODEL}"; then
  echo "Warning: Failed to pull ${MODEL}; you can run 'ollama pull ${MODEL}' later."
fi

echo ""
echo "Code-Y setup complete."
echo "Next steps:"
if [[ "${INSTALL_APP}" == "1" ]]; then
  echo "  1. Open Code-Y from Applications (or run: open -a Code-Y) and press Cmd+L to open the chat panel."
  echo "  2. Optionally attach your own Cloud API key via Command Palette: 'Code-Y: Set API Key'."
else
  echo "  1. Open VS Code, VSCodium, or Antigravity (or Code-Y.app) and press Cmd+L (macOS) or Ctrl+L (Linux/Windows) to open the Code-Y chat panel."
  echo "  2. Optionally attach your own Cloud API key via Command Palette: 'Code-Y: Set API Key'."
  if [[ "${OS_NAME}" == "Darwin" && "${ARCH_NAME}" == "arm64" ]]; then
    echo "  Want the standalone Mac app instead? Run: curl -fsSL https://codey.ratheefamily.com/install.sh | bash -s -- --app"
  fi
fi
