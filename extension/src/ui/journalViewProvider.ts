import * as vscode from 'vscode';
import { JournalEntry, TaskJournal } from '../storage/taskJournal';

export class JournalViewProvider {
  private panel?: vscode.WebviewPanel;

  constructor(private readonly journal: TaskJournal) {}

  async show(): Promise<void> {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      await this.pushEntries();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'code-y.journalView',
      'Code-Y: Task Journal',
      vscode.ViewColumn.Beside,
      { enableScripts: true },
    );

    this.panel.webview.html = this.getHtml(this.panel.webview);

    this.panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case 'ready': {
          await this.pushEntries();
          break;
        }
        case 'update': {
          const id = String(msg.id ?? '');
          const summary = String(msg.summary ?? '');
          if (id && summary.trim()) {
            await this.journal.updateSummary(id, summary);
            await this.pushEntries();
          }
          break;
        }
        case 'delete': {
          const id = String(msg.id ?? '');
          if (id) {
            await this.journal.deleteEntry(id);
            await this.pushEntries();
          }
          break;
        }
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
    const entries: JournalEntry[] = await this.journal.listEntries();
    void this.panel?.webview.postMessage({ type: 'entries', entries });
  }

  private getHtml(webview: vscode.Webview): string {
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { font-family: var(--vscode-font-family); color: #eef5eb; background: #000000; padding: 16px; }
    h2 { margin-top: 0; font-size: 16px; color: #66ee00; }
    .sub { color: #8c9c86; font-size: 12px; margin-bottom: 14px; }
    .entry { border: 1px solid #192416; background: #080b07; border-radius: 6px; padding: 10px; margin-bottom: 10px; display: flex; flex-direction: column; gap: 6px; }
    .meta { font-size: 11px; color: #8c9c86; display: flex; justify-content: space-between; gap: 8px; }
    .row { display: flex; gap: 6px; align-items: center; }
    input { flex: 1; padding: 5px 8px; background: #0e140c; color: #eef5eb; border: 1px solid #192416; border-radius: 4px; }
    input:focus { outline: none; border-color: #66ee00; }
    button { padding: 5px 10px; background: #66ee00; color: #000000; font-weight: 600; border: none; border-radius: 4px; cursor: pointer; }
    button.danger { background: rgba(255, 95, 109, 0.16); color: #ff5f6d; border: 1px solid rgba(255, 95, 109, 0.4); }
  </style>
</head>
<body>
  <h2>Code-Y Task Journal</h2>
  <div class="sub">Stored locally on this device. Secret-like values are stripped automatically.</div>
  <div id="list">Loading...</div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const listEl = document.getElementById('list');

    function render(entries) {
      listEl.innerHTML = '';
      if (!entries.length) {
        listEl.textContent = 'No journal entries yet.';
        return;
      }
      for (const e of entries) {
        const card = document.createElement('div');
        card.className = 'entry';

        const meta = document.createElement('div');
        meta.className = 'meta';
        meta.textContent = new Date(e.timestamp).toLocaleString() + ' · ' + e.route + ' · ' + e.outcome + (e.filesTouched.length ? ' · ' + e.filesTouched.join(', ') : '');

        const row = document.createElement('div');
        row.className = 'row';

        const input = document.createElement('input');
        input.value = e.summary;

        const saveBtn = document.createElement('button');
        saveBtn.textContent = 'Save';
        saveBtn.onclick = () => vscode.postMessage({ type: 'update', id: e.id, summary: input.value });

        const delBtn = document.createElement('button');
        delBtn.className = 'danger';
        delBtn.textContent = 'Delete';
        delBtn.onclick = () => vscode.postMessage({ type: 'delete', id: e.id });

        row.append(input, saveBtn, delBtn);
        card.append(meta, row);
        listEl.appendChild(card);
      }
    }

    window.addEventListener('message', (ev) => {
      if (ev.data.type === 'entries') {
        render(ev.data.entries || []);
      }
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
  }
}
