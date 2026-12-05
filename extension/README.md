# Code-Y (Phase 1 VS Code Extension)

Offline-first AI coding assistant for Apple Silicon Macs:
- Runs small/single-file tasks locally via **Ollama** (`http://localhost:11434`).
- Routes hard/multi-file tasks or escalations to your bring-your-own-key **OpenAI-compatible cloud endpoint** (OpenRouter, Groq, Cerebras, DeepSeek, Z.AI, or custom URL).
- Stores cloud API keys strictly in **VS Code SecretStorage** (macOS Keychain).
- Applies changes via forgiving `SEARCH/REPLACE` matching and native `vscode.diff` previews.

## Local Development

```bash
cd extension
npm install
npm run typecheck
npm run build
npm test
```

Press `F5` in VS Code / VSCodium with `extension/` opened to launch the Extension Development Host.
