import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AgentCheckpointManager } from '../agent/checkpoint';
import { matchSearchBlock } from '../edits/matcher';
import { applyWithLiveVisualization, revealFileReadInEditor } from '../edits/liveEditorWriter';
import { revertIfNewDiagnostics, readUriErrorMessages } from '../edits/diagnosticsGuard';
import { truncateToolOutput } from '../tools/outputTruncator';
import { ToolCall } from '../providers/types';
import { stripSecrets, restoreRedactedInEditBlock } from '../storage/sanitizer';
import { PermissionLogViewProvider } from '../ui/permissionLogView';
import { AuditDecision, PermissionAuditLog } from './auditLog';
import {
  buildSanitizedChildEnv,
  checkWorkspacePathSafety,
  evaluateToolPermission,
  isSensitiveRelativePath,
  parseCommandArgs,
  PermissionMode,
  ToolKind,
} from './permissions';

const MAX_READ_LINES = 160;
const MAX_READ_CHARS = 6_500;
const GENERATED_FILE_RE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|output\.css|.*\.min\.(?:js|css)|dist\/.+)$/i;
const MAX_COMMAND_OUTPUT_CHARS = 8_000;
const COMMAND_TIMEOUT_MS = 45_000;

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
  mutated?: boolean;
  externalWarnings?: string[];
  revertedForDiagnostics?: boolean;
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
    private readonly secretTable?: Map<string, string>,
    private readonly isTrusted: () => boolean = () => vscode.workspace.isTrusted,
    private readonly protectedRoots: string[] = [],
    private readonly checkpoint?: AgentCheckpointManager,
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
    const trusted = this.isTrusted();
    const mode: PermissionMode = trusted ? this.getPermissionMode() : 'read-only';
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
      isTrusted: trusted,
      protectedRoots: this.protectedRoots,
      alwaysAllowEditsForWorkspace: trusted ? this.getAlwaysAllowWorkspace() : false,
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
          ? 'Run command in workspace (no shell)'
          : `${tool} on ${perm.exactTarget}`;

      const detail =
        tool === 'run_command'
          ? perm.exactTarget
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

    let result: {
      ok: boolean;
      output: string;
      touchedFile?: string;
      mutated?: boolean;
      externalWarnings?: string[];
      revertedForDiagnostics?: boolean;
    };
    switch (tool) {
      case 'read_file':
        result = await this.execReadFile(workspaceRoot, perm.exactTarget, args);
        break;
      case 'list_files':
        result = await this.execListFiles(workspaceRoot, typeof args.glob === 'string' ? args.glob : undefined);
        break;
      case 'search_text':
        result = await this.execSearchText(workspaceRoot, String(args.query ?? ''));
        break;
      case 'edit_file':
        result = await this.execEditFile(workspaceRoot, perm.exactTarget, perm.pathInfo?.sensitive ?? false, args);
        break;
      case 'create_file':
        result = await this.execCreateFile(workspaceRoot, perm.exactTarget, perm.pathInfo?.sensitive ?? false, args);
        break;
      case 'create_folder':
        result = await this.execCreateFolder(workspaceRoot, perm.exactTarget, perm.pathInfo?.sensitive ?? false);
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

  private revalidateTargetPath(
    workspaceRoot: string,
    relPath: string,
    allowApprovedSensitive = false,
  ): { ok: true; resolvedPath: string } | { ok: false; error: string } {
    const fresh = checkWorkspacePathSafety(workspaceRoot, relPath, {
      protectedRoots: this.protectedRoots,
    });
    if (!fresh.safe || !fresh.resolvedPath) {
      return { ok: false, error: fresh.reason ?? 'Path failed post-approval safety verification.' };
    }
    if (fresh.sensitive && !(allowApprovedSensitive && this.approvedSensitivePaths.has(fresh.relativePath ?? relPath))) {
      return { ok: false, error: fresh.reason ?? `Sensitive path "${relPath}" requires explicit approval.` };
    }
    return { ok: true, resolvedPath: fresh.resolvedPath };
  }

  private async execReadFile(
    workspaceRoot: string,
    relPath: string,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string }> {
    const verified = this.revalidateTargetPath(workspaceRoot, relPath, true);
    if (!verified.ok) {
      return { ok: false, output: verified.error };
    }
    const resolvedPath = verified.resolvedPath;
    try {
      const lstat = await fs.lstat(resolvedPath);
      if (lstat.isSymbolicLink()) {
        return { ok: false, output: 'Refused symlink target during file read.' };
      }
      const raw = await fs.readFile(resolvedPath, 'utf8');
      const lines = raw.replace(/\r\n/g, '\n').split('\n');
      const isGenerated = GENERATED_FILE_RE.test(resolvedPath);
      const start = Math.max(1, Number(args.startLine) || 1);
      const defaultSpan = isGenerated && !args.startLine ? 30 : MAX_READ_LINES;
      const requestedEnd = Number(args.endLine) || start + defaultSpan - 1;
      const end = Math.min(lines.length, Math.max(start, requestedEnd), start + defaultSpan - 1);
      void revealFileReadInEditor(vscode.Uri.file(resolvedPath), start, end);
      const rawSlice = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n');
      const charTruncated = rawSlice.length > MAX_READ_CHARS;
      const slice = charTruncated ? rawSlice.slice(0, MAX_READ_CHARS) : rawSlice;
      const note =
        isGenerated && !args.startLine && lines.length > 30
          ? `\n... (truncated generated/minified asset; specify startLine/endLine if needed)`
          : end < lines.length || charTruncated
            ? `\n... (Lines ${start}-${end} of ${lines.length}. Pass startLine=${end + 1} to read more.)`
            : '';

      return {
        ok: true,
        output: `Lines ${start}-${end} of ${lines.length}:\n${slice}${note}`,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return {
          ok: false,
          output: `File not found: ${relPath}. Use paths from Workspace files or call list_files/search_text instead (do not ask the user).`,
        };
      }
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
      '{**/node_modules/**,**/.git/**,**/.vscode/**,**/dist/**,**/dist-test/**}',
      150,
    );
    const rels = uris
      .map((u) => checkWorkspacePathSafety(workspaceRoot, u.fsPath, { protectedRoots: this.protectedRoots }))
      .filter((s) => s.safe && !s.sensitive && s.relativePath)
      .map((s) => s.relativePath as string)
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
      '{**/node_modules/**,**/.git/**,**/.vscode/**,**/dist/**,**/dist-test/**}',
      200,
    );

    const matches: string[] = [];
    for (const uri of uris) {
      const safety = checkWorkspacePathSafety(workspaceRoot, uri.fsPath, {
        protectedRoots: this.protectedRoots,
      });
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
    workspaceRoot: string,
    relPath: string,
    allowSensitive: boolean,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string; touchedFile?: string; mutated?: boolean; revertedForDiagnostics?: boolean }> {
    const verified = this.revalidateTargetPath(workspaceRoot, relPath, allowSensitive);
    if (!verified.ok) {
      return { ok: false, output: verified.error };
    }
    const resolvedPath = verified.resolvedPath;

    const rawEdits = Array.isArray(args.edits)
      ? args.edits
          .filter((item): item is { search?: unknown; replace?: unknown } => Boolean(item && typeof item === 'object'))
          .map((item) => ({
            search: typeof item.search === 'string' ? item.search : '',
            replace: typeof item.replace === 'string' ? item.replace : '',
          }))
          .filter((item) => item.search.length > 0)
      : [];
    const fallbackSearch = typeof args.search === 'string' ? args.search : '';
    const fallbackReplace = typeof args.replace === 'string' ? args.replace : '';
    const blocks =
      rawEdits.length > 0
        ? rawEdits
        : fallbackSearch
          ? [{ search: fallbackSearch, replace: fallbackReplace }]
          : [];

    if (blocks.length === 0) {
      return { ok: false, output: 'edit_file requires "edits": [{"search": ..., "replace": ...}] with non-empty search text.' };
    }

    try {
      await this.checkpoint?.recordFileBeforeWrite(relPath);
      const targetUri = vscode.Uri.file(resolvedPath);
      const doc = await vscode.workspace.openTextDocument(targetUri);
      const originalText = doc.getText();
      const eolStr = originalText.includes('\r\n') ? '\r\n' : '\n';
      let workingText = originalText.replace(/\r\n/g, '\n');
      const strategies: string[] = [];

      for (const block of blocks) {
        const restored = restoreRedactedInEditBlock(
          block,
          this.secretTable ?? new Map<string, string>(),
          originalText,
        );
        if (!restored.ok) {
          return { ok: false, output: restored.reason };
        }
        const matched = matchSearchBlock(workingText, {
          search: restored.search,
          replace: restored.replace,
        });
        if (!matched) {
          return { ok: false, output: 'SEARCH lines did not match the document.' };
        }
        const docLines = workingText.split('\n');
        docLines.splice(
          matched.startLine,
          matched.endLine - matched.startLine,
          ...matched.replacementLines,
        );
        workingText = docLines.join('\n');
        strategies.push(matched.strategy);
      }

      const finalLines = workingText.split('\n');
      const originalLines = originalText.replace(/\r\n/g, '\n').split('\n');
      const beforeErrors = readUriErrorMessages(targetUri);
      const ok = await applyWithLiveVisualization({
        targetUri,
        startLine: 0,
        endLineExclusive: originalLines.length,
        replacementLines: eolStr === '\r\n' ? finalLines : finalLines,
        signal: this.signal,
      });
      if (!ok) {
        return { ok: false, output: `VS Code could not apply edit to ${relPath}.` };
      }
      const diagCheck = await revertIfNewDiagnostics({
        targetUri,
        originalText,
        beforeErrors,
      });
      if (diagCheck.reverted) {
        return {
          ok: false,
          revertedForDiagnostics: true,
          output: `Reverted edit to ${relPath} because it introduced new diagnostic error(s): ${diagCheck.newErrors.slice(0, 3).join('; ')}`,
        };
      }
      return {
        ok: true,
        output: `Applied ${blocks.length} edit(s) to ${relPath} (strategy: ${strategies.join(',')}; undoable with Cmd+Z).`,
        touchedFile: relPath,
        mutated: true,
      };
    } catch (err) {
      return {
        ok: false,
        output: `edit_file failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async execCreateFile(
    workspaceRoot: string,
    relPath: string,
    allowSensitive: boolean,
    args: Record<string, unknown>,
  ): Promise<{ ok: boolean; output: string; touchedFile?: string; mutated?: boolean }> {
    const verified = this.revalidateTargetPath(workspaceRoot, relPath, allowSensitive);
    if (!verified.ok) {
      return { ok: false, output: verified.error };
    }
    const resolvedPath = verified.resolvedPath;
    const content = typeof args.content === 'string' ? args.content : '';
    try {
      await this.checkpoint?.recordFileBeforeWrite(relPath);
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
        mutated: true,
      };
    } catch (err) {
      return {
        ok: false,
        output: `create_file failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async execCreateFolder(
    workspaceRoot: string,
    relPath: string,
    allowSensitive: boolean,
  ): Promise<{ ok: boolean; output: string; mutated?: boolean }> {
    const verified = this.revalidateTargetPath(workspaceRoot, relPath, allowSensitive);
    if (!verified.ok) {
      return { ok: false, output: verified.error };
    }
    const resolvedPath = verified.resolvedPath;
    try {
      await this.checkpoint?.recordFolderBeforeCreate(relPath);
      await fs.mkdir(resolvedPath, { recursive: true });
      return {
        ok: true,
        output: `Created folder ${relPath}.`,
        mutated: true,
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
  ): Promise<{ ok: boolean; output: string; mutated?: boolean; externalWarnings?: string[] }> {
    const parsed = parseCommandArgs(cmd);
    if (!parsed.ok) {
      return { ok: false, output: `Permission denied: ${parsed.reason}` };
    }
    await this.checkpoint?.prepareBeforeCommand(cmd);

    const runResult = await new Promise<{ ok: boolean; output: string }>((resolve) => {
      const child = spawn(parsed.program, parsed.args, {
        cwd: workspaceRoot,
        shell: false,
        env: buildSanitizedChildEnv(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let combinedBytes = 0;
      const chunks: Buffer[] = [];
      let truncatedCap = false;
      let timedOut = false;
      let aborted = false;

      const appendChunk = (buf: Buffer) => {
        if (combinedBytes >= 1024 * 1024) {
          truncatedCap = true;
          return;
        }
        const remaining = 1024 * 1024 - combinedBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        combinedBytes += slice.length;
        if (buf.length > remaining) {
          truncatedCap = true;
        }
      };

      child.stdout?.on('data', appendChunk);
      child.stderr?.on('data', appendChunk);

      const killChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          return;
        }
        setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore already dead
            }
          }
        }, 1000).unref();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, COMMAND_TIMEOUT_MS);

      const onAbort = () => {
        aborted = true;
        killChild();
      };
      if (this.signal) {
        if (this.signal.aborted) {
          onAbort();
        } else {
          this.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const cleanup = () => {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', onAbort);
      };

      child.on('error', (err) => {
        cleanup();
        const detail = stripSecrets(err.message || 'Command failed to start.');
        resolve({ ok: false, output: detail });
      });

      child.on('close', (code) => {
        cleanup();
        const rawText = Buffer.concat(chunks).toString('utf8').trim();
        const sanitized = stripSecrets(rawText);
        const capNote = truncatedCap ? '\n[... output reached 1 MB buffer limit ...]' : '';
        if (aborted) {
          resolve({
            ok: false,
            output: `${sanitized}\n[Stopped by user]`.trim(),
          });
          return;
        }
        if (timedOut) {
          resolve({
            ok: false,
            output: truncateToolOutput(`${sanitized}\n[Timed out after 15s]`.trim(), {
              maxChars: MAX_COMMAND_OUTPUT_CHARS,
            }).text,
          });
          return;
        }
        if (code === 0) {
          resolve({
            ok: true,
            output: sanitized
              ? truncateToolOutput(`${sanitized}${capNote}`, { maxChars: MAX_COMMAND_OUTPUT_CHARS }).text
              : '(command exited 0 with no output)',
          });
          return;
        }
        const failDetail = `${sanitized}${capNote}\nCommand exited with code ${code}`.trim();
        resolve({
          ok: false,
          output: truncateToolOutput(failDetail, { maxChars: MAX_COMMAND_OUTPUT_CHARS }).text,
        });
      });
    });

    const externalWarnings = (await this.checkpoint?.reconcileAfterCommand()) ?? [];
    const warnSuffix =
      externalWarnings.length > 0 ? `\n[Warning: ${externalWarnings.join('; ')}]` : '';
    return {
      ...runResult,
      output: `${runResult.output}${warnSuffix}`.trim(),
      mutated: true,
      externalWarnings,
    };
  }
}
