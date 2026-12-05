import * as vscode from 'vscode';
import { applySearchReplaceBlocks } from '../edits/matcher';
import { parseModelResponse } from '../edits/parser';
import { OllamaProvider } from '../providers/ollamaProvider';

interface BenchmarkPrompt {
  name: string;
  docText: string;
  prompt: string;
}

const BENCHMARK_PROMPTS: BenchmarkPrompt[] = [
  {
    name: 'Comment above line',
    docText: 'export function double(n: number): number {\n  return n * 2;\n}\n',
    prompt:
      'File: demo.ts\n```ts\nexport function double(n: number): number {\n  return n * 2;\n}\n```\n\nTask:\nAdd a short comment above export function double.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
  },
  {
    name: 'Guard zero division',
    docText: 'export function divide(a: number, b: number): number {\n  return a / b;\n}\n',
    prompt:
      'File: math.ts\n```ts\nexport function divide(a: number, b: number): number {\n  return a / b;\n}\n```\n\nTask:\nThrow an Error if b === 0 before dividing.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
  },
  {
    name: 'Rename variable',
    docText: 'const x = [1, 2, 3];\nconst total = x.reduce((a, b) => a + b, 0);\nconsole.log(total);\n',
    prompt:
      'File: sum.ts\n```ts\nconst x = [1, 2, 3];\nconst total = x.reduce((a, b) => a + b, 0);\nconsole.log(total);\n```\n\nTask:\nRename x to numbers.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
  },
];

export interface ModelBenchmarkRow {
  model: string;
  avgTokPerSec: number;
  avgTtftMs: number;
  editsApplied: number;
  totalPrompts: number;
}

export async function runOllamaBenchmarks(
  ollama: OllamaProvider,
): Promise<void> {
  let models;
  try {
    models = await ollama.listModels();
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Code-Y Benchmark failed: ${err instanceof Error ? err.message : 'Ollama is unreachable'}`,
    );
    return;
  }

  if (models.length === 0) {
    void vscode.window.showWarningMessage('No non-embedding Ollama models found to benchmark.');
    return;
  }

  const rows: ModelBenchmarkRow[] = [];

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Code-Y: Benchmarking Ollama models',
      cancellable: true,
    },
    async (progress, token) => {
      const abort = new AbortController();
      token.onCancellationRequested(() => abort.abort());

      for (let mIdx = 0; mIdx < models.length; mIdx++) {
        if (token.isCancellationRequested) {
          break;
        }
        const model = models[mIdx].id;
        let tpsSum = 0;
        let tpsCount = 0;
        let ttftSum = 0;
        let ttftCount = 0;
        let appliedCount = 0;

        for (let pIdx = 0; pIdx < BENCHMARK_PROMPTS.length; pIdx++) {
          if (token.isCancellationRequested) {
            break;
          }
          const bp = BENCHMARK_PROMPTS[pIdx];
          progress.report({
            message: `${model} (${pIdx + 1}/${BENCHMARK_PROMPTS.length}: ${bp.name})`,
          });

          let reply = '';
          for await (const ev of ollama.stream(
            [
              { role: 'system', content: 'You are a terse coding assistant. Output ONLY SEARCH/REPLACE blocks.' },
              { role: 'user', content: bp.prompt },
            ],
            { model, numCtx: 4096, numPredict: 300, temperature: 0.2, signal: abort.signal },
          )) {
            if (ev.type === 'delta') {
              reply += ev.text;
            } else if (ev.type === 'done') {
              if (ev.tokensPerSec !== undefined) {
                tpsSum += ev.tokensPerSec;
                tpsCount++;
              }
              if (ev.ttftMs !== undefined) {
                ttftSum += ev.ttftMs;
                ttftCount++;
              }
            }
          }

          const parsed = parseModelResponse(reply);
          if (parsed.editBlocks.length > 0) {
            const check = applySearchReplaceBlocks(bp.docText, parsed.editBlocks);
            if (check.ok) {
              appliedCount++;
            }
          }
        }

        // Unload model before benchmarking the next one on 16 GB RAM
        await ollama.unloadModel(model).catch(() => {});

        rows.push({
          model,
          avgTokPerSec: tpsCount > 0 ? Number((tpsSum / tpsCount).toFixed(1)) : 0,
          avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0,
          editsApplied: appliedCount,
          totalPrompts: BENCHMARK_PROMPTS.length,
        });
      }
    },
  );

  if (rows.length === 0) {
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    'code-y.benchmarkResults',
    'Code-Y: Model Benchmark Results',
    vscode.ViewColumn.Beside,
    { enableScripts: true },
  );

  const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  panel.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
    if (msg.type === 'setFast' && typeof msg.model === 'string') {
      await vscode.workspace.getConfiguration('code-y').update('models.fast', msg.model, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`Set fast tier model to ${msg.model}`);
    } else if (msg.type === 'setQuality' && typeof msg.model === 'string') {
      await vscode.workspace.getConfiguration('code-y').update('models.quality', msg.model, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`Set quality tier model to ${msg.model}`);
    }
  });

  const rowsJson = JSON.stringify(rows);
  panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    body { font-family: var(--vscode-font-family); color: #eef5eb; background: #000000; padding: 16px; }
    h2 { margin-top: 0; font-size: 16px; color: #66ee00; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 12.5px; background: #080b07; border: 1px solid #192416; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid #192416; }
    th { color: #8c9c86; }
    button { padding: 4px 9px; margin-right: 4px; background: #66ee00; color: #000000; font-weight: 600; border: none; border-radius: 4px; cursor: pointer; }
  </style>
</head>
<body>
  <h2>Code-Y Local Model Benchmark (3 fixed edit prompts)</h2>
  <table>
    <thead><tr><th>Model</th><th>Avg tok/s</th><th>Avg TTFT</th><th>Edits Applied</th><th>Assign Tier</th></tr></thead>
    <tbody id="body"></tbody>
  </table>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const rows = ${rowsJson};
    const tbody = document.getElementById('body');
    for (const r of rows) {
      const tr = document.createElement('tr');
      const td = (t) => { const el = document.createElement('td'); el.textContent = t; return el; };
      const act = document.createElement('td');
      const b1 = document.createElement('button');
      b1.textContent = 'Use as Fast';
      b1.onclick = () => vscode.postMessage({ type: 'setFast', model: r.model });
      const b2 = document.createElement('button');
      b2.textContent = 'Use as Quality';
      b2.onclick = () => vscode.postMessage({ type: 'setQuality', model: r.model });
      act.append(b1, b2);
      tr.append(td(r.model), td(r.avgTokPerSec + ' tok/s'), td(r.avgTtftMs + ' ms'), td(r.editsApplied + '/' + r.totalPrompts), act);
      tbody.appendChild(tr);
    }
  </script>
</body>
</html>`;
}
