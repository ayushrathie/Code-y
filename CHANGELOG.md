# Changelog

## [0.2.7] - 2026-12-13

### Fixed & Changed
- **Ollama JSON-schema Agent tool calls:** Constrained local Agent tool calls via `AGENT_TOOL_CALL_JSON_SCHEMA` (`tool` enum + `edits: [{search, replace}]` array for `edit_file`, matching Edit mode) while keeping tolerant fenced text fallback and retry-once behavior — eliminating unescaped-quote and extra-brace parse failures on 7B local models (`0%` malformed calls in 12-task sequence testing).
- **Fixed local `num_ctx` & calibrated budgeting:** Standardized all local requests (`Ask`, `Edit`, `Agent`, optional journal summaries) on one fixed `num_ctx` (`6144` default) to preserve Ollama KV caches without mid-session `llama-server` reloads, calibrated pre-flight token estimation from `prompt_eval_count` (including tool schemas), added ordered middle-trimming that protects system rules/task/protocol footers, and added `CONTEXT_OVERFLOW` retry.
- **Token-cap overshoot guard & loop control:** Reconciled default Agent token cap at `50,000` across settings/docs and checked predicted step tokens *before* each model call so runs cannot overshoot caps; added run-wide read caching, repeat-tool loop detection with clean stop summaries + Undo, deterministic metadata journal entries (`code-y.journal.modelSummaries` opt-in when idle), Edit-only `expectEdit`, mode-sanitized history, and a `"New chat with a summary"` banner on high context usage (`>= 75%`).

## [0.2.6] - 2026-12-10

### Changed
- Decluttered the Chat sidebar with a minimal 1-row topbar (`CODE-Y`, live runtime pill, `+`, `⚙`), segmented `Ask` / `Edit` / `Agent (Beta)` tabs, a 2-item composer footer (`Auto/Local/Cloud` pill + `>_` / `↑`), and a collapsible Quick Settings popover.
- Upgraded the Home / macOS app (`Code-Y.app`) welcome tab into the Obsidian hero card with live Ollama reachability (`Ollama Active` / `Start Ollama`), interactive mode cards, and quick setup actions.

### Added & Fixed
- Added inline **Edit Prompt** (`Edit` -> `Save & Run` / `Cancel`) to rewind and re-run from any prior user prompt, plus `ArrowUp` recall in empty composer and starter chips in empty chat.
- Fixed duplicate in-flight user prompt injection in `WorkspaceChatHistory` (`toPromptHistoryExcluding`) and expanded multi-turn continuity to the last 10 messages (5 turns) with persisted mode/status pills and `[Result: ...]` edit outcome memory.

## [0.2.5] - 2026-12-10

### Fixed
- Fixed Agent mode appearing frozen after editing a file: emit immediate `Step N/...` status & `agentMeter` updates when starting step 2+, skip `npm test` verification prompts when only static HTML/CSS/docs/assets were touched, and post visible `Applied edit` activity entries after `auto-edit`.
- Hardened `applyWithLiveVisualization` to perform a single atomic replace for edits larger than 25 lines and always clear active editor decorations in `finally`.
- Kept Agent `numCtx` capped at `6144` by default (instead of auto-bumping to `12288`) with `160`-line / `6,500`-char read chunks so 16 GB MacBook Airs avoid SSD swap slowdowns.
- Formatted `SEARCH/REPLACE` blocks into clean Markdown `diff` blocks in the chat view and prevented blank assistant cards when tool steps finish without extra prose.

## [0.2.4] - 2026-12-10

### Fixed
- Preserved Ollama KV-cache prefixes across Agent steps whenever prompts fit `numCtx` (`8192–12288` upfront), compacting older tool outputs only on overflow so multi-step local runs no longer re-prefill from scratch.
- Deduplicated identical repeat `read_file`, `list_files`, and `search_text` calls inside an Agent run (`seenReadCallsInRun`) and raised `read_file` chunk limits (`220` lines / `9,000` chars).
- Switched oversized mentioned-file context previews to numbered head + tail slices so HTML/CSS/code files show both headers and body immediately on Step 1.

## [0.2.3] - 2026-12-10

### Fixed
- Prevented Ollama cold model load and multi-kilotoken prompt prefill from hitting the 15s connect timeout (`OllamaProvider` now waits up to `firstTokenTimeoutMs` for HTTP response headers while keeping fast `ECONNREFUSED` detection and honoring explicit `connectTimeoutMs` overrides).
- Stopped Agent mode from reading placeholder `src/index.ts` or calling `ask_user` before read-only `read_file`, `list_files`, and `search_text` calls.
- Allocated Agent `numCtx` upfront (`6144–8192`) to avoid mid-run KV-cache reallocations and tightened `read_file` chunk sizing (`120` lines / `5,000` chars with continuation hints) and `run_command` timeout (`45s`).
- Improved `classifyTaskKind` for inspection/advisory prompts (`check out`, `suggest`, `audit`, questions without edit verbs), added natural-language workspace file matching without requiring `@`, and cleaned up JSON-schema Edit streaming display.
- Added safe unregistered-setting fallback in `updateGlobalConfig` so switching modes never throws `Unable to write to User Settings because code-y.chat.mode is not a registered configuration`.

## [0.2.2] - 2026-12-10

### Fixed
- Eliminated stuck spinners and hanging chat runs across Ask, Edit, and Agent (Beta) modes with explicit connect, first-token, and idle stream watchdogs plus guaranteed single terminal state cleanup (`done`, `stopped`, `cap_reached`, `error`, or `timed_out`).
- Added an interactive **Retry** banner for failed/timed-out prompts, prevented background compaction during active foreground requests, and ensured Ask mode never receives forced edit JSON schemas.
- Added prompt-vs-`num_ctx` preflight trimming, approval/question timeouts with clean Stop cancellation, malformed tool-call recovery in Agent mode, and preferred `7b > 3b > 1.5b` default local model ordering.
- Fixed null-safe `Send` button disable handling and sticky prompt bar dismissal in the webview.

### Changed
- Prepared VS Code Marketplace & Open VSX metadata (`extension/package.json`, `extension/README.md`, `extension/.vscodeignore`) and broadened website/installer docs for cross-platform VS Code (`macOS`, `Windows`, `Linux`) in addition to the standalone Apple Silicon Mac bundle.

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
