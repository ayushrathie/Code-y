# Code-Y

Offline-first AI coding assistant for VS Code, built for Apple Silicon Macs (`>= 16 GB RAM`). Runs local models through **Ollama** for fast everyday coding edits and lets you attach your own OpenAI-compatible Cloud API key for hard or multi-file tasks.

## Requirements

- macOS on Apple Silicon (`arm64`) with **16 GB RAM or more**
- [Ollama](https://ollama.com/) (`http://localhost:11434`)
- VS Code (`^1.85.0`), VSCodium, or Antigravity (or install the standalone **Code-Y.app** macOS bundle)

## Quick Install

```bash
curl -fsSL https://codey.ratheefamily.com/install.sh | bash
```

## Manual Install from `.vsix`

1. Download `code-y.vsix` (and optionally verify with `shasum -a 256 -c code-y.vsix.sha256`).
2. In VS Code / VSCodium / Antigravity, open **Extensions** -> `...` -> **Install from VSIX...** and select `code-y.vsix`, or install via CLI:
   ```bash
   code --install-extension code-y.vsix
   ```
3. Start Ollama before pulling models:
   ```bash
   OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 OLLAMA_NUM_PARALLEL=1 OLLAMA_MAX_LOADED_MODELS=1 ollama serve >/tmp/code-y-ollama.log 2>&1 &
   sleep 2 && ollama pull qwen2.5-coder:7b
   ```

## Privacy & Security

- **Zero telemetry:** Code-Y collects no analytics, usage tracking, or machine identifiers.
- **Keys in OS Keychain:** Cloud API keys are stored strictly in VS Code `SecretStorage` (macOS Keychain) and never written to workspace files or logs.
- **On-device memory:** Your local Task Journal, Permission Audit Log, and chat history stay locally on your device. Journal summaries are never sent to cloud models unless explicitly enabled.

## Standalone macOS App & Local Development

- **Extension source:** [`extension/`](extension/README.md) (`npm install && npm run typecheck && npm run build && npm test`)
- **macOS `.app` / `.dmg` packaging:** [`packaging/`](packaging/README.md) (`./packaging/build-mac.sh`)
- **Static release site (GitHub Pages):** [`docs/index.html`](docs/index.html) (`docs/install.sh`, `docs/CNAME`)

## License

[MIT](LICENSE)
