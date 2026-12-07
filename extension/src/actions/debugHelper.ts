import * as vscode from 'vscode';
import { stripSecrets } from '../storage/sanitizer';

export interface CapturedTerminalFailure {
  commandLine?: string;
  exitCode?: number;
  output: string;
  capturedAt: number;
}

/**
 * Extracts a concise block around the active cursor representing the enclosing function
 * (or ~40 lines surrounding the cursor if no symbol range is available).
 */
export async function getRelevantFunctionSnippet(
  editor: vscode.TextEditor,
): Promise<string> {
  const doc = editor.document;
  const cursor = editor.selection.active;

  try {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      'vscode.executeDocumentSymbolProvider',
      doc.uri,
    );
    if (symbols && symbols.length > 0) {
      const match = findInnermostSymbol(symbols, cursor);
      if (match) {
        return doc.getText(match.range);
      }
    }
  } catch {
    // Fallback to line slice below
  }

  const start = Math.max(0, cursor.line - 20);
  const end = Math.min(doc.lineCount - 1, cursor.line + 20);
  return doc.getText(new vscode.Range(start, 0, end, doc.lineAt(end).text.length));
}

function findInnermostSymbol(
  symbols: vscode.DocumentSymbol[],
  pos: vscode.Position,
): vscode.DocumentSymbol | undefined {
  for (const sym of symbols) {
    if (sym.range.contains(pos)) {
      const child = findInnermostSymbol(sym.children, pos);
      return child ?? sym;
    }
  }
  return undefined;
}

export class TerminalFailureTracker implements vscode.Disposable {
  private lastFailure?: CapturedTerminalFailure;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    // Terminal shell execution API is available in VS Code 1.93+.
    const win = vscode.window as unknown as {
      onDidEndTerminalShellExecution?: (
        listener: (e: {
          execution: { commandLine?: { value?: string }; read: () => AsyncIterable<string> };
          exitCode?: number;
        }) => void,
      ) => vscode.Disposable;
    };

    if (typeof win.onDidEndTerminalShellExecution === 'function') {
      this.disposables.push(
        win.onDidEndTerminalShellExecution(async (event) => {
          if (event.exitCode !== undefined && event.exitCode !== 0) {
            let collected = '';
            try {
              for await (const chunk of event.execution.read()) {
                collected += chunk;
                if (collected.length > 8000) {
                  collected = collected.slice(-8000);
                }
              }
            } catch {
              // Ignore stream read errors
            }
            this.lastFailure = {
              commandLine: event.execution.commandLine?.value
                ? stripSecrets(event.execution.commandLine.value)
                : undefined,
              exitCode: event.exitCode,
              output: stripSecrets(collected.trim()),
              capturedAt: Date.now(),
            };
          }
        }),
      );
    }
  }

  getLastFailure(): CapturedTerminalFailure | undefined {
    return this.lastFailure;
  }

  dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
