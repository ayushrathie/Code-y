import * as vscode from 'vscode';
import * as path from 'path';
import { checkWorkspacePathSafety, isSensitiveRelativePath } from '../tools/permissions';
import {
  EditorContextSnapshot,
  extractCursorWindow,
  MentionedFileContext,
} from './promptBuilder';
import { resolveSafeWorkspacePath } from '../actions/pathSafety';

export {
  buildMessages,
  extractCursorWindow,
  EditorContextSnapshot,
  MentionedFileContext,
  PromptBuildInput,
} from './promptBuilder';

const MAX_WORKSPACE_FILES = 150;
const MAX_MENTIONED_FILE_CHARS = 6000;

export async function gatherEditorContext(
  mentionedPaths: string[] = [],
): Promise<EditorContextSnapshot> {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  const rootPath = workspaceFolder?.uri.fsPath;

  const toRel = (uri: vscode.Uri): string | undefined => {
    if (rootPath) {
      const safety = checkWorkspacePathSafety(rootPath, uri.fsPath);
      if (!safety.safe || safety.sensitive || !safety.relativePath) {
        return undefined;
      }
      return safety.relativePath;
    }
    const base = path.basename(uri.fsPath);
    return isSensitiveRelativePath(base) ? undefined : base;
  };

  const openTabs = new Set<string>();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText) {
        const rel = toRel(tab.input.uri);
        if (rel) {
          openTabs.add(rel);
        }
      }
    }
  }

  let workspaceFiles: string[] = [];
  if (workspaceFolder) {
    const uris = await vscode.workspace.findFiles(
      '**/*',
      '{**/node_modules/**,**/.git/**,**/.vscode/**,**/dist/**,**/dist-test/**,**/out/**,**/fingerprint/**,**/run/**}',
      MAX_WORKSPACE_FILES,
    );
    workspaceFiles = uris
      .map(toRel)
      .filter((rel): rel is string => typeof rel === 'string' && !isSensitiveRelativePath(rel))
      .sort();
  }

  const mentionedFiles: MentionedFileContext[] = [];
  const skipGeneratedRe = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|output\.css|.*\.min\.(?:js|css)|dist\/.+)$/i;
  const candidateRelPaths =
    mentionedPaths.length > 0
      ? mentionedPaths.slice(0, 5)
      : workspaceFiles.length > 0 && workspaceFiles.length <= 8
        ? workspaceFiles.filter((p) => !skipGeneratedRe.test(p)).slice(0, 3)
        : [];

  if (rootPath && candidateRelPaths.length > 0) {
    const perFileMax = mentionedPaths.length > 0 ? MAX_MENTIONED_FILE_CHARS : 2500;
    for (const rel of candidateRelPaths) {
      if (isSensitiveRelativePath(rel)) {
        continue;
      }
      const safePath = resolveSafeWorkspacePath(rootPath, rel);
      if (!safePath) {
        continue;
      }
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(safePath));
        const text = Buffer.from(bytes).toString('utf8');
        if (!text.includes('\u0000')) {
          let preview = text;
          if (text.length > perFileMax) {
            const lines = text.replace(/\r\n/g, '\n').split('\n');
            const numbered = lines.map((line, idx) => `${idx + 1}: ${line}`).join('\n');
            if (numbered.length <= perFileMax) {
              preview = numbered;
            } else {
              const headBudget = Math.floor(perFileMax * 0.42);
              const tailBudget = Math.max(800, perFileMax - headBudget - 120);
              const head = numbered.slice(0, headBudget);
              const tail = numbered.slice(-tailBudget);
              preview = `${head}\n... [middle omitted of ${lines.length} lines; call read_file with startLine/endLine if needed] ...\n${tail}`;
            }
          }
          mentionedFiles.push({
            path: rel,
            content: preview,
          });
        }
      } catch {
        // Ignore unreadable mentioned file
      }
    }
  }

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return {
      openTabs: Array.from(openTabs),
      workspaceFiles,
      mentionedFiles,
    };
  }

  const doc = editor.document;
  const activeRel = toRel(doc.uri);
  if (!activeRel) {
    return {
      openTabs: Array.from(openTabs),
      workspaceFiles,
      mentionedFiles,
    };
  }
  const cursorLine = editor.selection.active.line;
  const windowed = extractCursorWindow(doc.getText(), cursorLine);
  const selectedText = editor.selection.isEmpty
    ? undefined
    : doc.getText(editor.selection);

  return {
    activeFilePath: activeRel,
    activeLanguageId: doc.languageId,
    cursorLine: cursorLine + 1,
    totalLines: windowed.totalLines,
    windowStartLine: windowed.startLine,
    windowEndLine: windowed.endLine,
    windowedCode: windowed.text,
    selectedText,
    openTabs: Array.from(openTabs),
    workspaceFiles,
    mentionedFiles,
  };
}
