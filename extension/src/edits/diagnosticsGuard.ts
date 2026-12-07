import * as vscode from 'vscode';
import { findNewDiagnosticErrors } from './editGrammar';

export { findNewDiagnosticErrors } from './editGrammar';

export function readUriErrorMessages(uri: vscode.Uri): string[] {
  return vscode.languages
    .getDiagnostics(uri)
    .filter((d) => d.severity === vscode.DiagnosticSeverity.Error)
    .map((d) => d.message);
}

/**
 * Waits briefly for language-server/tsc diagnostics after an edit and reverts the file
 * automatically if any new error diagnostic appears.
 */
export async function revertIfNewDiagnostics(params: {
  targetUri: vscode.Uri;
  originalText: string;
  beforeErrors: string[];
  settleMs?: number;
}): Promise<{ reverted: boolean; newErrors: string[] }> {
  const settleMs = params.settleMs ?? 450;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        sub.dispose();
        clearTimeout(timer);
        resolve();
      }
    };
    const sub = vscode.languages.onDidChangeDiagnostics((e) => {
      if (e.uris.some((u) => u.toString() === params.targetUri.toString())) {
        // Allow quick trailing debounce for multi-pass TS diagnostics
        setTimeout(finish, 80);
      }
    });
    const timer = setTimeout(finish, settleMs);
  });

  const afterErrors = readUriErrorMessages(params.targetUri);
  const newErrors = findNewDiagnosticErrors(params.beforeErrors, afterErrors);
  if (newErrors.length === 0) {
    return { reverted: false, newErrors: [] };
  }

  const doc = await vscode.workspace.openTextDocument(params.targetUri);
  const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
  const revertEdit = new vscode.WorkspaceEdit();
  revertEdit.replace(params.targetUri, fullRange, params.originalText);
  await vscode.workspace.applyEdit(revertEdit);
  return { reverted: true, newErrors };
}
