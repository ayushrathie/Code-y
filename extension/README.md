# Code-Y

**By Rathee Clan** · [codey.ratheefamily.com](https://codey.ratheefamily.com) · [GitHub](https://github.com/ayushrathie/Code-y)

A local-first AI coding assistant for **VS Code** (`^1.85.0`, macOS / Windows / Linux) that runs everyday tasks on your machine with **Ollama** and routes harder tasks to **your own API key** — with **Token Saver**, workspace checkpoints, and zero telemetry.

## Why Code-Y

- **Local first via Ollama:** Run `Ask` and `Edit` locally with `qwen2.5-coder:7b` (16 GB+ RAM recommended) or `qwen2.5-coder:3b` (8 GB+ RAM) at zero API cost.
- **Bring Your Own Key (BYOK) for Cloud:** Connect **OpenRouter**, **Groq**, **Cerebras**, **DeepSeek**, **Z.AI**, or any OpenAI-compatible HTTPS endpoint via `Code-Y: Set API Key`.
- **Three explicit chat modes:**
  - **Ask:** Questions, code explanations, and review without workspace writes.
  - **Edit:** Focused file edits applied via forgiving `SEARCH/REPLACE` matching and native diff previews.
  - **Agent (Beta):** Opt-in tool loop with live plan checklist, default caps (`12` steps, `50,000` tokens, `5` minutes, `$0.25` cloud), workspace checkpoints with one-click Undo, and approval-gated command & test runs.
- **Token Saver & Live Cost Meter:** Symbol-aware context windows, prompt-cache-friendly prefix layout, smart tool-output truncation, and background epoch compaction — with per-step and running cost display (`$0.00` for local runs; estimated/provider usage for cloud).
- **Privacy & Safety Built In:**
  - Zero analytics or telemetry.
  - API keys stay in OS Keychain / VS Code `SecretStorage` (never written to workspace files or logs).
  - Secret redaction runs before outbound cloud requests; `.env*`, keys, and `.git/` internals are blocked by default.
  - Untrusted workspaces disable writes, commands, git actions, and workspace overrides.

## Install

**VS Code / VSCodium / Antigravity extension (plus local Ollama setup on macOS / Linux):**

```bash
curl -fsSL https://codey.ratheefamily.com/install.sh | bash
```

Or install directly from the Marketplace CLI (Windows / macOS / Linux):

```bash
code --install-extension code-y.code-y
```

**Standalone Apple Silicon Mac app (`Code-Y.app`, verifies SHA-256 & clears quarantine):**

```bash
curl -fsSL https://codey.ratheefamily.com/install.sh | bash -s -- --app
```

## Quick Start

1. Press `Cmd+L` (macOS) or `Ctrl+L` (Windows / Linux) to open the **Code-Y** sidebar.
2. Choose **Local** (`Code-Y: Set up local models` to connect or set up Ollama) or **Cloud** (`Code-Y: Set API Key` to store your API key securely in OS Keychain).
3. Pick **Ask**, **Edit**, or **Agent (Beta)** and start coding.

## Standalone Mac App

Prefer a preconfigured Apple Silicon Mac bundle? Download **`Code-Y.dmg`** from [codey.ratheefamily.com](https://codey.ratheefamily.com) or [GitHub Releases](https://github.com/ayushrathie/Code-y/releases/latest).

## Local Development

```bash
cd extension
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](LICENSE)
