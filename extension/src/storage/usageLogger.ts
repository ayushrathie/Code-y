import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { stripSecrets } from './sanitizer';

export interface UsageLogEntry {
  timestamp: string;
  route: 'local' | 'cloud';
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  escalated: boolean;
  escalationReason?: string;
}

export class UsageLogger {
  private entries: UsageLogEntry[] = [];
  private loaded = false;

  constructor(private readonly storageFilePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const raw = await fs.readFile(this.storageFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        this.entries = parsed as UsageLogEntry[];
      }
    } catch {
      this.entries = [];
    }
    this.loaded = true;
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.storageFilePath), { recursive: true });
    await fs.writeFile(
      this.storageFilePath,
      JSON.stringify(this.entries, null, 2),
      'utf8',
    );
  }

  async logRequest(entry: Omit<UsageLogEntry, 'timestamp'>): Promise<void> {
    await this.load();
    this.entries.push({
      ...entry,
      timestamp: new Date().toISOString(),
      escalationReason: entry.escalationReason
        ? stripSecrets(entry.escalationReason)
        : undefined,
    });
    if (this.entries.length > 2000) {
      this.entries = this.entries.slice(-2000);
    }
    await this.save();
  }

  /**
   * Computes cloud tokens saved today vs an all-cloud baseline
   * (sum of prompt + completion tokens handled locally without escalation).
   */
  async getSavedCloudTokensToday(now = new Date()): Promise<number> {
    await this.load();
    const todayPrefix = now.toISOString().slice(0, 10);
    let saved = 0;
    for (const item of this.entries) {
      if (
        item.timestamp.startsWith(todayPrefix) &&
        item.route === 'local' &&
        !item.escalated
      ) {
        saved += Math.max(0, item.promptTokens) + Math.max(0, item.completionTokens);
      }
    }
    return saved;
  }

  async getAllEntries(): Promise<UsageLogEntry[]> {
    await this.load();
    return [...this.entries];
  }
}
