import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
  buildSanitizedChildEnv,
  checkWorkspacePathSafety,
  isSensitiveRelativePath,
  parseCommandArgs,
} from '../tools/permissions';

const execFileAsync = promisify(execFile);

export const UNDO_SCOPE_DISCLAIMER =
  'Undo restores workspace files only and cannot reverse side effects of commands (installs, network calls, or files outside the workspace).';

interface FileBackupEntry {
  relativePath: string;
  existed: boolean;
  backupRelPath?: string;
}

interface CommandPreSnapshot {
  gitStatusPaths: Set<string>;
  externalTargets: Array<{ absPath: string; existed: boolean; mtimeMs: number; size: number }>;
}

export interface CheckpointRestoreResult {
  restoredFiles: string[];
  deletedFiles: string[];
  skippedSensitive: string[];
  externalChangeWarnings: string[];
}

export class AgentCheckpointManager {
  private readonly checkpointDir: string;
  private initialized = false;
  private isGitRepo = false;
  private preRunTrackedStashSha?: string;
  private preRunGitPaths = new Set<string>();
  private readonly backedUpFiles = new Map<string, FileBackupEntry>();
  private readonly createdFolders: string[] = [];
  private readonly externalChangeWarnings = new Set<string>();
  private readonly skippedSensitive = new Set<string>();
  private readonly commandPreSnapshots: CommandPreSnapshot[] = [];

  constructor(
    private readonly workspaceRoot: string,
    private readonly storageRoot: string,
    private readonly runId: string = `cp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
  ) {
    this.checkpointDir = path.join(this.storageRoot, 'checkpoints', this.runId);
  }

  hasMutations(): boolean {
    return (
      this.backedUpFiles.size > 0 ||
      this.createdFolders.length > 0 ||
      this.commandPreSnapshots.length > 0
    );
  }

  getExternalChangeWarnings(): string[] {
    return Array.from(this.externalChangeWarnings);
  }

  private async runGit(args: string[]): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: this.workspaceRoot,
        env: buildSanitizedChildEnv(process.env),
        maxBuffer: 1024 * 1024,
      });
      return stdout;
    } catch {
      return null;
    }
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;
    await fs.mkdir(this.checkpointDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.checkpointDir, 0o700).catch(() => {});

    const inside = await this.runGit(['rev-parse', '--is-inside-work-tree']);
    if (inside && inside.trim() === 'true') {
      this.isGitRepo = true;
      const porcelain = await this.runGit(['status', '--porcelain']);
      if (porcelain !== null) {
        for (const line of porcelain.split('\n')) {
          const p = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
          if (p) {
            this.preRunGitPaths.add(p);
          }
        }
      }
      const stash = await this.runGit(['stash', 'create']);
      if (stash && stash.trim()) {
        this.preRunTrackedStashSha = stash.trim();
      }
    }
  }

  /**
   * Captures a pre-write backup of a workspace file before modification/creation.
   * Deny-listed files (.env*, keys, .git internals, node_modules, etc.) are never copied
   * into the checkpoint store.
   */
  async recordFileBeforeWrite(requestedPath: string): Promise<void> {
    await this.ensureInitialized();
    const safety = checkWorkspacePathSafety(this.workspaceRoot, requestedPath, {
      protectedRoots: [this.storageRoot],
    });
    if (!safety.safe || !safety.resolvedPath || !safety.relativePath) {
      return;
    }
    const rel = safety.relativePath.replace(/\\/g, '/');
    if (safety.sensitive || isSensitiveRelativePath(rel)) {
      this.skippedSensitive.add(rel);
      return;
    }
    if (this.backedUpFiles.has(rel)) {
      return;
    }

    try {
      const st = await fs.lstat(safety.resolvedPath);
      if (st.isSymbolicLink() || st.isDirectory()) {
        return;
      }
      const bytes = await fs.readFile(safety.resolvedPath);
      const backupRelPath = `${crypto.createHash('sha1').update(rel).digest('hex')}.bak`;
      const backupAbs = path.join(this.checkpointDir, backupRelPath);
      await fs.writeFile(backupAbs, bytes, { mode: 0o600 });
      await fs.chmod(backupAbs, 0o600).catch(() => {});
      this.backedUpFiles.set(rel, {
        relativePath: rel,
        existed: true,
        backupRelPath,
      });
    } catch {
      this.backedUpFiles.set(rel, {
        relativePath: rel,
        existed: false,
      });
    }
  }

  async recordFolderBeforeCreate(requestedPath: string): Promise<void> {
    await this.ensureInitialized();
    const safety = checkWorkspacePathSafety(this.workspaceRoot, requestedPath, {
      protectedRoots: [this.storageRoot],
    });
    if (!safety.safe || !safety.resolvedPath || !safety.relativePath || safety.sensitive) {
      return;
    }
    try {
      await fs.stat(safety.resolvedPath);
    } catch {
      if (!this.createdFolders.includes(safety.relativePath)) {
        this.createdFolders.push(safety.relativePath);
      }
    }
  }

  async prepareBeforeCommand(rawCmd: string): Promise<void> {
    await this.ensureInitialized();

    const gitStatusPaths = new Set<string>();
    if (this.isGitRepo) {
      const porcelain = await this.runGit(['status', '--porcelain']);
      if (porcelain !== null) {
        for (const line of porcelain.split('\n')) {
          const p = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
          if (p && !isSensitiveRelativePath(p)) {
            gitStatusPaths.add(p);
          }
        }
      }
    }

    const externalTargets: CommandPreSnapshot['externalTargets'] = [];
    const parsed = parseCommandArgs(rawCmd);
    if (parsed.ok) {
      const rootWithSep = this.workspaceRoot.endsWith(path.sep)
        ? this.workspaceRoot
        : this.workspaceRoot + path.sep;
      for (const arg of parsed.args) {
        if (path.isAbsolute(arg)) {
          const norm = path.resolve(arg);
          if (norm !== this.workspaceRoot && !norm.startsWith(rootWithSep)) {
            try {
              const st = await fs.stat(norm);
              externalTargets.push({ absPath: norm, existed: true, mtimeMs: st.mtimeMs, size: st.size });
            } catch {
              externalTargets.push({ absPath: norm, existed: false, mtimeMs: 0, size: 0 });
            }
          }
        }
      }
    }

    this.commandPreSnapshots.push({ gitStatusPaths, externalTargets });
  }

  async reconcileAfterCommand(): Promise<string[]> {
    const snap = this.commandPreSnapshots[this.commandPreSnapshots.length - 1];
    if (!snap) {
      return [];
    }
    const warnings: string[] = [];

    for (const ext of snap.externalTargets) {
      try {
        const st = await fs.stat(ext.absPath);
        if (!ext.existed || st.mtimeMs !== ext.mtimeMs || st.size !== ext.size) {
          const w = `Command modified path outside workspace: ${ext.absPath}`;
          this.externalChangeWarnings.add(w);
          warnings.push(w);
        }
      } catch {
        if (ext.existed) {
          const w = `Command removed path outside workspace: ${ext.absPath}`;
          this.externalChangeWarnings.add(w);
          warnings.push(w);
        }
      }
    }
    return warnings;
  }

  async restoreAll(): Promise<CheckpointRestoreResult> {
    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];

    for (const entry of this.backedUpFiles.values()) {
      const safety = checkWorkspacePathSafety(this.workspaceRoot, entry.relativePath, {
        protectedRoots: [this.storageRoot],
      });
      if (!safety.safe || !safety.resolvedPath || safety.sensitive) {
        this.skippedSensitive.add(entry.relativePath);
        continue;
      }

      if (entry.existed && entry.backupRelPath) {
        const backupAbs = path.join(this.checkpointDir, entry.backupRelPath);
        const bytes = await fs.readFile(backupAbs);
        await fs.mkdir(path.dirname(safety.resolvedPath), { recursive: true });
        await fs.writeFile(safety.resolvedPath, bytes);
        restoredFiles.push(entry.relativePath);
      } else if (!entry.existed) {
        await fs.rm(safety.resolvedPath, { force: true });
        deletedFiles.push(entry.relativePath);
      }
    }

    // Remove newly created empty folders in reverse depth order
    for (const relDir of [...this.createdFolders].sort((a, b) => b.length - a.length)) {
      const safety = checkWorkspacePathSafety(this.workspaceRoot, relDir, {
        protectedRoots: [this.storageRoot],
      });
      if (safety.safe && safety.resolvedPath && !safety.sensitive) {
        await fs.rmdir(safety.resolvedPath).catch(() => {});
      }
    }

    // If commands ran inside a git repo and modified non-shadowed tracked/untracked files cleanly
    if (this.isGitRepo && this.commandPreSnapshots.length > 0) {
      const postPorcelain = await this.runGit(['status', '--porcelain']);
      if (postPorcelain !== null) {
        for (const line of postPorcelain.split('\n')) {
          const status = line.slice(0, 2);
          const rel = line.slice(3).trim().replace(/^"(.*)"$/, '$1');
          if (!rel || this.backedUpFiles.has(rel)) {
            continue;
          }
          if (isSensitiveRelativePath(rel)) {
            this.skippedSensitive.add(rel);
            continue;
          }
          if (status === '??' && !this.preRunGitPaths.has(rel)) {
            const safety = checkWorkspacePathSafety(this.workspaceRoot, rel, {
              protectedRoots: [this.storageRoot],
            });
            if (safety.safe && safety.resolvedPath && !safety.sensitive) {
              await fs.rm(safety.resolvedPath, { force: true });
              deletedFiles.push(rel);
            }
          } else if (!this.preRunGitPaths.has(rel)) {
            const ok = await this.runGit(['checkout', '--', rel]);
            if (ok !== null) {
              restoredFiles.push(rel);
            }
          } else if (this.preRunTrackedStashSha) {
            const ok = await this.runGit(['checkout', this.preRunTrackedStashSha, '--', rel]);
            if (ok !== null) {
              restoredFiles.push(rel);
            }
          }
        }
      }
    }

    return {
      restoredFiles,
      deletedFiles,
      skippedSensitive: Array.from(this.skippedSensitive),
      externalChangeWarnings: Array.from(this.externalChangeWarnings),
    };
  }

  static async clearAllCheckpoints(storageRoot: string): Promise<void> {
    const dir = path.join(storageRoot, 'checkpoints');
    await fs.rm(dir, { recursive: true, force: true });
  }
}
