import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { buildDeviceModelPlan, detectDeviceHardware } from '../actions/hardwareProfile';
import { APP_BYLINE, APP_NAME, DEFAULT_LOCAL_MODEL } from '../brand';

export class HomeViewProvider {
  private panel?: vscode.WebviewPanel;

  get isOpen(): boolean {
    return Boolean(this.panel);
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One, true);
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'code-y.homeView',
      'Code-Y',
      { viewColumn: vscode.ViewColumn.One, preserveFocus: true },
      { enableScripts: true },
    );

    this.panel.webview.html = this.getHtml();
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
      }
    });

    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
  }

  private getHtml(): string {
    const plan = buildDeviceModelPlan(detectDeviceHardware());
    const tierInfo = `${plan.tierLabel} · ${plan.spec.totalRamGb} GB RAM · ${plan.spec.freeDiskGb} GB free`;
    const nonce = crypto.randomBytes(16).toString('hex');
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
      background: #000000;
      color: #ffffff;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .stage {
      position: relative;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding: 40px 28px;
      animation: fadeUp 0.55s ease-out;
    }
    .aura {
      position: absolute;
      width: 340px;
      height: 340px;
      top: 50%;
      left: 50%;
      transform: translate(-50%, -58%);
      border-radius: 50%;
      background: radial-gradient(circle, rgba(102, 238, 0, 0.17) 0%, rgba(102, 238, 0, 0.04) 45%, rgba(0, 0, 0, 0) 72%);
      pointer-events: none;
      filter: blur(8px);
    }
    .emblem {
      width: 68px;
      height: 68px;
      border-radius: 18px;
      border: 1px solid rgba(102, 238, 0, 0.48);
      background: linear-gradient(145deg, #090e07 0%, #020302 100%);
      box-shadow: 0 0 28px rgba(102, 238, 0, 0.22), inset 0 0 14px rgba(102, 238, 0, 0.08);
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 24px;
    }
    .title {
      margin: 0;
      font-size: clamp(40px, 6vw, 62px);
      font-weight: 800;
      letter-spacing: -0.025em;
      line-height: 1.05;
      background: linear-gradient(90deg, #66ee00 0%, #ccff99 35%, #66ee00 68%, #9dff3b 100%);
      background-size: 220% auto;
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
      text-shadow: 0 0 32px rgba(102, 238, 0, 0.26);
      animation: sparkleSheen 5.5s linear infinite;
    }
    .byline {
      margin: 12px 0 0 0;
      font-size: 16px;
      font-weight: 500;
      letter-spacing: 0.14em;
      text-transform: uppercase;
      color: #ffffff;
    }
    .actions {
      margin-top: 34px;
      display: flex;
      gap: 10px;
      flex-wrap: wrap;
      justify-content: center;
    }
    button {
      padding: 8px 16px;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid #1d2b18;
      background: #080c07;
      color: #eef5eb;
      transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.12s ease;
    }
    button:hover {
      border-color: #66ee00;
      box-shadow: 0 0 14px rgba(102, 238, 0, 0.22);
      transform: translateY(-1px);
    }
    button.primary {
      background: #66ee00;
      color: #000000;
      border-color: #66ee00;
    }
    button.primary:hover {
      box-shadow: 0 0 18px rgba(102, 238, 0, 0.48);
    }
    .hints {
      margin-top: 22px;
      font-size: 11.5px;
      color: #70806b;
      letter-spacing: 0.02em;
    }
    .hints span {
      color: #b4ff70;
    }
    @keyframes sparkleSheen {
      0% { background-position: 0% center; }
      100% { background-position: 220% center; }
    }
    @keyframes fadeUp {
      from { opacity: 0; transform: translateY(8px); }
      to { opacity: 1; transform: translateY(0); }
    }
  </style>
</head>
<body>
  <main class="stage">
    <div class="aura"></div>
    <div class="emblem" aria-hidden="true">
      <svg width="36" height="36" viewBox="0 0 36 36" fill="none">
        <path d="M9.5 9L18 18.8L26.5 9" stroke="#66EE00" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>
        <path d="M18 18.8V28" stroke="#B4FF70" stroke-width="3.4" stroke-linecap="round"/>
      </svg>
    </div>
    <h1 class="title">${APP_NAME}</h1>
    <p class="byline">${APP_BYLINE}</p>
    <div class="actions">
      <button id="openFolderBtn" class="primary" type="button">Open Folder</button>
      <button id="newFolderBtn" type="button">New Folder</button>
      <button id="focusChatBtn" type="button">Ask Code-Y</button>
      <button id="setupModelsBtn" type="button">Set up local models</button>
    </div>
    <div class="hints">
      <span>${tierInfo} · Default model: ${DEFAULT_LOCAL_MODEL}</span><br><br>
      <span>Cmd+L</span> Toggle Chat · <span>Cmd+K</span> Inline Edit · <span>Ctrl/Cmd+V</span> Paste Prompt
    </div>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById('openFolderBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'openFolder' }));
    document.getElementById('newFolderBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'newFolder' }));
    document.getElementById('focusChatBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'focusChat' }));
    document.getElementById('setupModelsBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'setupModels' }));
  </script>
</body>
</html>`;
  }
}
