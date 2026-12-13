import * as crypto from 'node:crypto';
import { ChatMessage } from '../providers/types';

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export interface DeduplicationStats {
  workspaceDeduplicated: boolean;
  activeFileDeduplicated: boolean;
  estimatedTokensSaved: number;
}

/**
 * Tracks what workspace/file context has already been sent in the active chat session
 * so follow-up turns do not waste tokens repeating unchanged files and directory trees.
 */
export class SessionPromptMemory {
  private lastWorkspaceHash?: string;
  private lastWorkspaceSample?: string;
  private lastActiveFileKey?: string;
  private lastActiveFileHash?: string;
  private lastActiveCodeSample?: string;
  private lastEpochCount?: number;
  private readonly sentMentionHashes = new Map<string, { hash: string; sample: string }>();

  reset(): void {
    this.lastWorkspaceHash = undefined;
    this.lastWorkspaceSample = undefined;
    this.lastActiveFileKey = undefined;
    this.lastActiveFileHash = undefined;
    this.lastActiveCodeSample = undefined;
    this.sentMentionHashes.clear();
  }

  /**
   * Clears remembered dedupe hashes at every history compaction epoch boundary so ranges
   * and workspace context are re-sent in full at the start of the new epoch.
   */
  syncEpoch(epochCoveredCount: number): boolean {
    if (this.lastEpochCount !== undefined && epochCoveredCount !== this.lastEpochCount) {
      this.reset();
      this.lastEpochCount = epochCoveredCount;
      return true;
    }
    this.lastEpochCount = epochCoveredCount;
    return false;
  }

  invalidateFile(relPath: string): void {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lower = normalized.toLowerCase();
    if (this.lastActiveFileKey) {
      const colonIdx = this.lastActiveFileKey.lastIndexOf(':');
      const storedPath = (colonIdx >= 0 ? this.lastActiveFileKey.slice(0, colonIdx) : this.lastActiveFileKey)
        .replace(/\\/g, '/')
        .replace(/^\.\//, '')
        .toLowerCase();
      if (storedPath === lower) {
        this.lastActiveFileHash = undefined;
        this.lastActiveCodeSample = undefined;
      }
    }
    for (const k of Array.from(this.sentMentionHashes.keys())) {
      const normK = k.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (normK === lower) {
        this.sentMentionHashes.delete(k);
      }
    }
  }

  checkAndRemember(params: {
    workspaceFiles: string[];
    activeFilePath?: string;
    windowStartLine?: number;
    windowEndLine?: number;
    windowedCode?: string;
    mentionedFiles?: Array<{ path: string; content: string }>;
    retainedHistory?: ChatMessage[];
  }): {
    skipWorkspaceFiles: boolean;
    skipActiveFileContent: boolean;
    unchangedMentions: Set<string>;
    stats: DeduplicationStats;
  } {
    let savedChars = 0;
    const retainedText = params.retainedHistory
      ? params.retainedHistory.map((m) => m.content).join('\n')
      : undefined;
    const isStillInHistory = (sample?: string): boolean => {
      if (retainedText === undefined) return true;
      if (!sample) return false;
      return retainedText.includes(sample);
    };

    const wsPayload = params.workspaceFiles.slice(0, 80).join('\n');
    const wsHash = wsPayload ? sha1(wsPayload) : undefined;
    const wsSample = wsPayload ? `Workspace files:\n${params.workspaceFiles.slice(0, 3).join('\n')}` : '';
    const skipWorkspaceFiles = Boolean(
      wsHash &&
        wsHash === this.lastWorkspaceHash &&
        isStillInHistory(this.lastWorkspaceSample),
    );
    if (skipWorkspaceFiles) {
      savedChars += wsPayload.length;
    } else if (wsHash) {
      this.lastWorkspaceHash = wsHash;
      this.lastWorkspaceSample = wsSample;
    }

    let skipActiveFileContent = false;
    if (params.activeFilePath && params.windowedCode !== undefined) {
      const key = `${params.activeFilePath}:${params.windowStartLine ?? 1}-${params.windowEndLine ?? 1}`;
      const codeHash = sha1(params.windowedCode);
      const codeSample = params.windowedCode.trim().slice(0, 140);
      if (
        key === this.lastActiveFileKey &&
        codeHash === this.lastActiveFileHash &&
        isStillInHistory(this.lastActiveCodeSample)
      ) {
        skipActiveFileContent = true;
        savedChars += params.windowedCode.length;
      } else {
        this.lastActiveFileKey = key;
        this.lastActiveFileHash = codeHash;
        this.lastActiveCodeSample = codeSample;
      }
    }

    const unchangedMentions = new Set<string>();
    for (const mf of params.mentionedFiles ?? []) {
      const h = sha1(mf.content);
      const sample = mf.content.trim().slice(0, 140);
      const prev = this.sentMentionHashes.get(mf.path);
      if (prev && prev.hash === h && isStillInHistory(prev.sample)) {
        unchangedMentions.add(mf.path);
        savedChars += mf.content.length;
      } else {
        this.sentMentionHashes.set(mf.path, { hash: h, sample });
      }
    }

    return {
      skipWorkspaceFiles,
      skipActiveFileContent,
      unchangedMentions,
      stats: {
        workspaceDeduplicated: skipWorkspaceFiles,
        activeFileDeduplicated: skipActiveFileContent,
        estimatedTokensSaved: Math.round(savedChars / 4),
      },
    };
  }
}

/**
 * Compacts older tool-result messages inside the multi-step agent loop so steps 3..8
 * keep only a 1-line memory summary of earlier reads/searches instead of re-sending 16 KB blobs.
 */
export function compactOlderToolResults(
  messages: ChatMessage[],
  keepRecentToolMessages = 2,
): ChatMessage[] {
  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (
      m.role === 'tool' ||
      (m.role === 'user' && m.content.startsWith('Tool result for '))
    ) {
      toolIndices.push(i);
    }
  }

  if (toolIndices.length <= keepRecentToolMessages) {
    return messages;
  }

  const toCompact = new Set(toolIndices.slice(0, toolIndices.length - keepRecentToolMessages));
  return messages.map((m, idx) => {
    if (!toCompact.has(idx)) {
      return m;
    }
    const firstLine = m.content.split('\n')[0].slice(0, 120);
    const lineCount = m.content.split('\n').length;
    return {
      ...m,
      content: `[Memory: ${m.name ?? 'tool'} output already processed (${lineCount} lines: ${firstLine})]`,
    };
  });
}

/**
 * Strips raw ```tool ... ``` fenced blocks from visible chat display text once parsed into the activity timeline.
 */
export function stripToolCallBlocksForDisplay(rawText: string): string {
  return rawText
    .replace(/```tool\s*\n[\s\S]*?(?:```|$)/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
