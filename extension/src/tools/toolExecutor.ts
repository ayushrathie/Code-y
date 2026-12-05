import { exec } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { matchSearchBlock } from '../edits/matcher';
import { applyWithLiveVisualization, revealFileReadInEditor } from '../edits/liveEditorWriter';
import { ToolCall } from '../providers/types';
import { stripSecrets } from '../storage/sanitizer';
import { PermissionLogViewProvider } from '../ui/permissionLogView';
import { AuditDecision, PermissionAuditLog } from './auditLog';
import {
  checkWorkspacePathSafety,
  evaluateToolPermission,
  isSensitiveRelativePath,
  PermissionMode,
  ToolKind,
} from './permissions';

const execAsync = promisify(exec);

const MAX_READ_LINES = 150;
const MAX_READ_CHARS = 8_000;
const GENERATED_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|output\.css|.*\.min\.(?:js|css)|dist\/.+)$/i;
const MAX_COMMAND_OUTPUT_CHARS = 8_000;
const COMMAND_TIMEOUT_MS = 15_000;

export type ApprovalDecision = 'approve' | 'always_workspace' | 'reject';

export interface ApprovalPromptRequest {
  toolName: ToolKind;
  summary: string;
  detail?: string;
  allowAlwaysWorkspace: boolean;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  touchedFile?: string;
  decision: AuditDecision;
}

export interface ActivityEvent {
  id: string;
  tool: ToolKind;
  label: string;
  target: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
}

export class ToolExecutor {
  private readonly approvedSensitivePaths = new Set<string>();

  constructor(
    private readonly auditLog: PermissionAuditLog,
    private readonly permissionLogView: PermissionLogViewProvider,
    private readonly getPermissionMode: () => PermissionMode,
    private readonly getAlwaysAllowWorkspace: () => boolean,
    private readonly setAlwaysAllowWorkspace: (allow: boolean) => Promise<void>,
    private readonly requestApproval: (req: ApprovalPromptRequest) => Promise<ApprovalDecision>,
    private readonly onActivity?: (event: ActivityEvent) => void,
    private readonly signal?: AbortSignal,
  ) {}

  async execute(call: ToolCall): Promise<ToolExecutionResult> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      return {
        ok: false,
        output: 'Error: No workspace folder is open.',
        decision: 'blocked',
      };
    }

    const workspaceRoot = folder.uri.fsPath;
    const mode = this.getPermissionMode();
    const tool = call.name as ToolKind;
    const args = call.arguments ?? {};

    const targetPath = typeof args.path === 'string' ? args.path : undefined;
    const command = typeof args.cmd === 'string' ? args.cmd : undefined;

    const perm = evaluateToolPermission({
      mode,
      tool,
      workspaceRoot,
      targetPath,
      command,
      alwaysAllowEditsForWorkspace: this.getAlwaysAllowWorkspace(),
      approvedSensitivePaths: this.approvedSensitivePaths,
    });

    if (perm.verdict === 'deny') {
      await this.recordAudit(tool, perm.exactTarget, mode, 'blocked', perm.reason.length, perm.reason);
      return {
        ok: false,
        output: `Permission denied: ${perm.reason}`,
        decision: 'blocked',
      };
    }

    let decision: AuditDecision = 'auto';
    if (perm.verdict === 'ask') {
      const allowAlwaysWorkspace =
        (tool === 'edit_file' || tool === 'create_file' || tool === 'create_folder') &&
        !perm.pathInfo?.sensitive;

      const summary =
        tool === 'run_command'
          ? 'Run shell command in workspace'
          : `${tool} on ${perm.exactTarget}`;

      const detail =
        tool === 'run_command'
          ? command
          : tool === 'edit_file'
            ? `SEARCH:\n${String(args.search ?? '').slice(0, 400)}\nREPLACE:\n${String(args.replace ?? '').slice(0, 400)}`
            : tool === 'create_file'
              ? String(args.content ?? '').slice(0, 500)
              : perm.reason;

      const userChoice = await this.requestApproval({
        toolName: tool,
        summary,
        detail,
        allowAlwaysWorkspace,
      });

      if (userChoice === 'reject') {
        await this.recordAudit(tool, perm.exactTarget, mode, 'rejected', 0, 'User rejected');
        return {
          ok: false,
          output: `User rejected ${tool} on ${perm.exactTarget}.`,
          decision: 'rejected',
        };
      }

      if (userChoice === 'always_workspace' && allowAlwaysWorkspace) {
        await this.setAlwaysAllowWorkspace(true);
      }

      if (perm.pathInfo?.sensitive && perm.exactTarget) {
        this.approvedSensitivePaths.add(perm.exactTarget);
      }
      decision = 'approved';
    }

    const activityId = `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const verbMap: Record<ToolKind, string> = {
      read_file: 'Reading',
      list_files: 'Listing files',
      search_text: 'Searching',
      edit_file: 'Editing',
      create_file: 'Creating file',
      create_folder: 'Creating folder',
      run_command: 'Running command',
    };
    const activityTarget =
      perm.exactTarget && perm.exactTarget !== '*'
        ? perm.exactTarget
        : typeof args.query === 'string'
          ? args.query
          : typeof args.glob === 'string'
            ? args.glob
            : 'workspace';

    this.onActivity?.({
      id: activityId,
      tool,
      label: verbMap[tool] ?? tool,
      target: activityTarget,
      status: 'running',
    });

    let result: { ok: boolean; output: string; touchedFile?: string };
    switch (tool) {
      case 'read_file':
        result = await this.execReadFile(workspaceRoot, perm.pathInfo?.resolvedPath, args);
        break;
      case 'list_files':
        result = await this.execListFiles(workspaceRoot, typeof args.glob === 'string' ? args.glob : undefined);
        break;
      case 'search_text':
        result = await this.execSearchText(workspaceRoot, String(args.query ?? ''));
        break;
      case 'edit_file':
        result = await this.execEditFile(perm.pathInfo?.resolvedPath, perm.exactTarget, args);
        break;
      case 'create_file':
        result = await this.execCreateFile(perm.pathInfo?.resolvedPath, perm.exactTarget, args);
        break;
      case 'create_folder':
        result = await this.execCreateFolder(perm.pathInfo?.resolvedPath, perm.exactTarget);
        break;
      case 'run_command':
        result = await this.execRunCommand(workspaceRoot, command ?? '');
        break;
      default:
        result = { ok: false, output: `Unknown tool: ${call.name}` };
    }

    await this.recordAudit(
      tool,
      perm.exactTarget,
      mode,
      decision,
      Buffer.byteLength(result.output, 'utf8'),
      result.ok ? undefined : result.output.slice(0, 120),
    );

    this.onActivity?.({
      id: activityId,
      tool,
      label: verbMap[tool] ?? tool,
      target: activityTarget,
      status: result.ok ? 'done' : 'error',
      detail: `${decision} · ${Buffer.byteLength(result.output, 'utf8')} B`,
    });

    return {
      ...result,
      decision,
    };
  }

  private async recordAudit(
    tool: ToolKind,
    target: string,
    mode: PermissionMode,
    decision: AuditDecision,
    resultSizeBytes: number,
    note?: string,
  ): Promise<void> {
    await this.auditLog.record({
      tool,
      target,
      mode,
      decision,
      resultSizeBytes,
      note,
    });
    await this.permissionLogView.refreshIfOpen();
  }

  private async execReadFile(
    _workspaceRoot: string,
    resolvedPath: string | undefined,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string }> {
    if (!resolvedPath) {
      return { ok: false, output: 'Missing resolved file path.' };
    }
    try {
      const raw = await fs.readFile(resolvedPath, 'utf8');
      const lines = raw.replace(/\r\n/g, '\n').split('\n');
      const isGenerated = GENERATED_FILE_RE.test(resolvedPath);
      const start = Math.max(1, Number(args.startLine) || 1);
      const defaultSpan = isGenerated && !args.startLine ? 30 : MAX_READ_LINES;
      const requestedEnd = Number(args.endLine) || start + defaultSpan - 1;
      const end = Math.min(lines.length, Math.max(start, requestedEnd), start + defaultSpan - 1);
      void revealFileReadInEditor(vscode.Uri.file(resolvedPath), start, end);
      const slice = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n')
        .slice(0, MAX_READ_CHARS);
      const note =
        isGenerated && !args.startLine && lines.length > 30
          ? `\n... (truncated generated/minified asset; specify startLine/endLine if needed)`
          : '';

      return {
        ok: true,
        output: `Lines ${start}-${end} of ${lines.length}:\n${slice}${note}`,
      };
    } catch (err) {
      return {
        ok: false,
        output: `Failed to read file: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async execListFiles(
    workspaceRoot: string,
    glob?: string,
  ): Promise<{ ok: boolean; output: string }> {
    const pattern = glob?.trim() || '**/*';
    const uris = await vscode.workspace.findFiles(
      pattern,
      '{**/node_modules/**,**/.git/**,**/dist/**,**/dist-test/**}',
      150,
    );
    const rels = uris
      .map((u) => path.relative(workspaceRoot, u.fsPath))
      .filter((rel) => !isSensitiveRelativePath(rel))
      .sort();
    return {
      ok: true,
      output: rels.length > 0 ? rels.join('\n') : '(no matching files)',
    };
  }

  private async execSearchText(
    workspaceRoot: string,
    query: string,
  ): Promise<{ ok: boolean; output: string }> {
    const trimmed = query.trim();
    if (!trimmed) {
      return { ok: false, output: 'Search query cannot be empty.' };
    }

    const needle = trimmed.toLowerCase();
    const uris = await vscode.workspace.findFiles(
      '**/*',
      '{**/node_modules/**,**/.git/**,**/dist/**,**/dist-test/**}',
      200,
    );

    const matches: string[] = [];
    for (const uri of uris) {
      const safety = checkWorkspacePathSafety(workspaceRoot, uri.fsPath);
      if (!safety.safe || safety.sensitive || !safety.resolvedPath || !safety.relativePath) {
        continue;
      }
      try {
        const stat = await fs.stat(safety.resolvedPath);
        if (stat.size > 512_000) {
          continue;
        }
        const text = await fs.readFile(safety.resolvedPath, 'utf8');
        if (text.includes('\u0000')) {
          continue;
        }
        const lines = text.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push(`${safety.relativePath}:${i + 1}: ${lines[i].trim().slice(0, 140)}`);
            if (matches.length >= 40) {
              return { ok: true, output: matches.join('\n') };
            }
          }
        }
      } catch {
        // Skip unreadable file
      }
    }

    return {
      ok: true,
      output: matches.length > 0 ? matches.join('\n') : `No matches found for "${trimmed}".`,
    };
  }

  private async execEditFile(
    resolvedPath: string | undefined,
    relPath: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string; touchedFile?: string }> {
    if (!resolvedPath) {
      return { ok: false, output: 'Missing resolved file path.' };
    }
    const search = typeof args.search === 'string' ? args.search : '';
    const replace = typeof args.replace === 'string' ? args.replace : '';
    if (!search) {
      return { ok: false, output: 'edit_file requires a non-empty "search" string.' };
    }

    try {
      const targetUri = vscode.Uri.file(resolvedPath);
      const doc = await vscode.workspace.openTextDocument(targetUri);
      const currentText = doc.getText();
      const matched = matchSearchBlock(currentText, { search, replace });
      if (!matched) {
        return { ok: false, output: 'SEARCH lines did not match the document.' };
      }

      const ok = await applyWithLiveVisualization({
        targetUri,
        startLine: matched.startLine,
        endLineExclusive: matched.endLine,
        replacementLines: matched.replacementLines,
        signal: this.signal,
      });
      if (!ok) {
        return { ok: false, output: `VS Code could not apply edit to ${relPath}.` };
      }
      return {
        ok: true,
        output: `Applied edit to ${relPath} (strategy: ${matched.strategy}; undoable with Cmd+Z).`,
        touchedFile: relPath,
      };
    } catch (err) {
      return {
        ok: false,
        output: `edit_file failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async execCreateFile(
    resolvedPath: string | undefined,
    relPath: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string; touchedFile?: string }> {
    if (!resolvedPath) {
      return { ok: false, output: 'Missing resolved file path.' };
    }
    const content = typeof args.content === 'string' ? args.content : '';
    try {
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
      const targetUri = vscode.Uri.file(resolvedPath);
      const edit = new vscode.WorkspaceEdit();
      edit.createFile(targetUri, { overwrite: false, ignoreIfExists: true });
      const created = await vscode.workspace.applyEdit(edit);
      if (!created) {
        return { ok: false, output: `Failed to create ${relPath}.` };
      }

      const lines = content.replace(/\r\n/g, '\n').split('\n');
      await applyWithLiveVisualization({
        targetUri,
        startLine: 0,
        endLineExclusive: 1,
        replacementLines: lines,
        signal: this.signal,
      });

      return {
        ok: true,
        output: `Created ${relPath} (${Buffer.byteLength(content, 'utf8')} bytes; undoable with Cmd+Z).`,
        touchedFile: relPath,
      };
    } catch (err) {
      return {
        ok: false,
        output: `create_file failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async execCreateFolder(
    resolvedPath: string | undefined,
    relPath: string,
  ): Promise<{ ok: boolean; output: string }> {
    if (!resolvedPath) {
      return { ok: false, output: 'Missing resolved folder path.' };
    }
    try {
      await fs.mkdir(resolvedPath, { recursive: true });
      return {
        ok: true,
        output: `Created folder ${relPath}.`,
      };
    } catch (err) {
      return {
        ok: false,
        output: `create_folder failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async execRunCommand(
    workspaceRoot: string,
    cmd: string,
  ): Promise<{ ok: boolean; output: string }> {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        cwd: workspaceRoot,
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      const combined = stripSecrets(`${stdout}\n${stderr}`.trim());
      return {
        ok: true,
        output: combined ? combined.slice(0, MAX_COMMAND_OUTPUT_CHARS) : '(command exited 0 with no output)',
      };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
      const detail = stripSecrets(
        `${e.stdout ?? ''}\n${e.stderr ?? ''}\n${e.killed ? '[Timed out after 15s]' : e.message ?? ''}`.trim(),
      );
      return {
        ok: false,
        output: detail.slice(0, MAX_COMMAND_OUTPUT_CHARS) || 'Command failed.',
      };
    }
  }
}
