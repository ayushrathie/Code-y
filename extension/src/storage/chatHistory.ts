import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ChatMessage } from '../providers/types';
import { stripSecrets } from './sanitizer';

export interface StoredChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  route?: 'local' | 'cloud';
  model?: string;
  escalatedFrom?: string;
  statusText?: string;
  timestamp: string;
}

const MAX_STORED_MESSAGES = 60;

export class WorkspaceChatHistory {
  private messages: StoredChatMessage[] = [];
  private loadedForKey?: string;

  constructor(private readonly storageDir: string) {}

  private getFilePath(workspaceKey: string): string {
    const hash = crypto.createHash('sha1').update(workspaceKey).digest('hex').slice(0, 12);
    return path.join(this.storageDir, `chat-${hash}.json`);
  }

  async load(workspaceKey: string): Promise<StoredChatMessage[]> {
    if (this.loadedForKey === workspaceKey) {
      return [...this.messages];
    }
    try {
      const raw = await fs.readFile(this.getFilePath(workspaceKey), 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      this.messages = Array.isArray(parsed) ? (parsed as StoredChatMessage[]) : [];
    } catch {
      this.messages = [];
    }
    this.loadedForKey = workspaceKey;
    return [...this.messages];
  }

  private async save(workspaceKey: string): Promise<void> {
    await fs.mkdir(this.storageDir, { recursive: true });
    await fs.writeFile(
      this.getFilePath(workspaceKey),
      JSON.stringify(this.messages, null, 2),
      'utf8',
    );
  }

  async append(workspaceKey: string, item: Omit<StoredChatMessage, 'timestamp'>): Promise<void> {
    await this.load(workspaceKey);
    this.messages.push({
      ...item,
      text: stripSecrets(item.text),
      timestamp: new Date().toISOString(),
    });
    if (this.messages.length > MAX_STORED_MESSAGES) {
      this.messages = this.messages.slice(-MAX_STORED_MESSAGES);
    }
    await this.save(workspaceKey);
  }

  async clear(workspaceKey: string): Promise<void> {
    this.messages = [];
    this.loadedForKey = workspaceKey;
    await this.save(workspaceKey);
  }

  toPromptHistory(limit = 6): ChatMessage[] {
    return this.messages.slice(-limit).map((m) => ({
      role: m.role,
      content: m.text,
    }));
  }
}
