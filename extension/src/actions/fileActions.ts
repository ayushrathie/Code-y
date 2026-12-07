import * as path from 'path';
import * as vscode from 'vscode';
import { resolveSafeWorkspacePath } from './pathSafety';

export { resolveSafeWorkspacePath } from './pathSafety';

export async function confirmAndCreateFile(
  relativePath: string,
  content: string,
): Promise<boolean> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage('File creation is disabled in untrusted workspaces.');
    return false;
  }

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage('Open a workspace folder before creating a file.');
    return false;
  }

  const targetFsPath = resolveSafeWorkspacePath(folder.uri.fsPath, relativePath);
  if (!targetFsPath) {
    void vscode.window.showErrorMessage(`Refusing unsafe or protected file path: ${relativePath}`);
    return false;
  }

  const targetUri = vscode.Uri.file(targetFsPath);
  let exists = false;
  try {
    await vscode.workspace.fs.stat(targetUri);
    exists = true;
  } catch {
    exists = false;
  }

  const prompt = exists
    ? `Overwrite existing file ${relativePath}?`
    : `Create new file ${relativePath}?`;
  const confirmLabel = exists ? 'Overwrite File' : 'Create File';

  const choice = await vscode.window.showInformationMessage(
    prompt,
    { modal: true },
    confirmLabel,
  );
  if (choice !== confirmLabel) {
    return false;
  }

  const dirUri = vscode.Uri.file(path.dirname(targetFsPath));
  await vscode.workspace.fs.createDirectory(dirUri);
  await vscode.workspace.fs.writeFile(targetUri, Buffer.from(content, 'utf8'));

  const doc = await vscode.workspace.openTextDocument(targetUri);
  await vscode.window.showTextDocument(doc);
  return true;
}
