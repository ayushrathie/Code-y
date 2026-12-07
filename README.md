# Code-Y

**By Rathee Clan**

A code editor for Apple Silicon Macs (`16 GB RAM or more`, `macOS 12 or later`) with local AI models through **Ollama** for small tasks and your own OpenAI-compatible API key for harder tasks.

## Download for Mac (Primary)

1. Download **`Code-Y.dmg`** from [GitHub Releases](https://github.com/ayushrathie/Code-y/releases/latest) (or via [codey.ratheefamily.com](https://codey.ratheefamily.com)).
2. Open `Code-Y.dmg` and drag `Code-Y.app` into `/Applications`.
3. Open **Code-Y** from `Applications` (press `Cmd+L` for the chat sidebar, or run **Code-Y: Set up local models** from the welcome screen or Command Palette to install/start Ollama via Homebrew and pull `qwen2.5-coder:7b` without a terminal).

> **macOS Gatekeeper notice (unsigned builds):** Browser downloads without paid Apple Developer notarization show *"Apple could not verify Code-Y.app is free of malware"*. Either:
> - Install directly via Terminal (verifies SHA-256 and avoids browser quarantine): `curl -fsSL https://codey.ratheefamily.com/install.sh | bash -s -- --app`
> - Or after dragging `Code-Y.app` into `/Applications`, run: `xattr -cr /Applications/Code-Y.app && open -a Code-Y` (or use **System Settings > Privacy & Security > Open Anyway**).

## Requirements

- Mac with Apple Silicon (`arm64`), **16 GB RAM or more**, running macOS 12 or later
- [Ollama](https://ollama.com/) (`http://localhost:11434`, default local model `qwen2.5-coder:7b`) or an OpenAI-compatible Cloud API key (OpenRouter, Groq, Cerebras, DeepSeek, or custom endpoint)

## VS Code Extension Install (Secondary)

If you already use **VS Code** (`^1.85.0`), **VSCodium**, or **Antigravity**:

```bash
curl -fsSL https://codey.ratheefamily.com/install.sh | bash
```

Or download `code-y.vsix` from [GitHub Releases](https://github.com/ayushrathie/Code-y/releases/latest), verify it with `shasum -a 256 -c code-y.vsix.sha256`, and install it from **Extensions** -> `...` -> **Install from VSIX...** (or `code --install-extension code-y.vsix`).

If setting up Ollama manually in Terminal:

```bash
OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve >/tmp/code-y-ollama.log 2>&1 &
sleep 2 && ollama pull qwen2.5-coder:7b
```

## Privacy and Local Storage

- Code-Y collects no analytics or usage data.
- API keys are stored in the macOS Keychain via VS Code `SecretStorage` and are never written to workspace files.
- Your task journal, permission log, and workspace chat history stay on your Mac.
- Local tasks work offline once the model is downloaded.

## Development and Packaging

- **Extension source:** [`extension/`](extension/README.md) (`npm install && npm run typecheck && npm run build && npm test`)
- **macOS `.app` and `.dmg` build:** [`packaging/`](packaging/README.md) (`./packaging/build-mac.sh`, built on VSCodium with Open VSX)
- **Website and installer:** [`docs/index.html`](docs/index.html), [`docs/install.sh`](docs/install.sh), [`docs/CNAME`](docs/CNAME)

## License

[MIT](LICENSE)
