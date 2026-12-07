import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { DEFAULT_LOCAL_MODEL } from '../brand';
import { LlamaServerProvider } from '../providers/llamaServerProvider';
import { OllamaProvider } from '../providers/ollamaProvider';
import {
  BENCHMARK_PROMPTS,
  ModelBenchmarkRow,
  runFairBenchmarkSuite,
} from './benchmarkCore';

export { BENCHMARK_PROMPTS, computeMedian, ModelBenchmarkRow } from './benchmarkCore';

export async function runOllamaBenchmarks(
  ollama: OllamaProvider,
  llamaServer?: LlamaServerProvider,
): Promise<void> {
  let ollamaModels: Array<{ id: string }> = [];
  try {
    ollamaModels = await ollama.listModels();
  } catch {
    ollamaModels = [];
  }

  let llamaAvailable = false;
  if (llamaServer) {
    const models = await llamaServer.listModels().catch(() => []);
    llamaAvailable = models.length > 0;
  }

  if (ollamaModels.length === 0 && !llamaAvailable) {
    void vscode.window.showWarningMessage(
      'No Ollama models or configured llama-server GGUF model found to benchmark.',
    );
    return;
  }

  const targetOllamaModel =
    ollamaModels.find((m) => m.id === DEFAULT_LOCAL_MODEL)?.id ?? ollamaModels[0]?.id;

  const rows: ModelBenchmarkRow[] = [];

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Code-Y: Fair Benchmark (${BENCHMARK_PROMPTS.length} prompts, 5 repeats + warmup)`,
      cancellable: true,
    },
    async (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());

      const suiteRows = await runFairBenchmarkSuite({
        ollama: targetOllamaModel ? ollama : undefined,
        ollamaModel: targetOllamaModel,
        includeOllamaJsonSchema: Boolean(targetOllamaModel),
        llamaServer: llamaAvailable ? llamaServer : undefined,
        llamaModelLabel: targetOllamaModel || DEFAULT_LOCAL_MODEL,
        includeLlamaGbnf: llamaAvailable,
        repeats: 5,
        cooldownMs: 1500,
        signal: abort.signal,
        onProgress: (message) => progress.report({ message }),
      });
      rows.push(...suiteRows);
    },
  );

  if (rows.length === 0) {
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'code-y.benchmarkResults',
    'Code-Y: Local Engine Benchmark',
    vscode.ViewColumn.Beside,
    { enableScripts: true, localResourceRoots: [] },
  );

  const nonce = crypto.randomBytes(16).toString('hex');
  panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
    if (msg.type === 'ready') {
      void panel.webview.postMessage({ type: 'rows', rows });
      return;
    }
    if (msg.type === 'setFast' && typeof msg.model === 'string') {
      await vscode.workspace.getConfiguration('code-y').update('models.fast', msg.model, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`Set small-task model to ${msg.model}`);
    } else if (msg.type === 'setQuality' && typeof msg.model === 'string') {
      await vscode.workspace.getConfiguration('code-y').update('models.quality', msg.model, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`Set quality tier model to ${msg.model}`);
    }
  });

  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { font-family: var(--vscode-font-family); color: #eef5eb; background: #000000; padding: 16px; }
    h2 { margin-top: 0; font-size: 16px; color: #66ee00; }
    p.meta { font-size: 12px; color: #8c9c86; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 12.5px; background: #080b07; border: 1px solid #192416; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid #192416; }
    th { color: #8c9c86; }
    button { padding: 4px 9px; margin-right: 4px; background: #66ee00; color: #000000; font-weight: 600; border: none; border-radius: 4px; cursor: pointer; }
  </style>
</head>
<body>
  <h2>Code-Y Benchmark (${BENCHMARK_PROMPTS.length} edit prompts · median of 5 repeats)</h2>
  <p class="meta">ctx=4096 · temp=0.2 · warm-up discarded · alternating runs with cooldown</p>
  <table>
    <thead><tr><th>Engine / Mode</th><th>Median tok/s</th><th>Median TTFT</th><th>Applied</th><th>Applied + Correct</th><th>Peak RSS</th><th>Assign</th></tr></thead>
    <tbody id="body"></tbody>
  </table>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const tbody = document.getElementById('body');
    const td = (t) => { const el = document.createElement('td'); el.textContent = t; return el; };
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'rows' || !Array.isArray(msg.rows)) return;
      tbody.innerHTML = '';
      for (const r of msg.rows) {
        const tr = document.createElement('tr');
        const act = document.createElement('td');
        if (r.provider === 'ollama') {
          const b1 = document.createElement('button');
          b1.textContent = 'Use for Small Tasks';
          b1.onclick = () => vscode.postMessage({ type: 'setFast', model: r.model });
          const b2 = document.createElement('button');
          b2.textContent = 'Use as Quality';
          b2.onclick = () => vscode.postMessage({ type: 'setQuality', model: r.model });
          act.append(b1, b2);
        } else {
          act.textContent = 'experimental';
        }
        tr.append(
          td(r.label),
          td(r.medianTokPerSec + ' tok/s'),
          td(r.medianTtftMs + ' ms'),
          td(r.editsApplied + '/' + r.totalPrompts),
          td(r.editsCorrect + '/' + r.totalPrompts),
          td(r.peakMemoryMb + ' MB'),
          act,
        );
        tbody.appendChild(tr);
      }
    });
    vscode.postMessage({ type: 'ready' });
  </script>
</body>
</html>`;
}
