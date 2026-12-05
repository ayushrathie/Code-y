import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

export async function getWorkspaceGitContext(): Promise<{
  cwd: string;
  status: string;
  diff: string;
} | null> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return null;
  }

  const cwd = folder.uri.fsPath;
  try {
    const status = (await runGit(cwd, ['status', '--short'])).trim();
    if (!status) {
      return { cwd, status: '', diff: '' };
    }
    let diff = await runGit(cwd, ['diff', '--cached', '--no-color']);
    if (!diff.trim()) {
      diff = await runGit(cwd, ['diff', '--no-color']);
    }
    return {
      cwd,
      status,
      diff: diff.slice(0, 6000),
    };
  } catch {
    return null;
  }
}

export async function confirmAndCommit(proposedMessage: string): Promise<boolean> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage('Open a git workspace folder to commit.');
    return false;
  }

  const cwd = folder.uri.fsPath;
  const editedMessage = await vscode.window.showInputBox({
    prompt: 'Review or edit commit message before running git add & git commit',
    value: proposedMessage.trim(),
    ignoreFocusOut: true,
  });

  if (!editedMessage || !editedMessage.trim()) {
    return false;
  }

  const confirm = await vscode.window.showWarningMessage(
    `Run "git add -A" and commit with message:\n"${editedMessage.trim()}"?`,
    { modal: true },
    'Commit',
  );
  if (confirm !== 'Commit') {
    return false;
  }

  try {
    await runGit(cwd, ['add', '-A']);
    const output = await runGit(cwd, ['commit', '-m', editedMessage.trim()]);
    void vscode.window.showInformationMessage(
      `Code-Y committed changes: ${output.split('\n')[0] || 'success'}`,
    );
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`Git commit failed: ${msg}`);
    return false;
  }
}
