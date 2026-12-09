import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { buildDeviceModelPlan, detectDeviceHardware } from '../actions/hardwareProfile';
import { APP_BYLINE, APP_NAME, DEFAULT_LOCAL_MODEL } from '../brand';

export interface HomeRuntimeStatus {
  ollamaOnline: boolean;
  activeModel?: string;
}

export class HomeViewProvider {
  private panel?: vscode.WebviewPanel;

  constructor(private readonly getRuntimeStatus?: () => Promise<HomeRuntimeStatus>) {}

  get isOpen(): boolean {
    return Boolean(this.panel);
  }

  async show(): Promise<void> {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One, true);
      await this.pushRuntimeStatus();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'code-y.homeView',
      'Code-Y',
      { viewColumn: vscode.ViewColumn.One, preserveFocus: true },
      { enableScripts: true },
    );

    const status = await this.readStatusSafe();
    this.panel.webview.html = this.getHtml(status);
    this.panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case 'openFolder':
          await vscode.commands.executeCommand('workbench.action.files.openFolder');
          break;
        case 'newFolder':
          await vscode.commands.executeCommand('code-y.createFolder');
          break;
        case 'focusChat':
          await vscode.commands.executeCommand('code-y.chatView.focus');
          break;
        case 'setupModels':
          await vscode.commands.executeCommand('code-y.setupLocalModels');
          break;
        case 'startOllama':
          await vscode.commands.executeCommand('code-y.startOllama');
          await this.pushRuntimeStatus();
          break;
      }
    });

    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
  }

  private async readStatusSafe(): Promise<HomeRuntimeStatus> {
    if (!this.getRuntimeStatus) {
      return { ollamaOnline: false, activeModel: DEFAULT_LOCAL_MODEL };
    }
    try {
      return await this.getRuntimeStatus();
    } catch {
      return { ollamaOnline: false, activeModel: DEFAULT_LOCAL_MODEL };
    }
  }

  private async pushRuntimeStatus(): Promise<void> {
    if (!this.panel) return;
    const status = await this.readStatusSafe();
    void this.panel.webview.postMessage({
      type: 'runtimeStatus',
      ollamaOnline: status.ollamaOnline,
      activeModel: status.activeModel ?? DEFAULT_LOCAL_MODEL,
    });
  }

  private getHtml(status: HomeRuntimeStatus): string {
    const plan = buildDeviceModelPlan(detectDeviceHardware());
    const tierInfo = `${plan.tierLabel} · ${plan.spec.totalRamGb} GB RAM · ${plan.spec.freeDiskGb} GB free`;
    const nonce = crypto.randomBytes(16).toString('hex');
    const modelLabel = status.activeModel ?? DEFAULT_LOCAL_MODEL;
    const statusText = status.ollamaOnline
      ? `Ollama Active · ${modelLabel}`
      : 'Start Ollama (Local)';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    :root {
      color-scheme: dark;
    }
    * {
      box-sizing: border-box;
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background: #050705;
      color: #eef5eb;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: auto;
    }
    .stage {
      position: relative;
      width: min(760px, 92vw);
      padding: 32px;
      border-radius: 16px;
      background: rgba(10, 14, 10, 0.94);
      border: 1px solid rgba(102, 238, 0, 0.28);
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.72), 0 0 42px rgba(102, 238, 0, 0.08);
      animation: fadeUp 0.35s ease-out;
    }
    .hero-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand-lockup {
      display: flex;
      align-items: center;
      gap: 16px;
    }
    .emblem {
      width: 56px;
      height: 56px;
      border-radius: 14px;
      border: 1px solid rgba(102, 238, 0, 0.45);
      background: #080c07;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .title {
      margin: 0;
      font-size: 34px;
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.05;
      color: #66ee00;
    }
    .byline {
      margin: 4px 0 0 0;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: #8c9c86;
    }
    .runtime-pill {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 7px 14px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      border: 1px solid ${status.ollamaOnline ? 'rgba(102, 238, 0, 0.5)' : '#1d2b18'};
      background: ${status.ollamaOnline ? 'rgba(18, 36, 12, 0.92)' : '#0d130c'};
      color: ${status.ollamaOnline ? '#b4ff70' : '#eef5eb'};
      cursor: pointer;
    }
    .runtime-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: ${status.ollamaOnline ? '#66ee00' : '#8c9c86'};
      box-shadow: ${status.ollamaOnline ? '0 0 8px rgba(102, 238, 0, 0.9)' : 'none'};
    }
    .modes-grid {
      margin-top: 24px;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
    }
    @media (max-width: 620px) {
      .modes-grid {
        grid-template-columns: 1fr;
      }
    }
    .mode-card {
      padding: 14px;
      border-radius: 10px;
      background: #0e140c;
      border: 1px solid #192416;
      text-align: left;
      cursor: pointer;
      transition: border-color 0.15s ease, transform 0.12s ease;
    }
    .mode-card:hover {
      border-color: rgba(102, 238, 0, 0.5);
      transform: translateY(-1px);
    }
    .mode-card-title {
      font-size: 13px;
      font-weight: 700;
      color: #b4ff70;
    }
    .mode-card-desc {
      margin-top: 5px;
      font-size: 11.5px;
      color: #b8c7b3;
      line-height: 1.45;
    }
    .actions {
      margin-top: 22px;
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      align-items: center;
    }
    .action-btn {
      padding: 8px 16px;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid #1d2b18;
      background: #0e140c;
      color: #eef5eb;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .action-btn:hover {
      border-color: #66ee00;
    }
    .action-btn.primary {
      background: #66ee00;
      color: #000000;
      border-color: #66ee00;
    }
    .action-btn.primary:hover {
      box-shadow: 0 0 18px rgba(102, 238, 0, 0.45);
    }
    .meta-footer {
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid #192416;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 11px;
      color: #8c9c86;
    }
    .meta-highlight {
      color: #b4ff70;
    }
    @keyframes fadeUp {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }
  </style>
</head>
<body>
  <main class="stage">
    <div class="hero-top">
      <div class="brand-lockup">
        <div class="emblem" aria-hidden="true">
          <svg width="32" height="32" viewBox="0 0 36 36" fill="none">
            <path d="M9.5 9L18 18.8L26.5 9" stroke="#66EE00" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>
            <path d="M18 18.8V28" stroke="#B4FF70" stroke-width="3.4" stroke-linecap="round"/>
          </svg>
        </div>
        <div>
          <h1 class="title">${APP_NAME}</h1>
          <p class="byline">${APP_BYLINE}</p>
        </div>
      </div>
      <button id="runtimePillBtn" class="runtime-pill" type="button">
        <span id="runtimeDot" class="runtime-dot" aria-hidden="true"></span>
        <span id="runtimeLabel">${statusText}</span>
      </button>
    </div>

    <div class="modes-grid">
      <button id="modeAskCard" class="mode-card" type="button">
        <div class="mode-card-title">Ask · Cmd+L</div>
        <div class="mode-card-desc">Read-only answers &amp; explanations on your local codebase.</div>
      </button>
      <button id="modeEditCard" class="mode-card" type="button">
        <div class="mode-card-title">Edit · Cmd+K</div>
        <div class="mode-card-desc">Native inline &amp; multi-line diff previews before changes apply.</div>
      </button>
      <button id="modeAgentCard" class="mode-card" type="button">
        <div class="mode-card-title">Agent (Beta)</div>
        <div class="mode-card-desc">Guarded tool loop with spend caps, redaction &amp; 1-click Undo.</div>
      </button>
    </div>

    <div class="actions">
      <button id="openFolderBtn" class="action-btn primary" type="button">Open Folder</button>
      <button id="newFolderBtn" class="action-btn" type="button">New Folder</button>
      <button id="focusChatBtn" class="action-btn" type="button">Ask Code-Y</button>
      <button id="setupModelsBtn" class="action-btn" type="button">Set up local models</button>
    </div>

    <div class="meta-footer">
      <span class="meta-highlight">${tierInfo}</span>
      <span>Default: ${DEFAULT_LOCAL_MODEL} · Zero Telemetry</span>
    </div>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('openFolderBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'openFolder' }));
    document.getElementById('newFolderBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'newFolder' }));
    document.getElementById('focusChatBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'focusChat' }));
    document.getElementById('setupModelsBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'setupModels' }));
    document.getElementById('modeAskCard')?.addEventListener('click', () => vscode.postMessage({ type: 'focusChat' }));
    document.getElementById('modeEditCard')?.addEventListener('click', () => vscode.postMessage({ type: 'focusChat' }));
    document.getElementById('modeAgentCard')?.addEventListener('click', () => vscode.postMessage({ type: 'focusChat' }));
    document.getElementById('runtimePillBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'startOllama' }));
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (msg && msg.type === 'runtimeStatus') {
        const label = document.getElementById('runtimeLabel');
        const dot = document.getElementById('runtimeDot');
        if (label) {
          label.textContent = msg.ollamaOnline ? ('Ollama Active · ' + (msg.activeModel || '${DEFAULT_LOCAL_MODEL}')) : 'Start Ollama (Local)';
        }
        if (dot) {
          dot.style.background = msg.ollamaOnline ? '#66ee00' : '#8c9c86';
        }
      }
    });
  </script>
</body>
</html>`;
  }
}
