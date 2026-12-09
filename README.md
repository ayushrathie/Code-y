# Code-Y

**By Rathee Clan**

A local-first AI coding assistant for **VS Code** (`^1.85.0`, macOS / Windows / Linux) and standalone **Apple Silicon Macs** using **Ollama** for local tasks and your own OpenAI-compatible API key for harder tasks.

## Install VS Code Extension (macOS, Windows, Linux)

Install directly from **[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=code-y.code-y)** or **[Open VSX Registry](https://open-vsx.org/extension/code-y/code-y)** (for VS Code `^1.85.0`, VSCodium, Cursor, Windsurf, or Antigravity; Cloud BYOK works on any machine, local Ollama `7B` recommends `16 GB+` RAM or `3B` on `8 GB+`):

- **VS Code CLI (macOS / Windows / Linux):**
  ```bash
  code --install-extension code-y.code-y
  ```
- **Extension + Ollama Setup Script (macOS / Linux):**
  ```bash
  curl -fsSL https://codey.ratheefamily.com/install.sh | bash
  ```
- **Manual `.vsix`:** Download `code-y.vsix` from [GitHub Releases](https://github.com/ayushrathie/Code-y/releases/latest), verify its SHA-256 (`code-y.vsix.sha256`), and install via `code --install-extension code-y.vsix` (or **Extensions** -> `...` -> **Install from VSIX...**).

## Install for Mac (Primary — No Gatekeeper Quarantine)

Recommended while unsigned by Apple (downloads `Code-Y.dmg`, verifies SHA-256, installs `Code-Y.app` into `/Applications` without browser quarantine, and sets up Ollama):

```bash
curl -fsSL https://codey.ratheefamily.com/install.sh | bash -s -- --app
```

Or download **`Code-Y.dmg`** directly from [GitHub Releases](https://github.com/ayushrathie/Code-y/releases/latest) (or [codey.ratheefamily.com](https://codey.ratheefamily.com)):

1. Open `Code-Y.dmg` and drag `Code-Y.app` into `/Applications`.
2. Because this open-source build is not notarized with a paid Apple Developer account yet, clear browser quarantine once: `xattr -cr /Applications/Code-Y.app && open -a Code-Y` (or open **System Settings > Privacy & Security > Open Anyway**).
3. Press `Cmd+L` for the chat sidebar, or run **Code-Y: Set up local models** from the welcome screen or Command Palette to install/start Ollama and pull `qwen2.5-coder:7b`.

## Requirements

- **VS Code extension (`code-y.vsix`):** VS Code `^1.85.0` on macOS, Windows, or Linux (`Cloud BYOK` works on any RAM; local `qwen2.5-coder:7b` recommends 16 GB+ RAM, `3b` works with 8 GB+)
- **Standalone Mac app (`Code-Y.app`):** Apple Silicon Mac (`arm64`), running macOS 12 or later
- [Ollama](https://ollama.com/) (`http://localhost:11434`, default local model `qwen2.5-coder:7b`) or an OpenAI-compatible Cloud API key (OpenRouter, Groq, Cerebras, DeepSeek, Z.AI, or custom endpoint)

If setting up Ollama manually in Terminal:

```bash
OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve >/tmp/code-y-ollama.log 2>&1 &
sleep 2 && ollama pull qwen2.5-coder:7b
```

## Privacy and Local Storage

- Code-Y collects no analytics or usage data.
- API keys are stored in your OS Keychain / Credential Manager via VS Code `SecretStorage` and are never written to workspace files.
- Your task journal, permission log, and workspace chat history stay on your machine.
- Local tasks work offline once the model is downloaded.

## Development and Packaging

- **Extension source:** [`extension/`](extension/README.md) (`npm install && npm run typecheck && npm run build && npm test`)
- **macOS `.app` and `.dmg` build:** [`packaging/`](packaging/README.md) (`./packaging/build-mac.sh`, built on VSCodium with Open VSX)
- **Website and installer:** [`docs/index.html`](docs/index.html), [`docs/install.sh`](docs/install.sh), [`docs/CNAME`](docs/CNAME)

## License

[MIT](LICENSE)
