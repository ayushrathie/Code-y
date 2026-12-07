import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { stripSecrets } from '../storage/sanitizer';
import { PermissionMode, ToolKind } from './permissions';

export type AuditDecision = 'auto' | 'approved' | 'rejected' | 'blocked';

export interface PermissionAuditEntry {
  timestamp: string;
  tool: ToolKind;
  target: string;
  mode: PermissionMode;
  decision: AuditDecision;
  resultSizeBytes: number;
  note?: string;
}

export class PermissionAuditLog {
  private entries: PermissionAuditEntry[] = [];
  private loaded = false;

  constructor(private readonly storageFilePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = await fs.readFile(this.storageFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      this.entries = Array.isArray(parsed) ? (parsed as PermissionAuditEntry[]) : [];
    } catch {
      this.entries = [];
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.storageFilePath), { recursive: true, mode: 0o700 });
    await fs.writeFile(
      this.storageFilePath,
      JSON.stringify(this.entries, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
    await fs.chmod(this.storageFilePath, 0o600).catch(() => {});
  }

  async record(entry: Omit<PermissionAuditEntry, 'timestamp'>): Promise<PermissionAuditEntry> {
    await this.load();
    const saved: PermissionAuditEntry = {
      ...entry,
      timestamp: new Date().toISOString(),
      target: stripSecrets(entry.target),
      note: entry.note ? stripSecrets(entry.note) : undefined,
    };
    this.entries.push(saved);
    if (this.entries.length > 1000) {
      this.entries = this.entries.slice(-1000);
    }
    await this.save();
    return saved;
  }

  async listEntries(): Promise<PermissionAuditEntry[]> {
    await this.load();
    return [...this.entries].reverse();
  }

  async clearAll(): Promise<void> {
    this.entries = [];
    this.loaded = true;
    await this.save();
  }
}
