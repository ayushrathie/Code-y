#!/usr/bin/env bash
# Code-Y Installer for Apple Silicon Macs (16 GB RAM or more)
#
# Uninstall Code-Y:
#   1. Remove extension from your editor:
#        code --uninstall-extension code-y.code-y
#        codium --uninstall-extension code-y.code-y
#        antigravity --uninstall-extension code-y.code-y
#   2. Optional: remove local models downloaded via Ollama:
#        ollama rm granite4.2:8b
set -euo pipefail

REPO="ayushrathie/Code-y"
BASE_URL="https://github.com/${REPO}/releases/latest/download"
VSIX_URL="${BASE_URL}/code-y.vsix"
SHA_URL="${BASE_URL}/code-y.vsix.sha256"
MODEL="${CODEY_MODEL:-granite4.2:8b}"

echo "==> 1. Checking hardware requirements..."
if [[ "$(uname -s)" != "Darwin" || "$(uname -m)" != "arm64" ]]; then
  echo "Error: Code-Y requires an Apple Silicon (arm64) Mac."
  exit 1
fi

MEM_BYTES="$(sysctl -n hw.memsize)"
MIN_MEM_BYTES=$((16 * 1024 * 1024 * 1024))
if (( MEM_BYTES < MIN_MEM_BYTES )); then
  MEM_GB=$((MEM_BYTES / 1024 / 1024 / 1024))
  echo "Error: Code-Y requires at least 16 GB RAM (detected ${MEM_GB} GB)."
  exit 1
fi

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf "${TMP_DIR}"; }
trap cleanup EXIT

echo "==> 2. Downloading code-y.vsix and SHA-256 checksum..."
curl -fL --retry 3 -o "${TMP_DIR}/code-y.vsix" "${VSIX_URL}"
curl -fL --retry 3 -o "${TMP_DIR}/code-y.vsix.sha256" "${SHA_URL}"

EXPECTED_SHA="$(awk '{print $1}' "${TMP_DIR}/code-y.vsix.sha256" | tr -d '[:space:]')"
ACTUAL_SHA="$(shasum -a 256 "${TMP_DIR}/code-y.vsix" | awk '{print $1}')"
if [[ -z "${EXPECTED_SHA}" || "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]]; then
  echo "Error: SHA-256 verification failed for code-y.vsix."
  echo "  Expected: ${EXPECTED_SHA}"
  echo "  Actual:   ${ACTUAL_SHA}"
  exit 1
fi
echo "Verified SHA-256: ${ACTUAL_SHA}"

echo "==> 3. Installing Code-Y extension..."
find_editor_clis() {
  local found=()
  for name in code codium antigravity; do
    if command -v "${name}" >/dev/null 2>&1; then
      found+=("$(command -v "${name}")")
    fi
  done
  for app_cli in \
    "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
    "/Applications/VSCodium.app/Contents/Resources/app/bin/codium" \
    "/Applications/Code-Y.app/Contents/Resources/app/bin/codium" \
    "/Applications/Antigravity.app/Contents/Resources/app/bin/antigravity"; do
    if [[ -x "${app_cli}" ]]; then
      found+=("${app_cli}")
    fi
  done
  printf '%s\n' "${found[@]}" | awk '!seen[$0]++'
}

CLIS=()
while IFS= read -r line; do
  [[ -n "${line}" ]] && CLIS+=("${line}")
done < <(find_editor_clis)

if (( ${#CLIS[@]} > 0 )); then
  for cli in "${CLIS[@]}"; do
    echo "Installing into ${cli}..."
    "${cli}" --install-extension "${TMP_DIR}/code-y.vsix" --force
  done
else
  mkdir -p "${HOME}/Downloads"
  cp "${TMP_DIR}/code-y.vsix" "${HOME}/Downloads/code-y.vsix"
  echo "No VS Code, VSCodium, or Antigravity CLI was found automatically."
  echo "Saved extension to: ${HOME}/Downloads/code-y.vsix"
  echo "Manual install: Open Extensions -> '...' menu -> Install from VSIX... -> select ~/Downloads/code-y.vsix"
fi

echo "==> 4. Ensuring Ollama is installed and running..."
if ! command -v ollama >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    echo "Installing Ollama via Homebrew..."
    brew install ollama
  else
    echo "Homebrew was not found. Install Homebrew first (https://brew.sh) or download Ollama from https://ollama.com/download"
    echo "Then run: ollama serve & ollama pull ${MODEL}"
    exit 1
  fi
fi

if ! curl -sf http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  echo "Starting Ollama server with Apple Silicon optimizations..."
  OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 \
    nohup ollama serve >/tmp/code-y-ollama.log 2>&1 &
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if curl -sf http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
      break
    fi
    sleep 0.5
  done
fi

echo "==> 5. Pulling default local model (${MODEL})..."
ollama pull "${MODEL}"

echo ""
echo "Code-Y setup complete."
echo "Next steps:"
echo "  1. Open VS Code, VSCodium, or Antigravity and press Cmd+L to open the Code-Y chat panel."
echo "  2. Optionally attach your own Cloud API key via Command Palette: 'Code-Y: Set API Key'."
