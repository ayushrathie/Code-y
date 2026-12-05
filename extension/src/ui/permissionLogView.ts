import * as vscode from 'vscode';
import { PermissionAuditEntry, PermissionAuditLog } from '../tools/auditLog';

export class PermissionLogViewProvider {
  private panel?: vscode.WebviewPanel;

  constructor(private readonly auditLog: PermissionAuditLog) {}

  async show(): Promise<void> {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      await this.pushEntries();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'code-y.permissionLogView',
      'Code-Y: Permission Audit Log',
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    this.panel.webview.html = this.getHtml();
    this.panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      if (msg.type === 'ready' || msg.type === 'refresh') {
        await this.pushEntries();
      }
    });
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
  }

  async refreshIfOpen(): Promise<void> {
    if (this.panel) {
      await this.pushEntries();
    }
  }

  private async pushEntries(): Promise<void> {
    const entries: PermissionAuditEntry[] = await this.auditLog.listEntries();
    void this.panel?.webview.postMessage({ type: 'entries', entries });
  }

  private getHtml(): string {
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { font-family: var(--vscode-font-family); color: #eef5eb; background: #000000; padding: 16px; }
    h2 { margin-top: 0; font-size: 16px; color: #66ee00; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; background: #080b07; border: 1px solid #192416; }
    th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #192416; }
    th { color: #8c9c86; }
    .decision { font-weight: 600; }
    .blocked, .rejected { color: #ff5f6d; }
    .approved, .auto { color: #66ee00; }
  </style>
</head>
<body>
  <h2>Code-Y Permission Audit Log</h2>
  <table>
    <thead>
      <tr><th>Time</th><th>Tool</th><th>Target</th><th>Mode</th><th>Decision</th><th>Bytes</th></tr>
    </thead>
    <tbody id="rows"></tbody>
  </table>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const tbody = document.getElementById('rows');
    window.addEventListener('message', (ev) => {
      if (ev.data.type !== 'entries') return;
      tbody.innerHTML = '';
      for (const e of ev.data.entries || []) {
        const tr = document.createElement('tr');
        const td = (txt, cls) => {
          const el = document.createElement('td');
          el.textContent = txt;
          if (cls) el.className = cls;
          return el;
        };
        tr.append(
          td(new Date(e.timestamp).toLocaleTimeString()),
          td(e.tool),
          td(e.target + (e.note ? ' — ' + e.note : '')),
          td(e.mode),
          td(e.decision, 'decision ' + e.decision),
          td(String(e.resultSizeBytes))
        );
        tbody.appendChild(tr);
      }
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
