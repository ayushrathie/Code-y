import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { buildSanitizedChildEnv, isSensitiveRelativePath } from '../tools/permissions';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: buildSanitizedChildEnv(process.env),
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

export async function getWorkspaceGitContext(): Promise<{
  cwd: string;
  status: string;
  diff: string;
} | null> {
  if (!vscode.workspace.isTrusted) {
    return null;
  }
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
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage('Git commits are disabled in untrusted workspaces.');
    return false;
  }

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    void vscode.window.showWarningMessage('Open a git workspace folder to commit.');
    return false;
  }

  const cwd = folder.uri.fsPath;
  const porcelain = await runGit(cwd, ['status', '--porcelain']).catch(() => '');
  const dirtyPaths = porcelain
    .split('\n')
    .map((line) => line.slice(3).trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const blockedSensitive = dirtyPaths.filter((p) => isSensitiveRelativePath(p));
  if (blockedSensitive.length > 0) {
    void vscode.window.showErrorMessage(
      `Refusing automatic "git add -A" because sensitive files are untracked/modified: ${blockedSensitive.slice(0, 3).join(', ')}. Stage intended files manually.`,
    );
    return false;
  }

  for (const rel of dirtyPaths) {
    try {
      const st = await fs.stat(path.join(cwd, rel));
      if (st.size > 2 * 1024 * 1024) {
        void vscode.window.showErrorMessage(
          `Refusing automatic "git add -A" because "${rel}" exceeds 2 MB (${Math.round(st.size / 1024 / 1024)} MB). Stage large assets manually.`,
        );
        return false;
      }
    } catch {
      // File may have been deleted
    }
  }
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
