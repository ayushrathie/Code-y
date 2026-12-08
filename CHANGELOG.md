# Changelog

## [0.2.1] - 2026-12-09

### Fixed
- Prevented `Agent (Beta)` mode from falling back to `SEARCH_REPLACE_JSON_SCHEMA` when tools are disabled.
- Excluded suggestion, inspection, and review questions (`suggest`, `check out`, `recommend`, `audit`) from forced edit-schema mode.
- Floored Agent mode `numPredict` to the configured `performance.numPredict` limit so local models do not truncate mid-tool-call.

## [0.2.0] - 2026-12-07

### Added
- Standalone Apple Silicon macOS disk image (`Code-Y.dmg` and `Code-Y.dmg.sha256`) built on VSCodium (`arm64`, Open VSX) with Code-Y preinstalled.
- Optional Apple Developer ID signing (Hardened Runtime), notarization, and stapling support in `packaging/build-mac.sh` and `.github/workflows/release.yml`.
- No-terminal GUI first-run flow (`Code-Y: Set up local models`) that detects Ollama, offers Homebrew installation or download link, starts the local server, and pulls `qwen2.5-coder:7b` with live progress reporting.
- Calm, plain documentation website (`docs/index.html`) prioritizing direct `.dmg` download and keeping `docs/install.sh` as a secondary VS Code extension option.
- Opt-in **Agent (Beta)** chat mode (`Ask`, `Edit`, `Agent (Beta)`) with live plan checklist, step/token/time/cost caps, workspace file checkpoints and one-click undo, approval-gated project test verification, and `ask_user` prompts.
- Token Saver optimizations: structured edit grammar, context planner & symbol-aware windows, prompt caching telemetry, output truncation, and background epoch history compaction.

### Changed
- Standardized default local Ollama model to `qwen2.5-coder:7b` across extension settings, `docs/install.sh`, `README.md`, and the welcome screen.
- Consolidated app byline to `By Ayush Rathee` across extension views, webview empty state, `package.json`, and documentation.
- Hardened `.github/workflows/release.yml` with pinned action commit SHAs, tag/version parity checks, `npm audit`, and `macos-14` DMG artifact builds.
- Release security hardening across extension settings scope, untrusted workspace restrictions, path/symlink/command safety, Keychain token handling, prompt-injection boundaries, and local data `0o600` permissions.

## [0.1.0] - 2026-12-05

- Initial public release of the Code-Y VS Code extension (`code-y.vsix`), installer script, and standalone macOS bundle.
