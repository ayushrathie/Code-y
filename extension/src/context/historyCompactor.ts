import * as os from 'node:os';
import { ChatMessage, ComputeProvider } from '../providers/types';
import { stripSecrets } from '../storage/sanitizer';

export interface PinnedFacts {
  touchedFiles: string[];
  decisions: string[];
  unresolvedErrors: string[];
  userConstraints: string[];
}

export interface HistoryCompactorOptions {
  keepRecentTurns?: number;
  epochSizeTurns?: number;
  maxSummaryChars?: number;
  minFreeMemoryMb?: number;
}

interface PendingBackgroundSummary {
  coveredCount: number;
  text: string;
}

interface FrozenEpochSnapshot {
  coveredCount: number;
  pinnedBlock: string;
  summaryMessage: ChatMessage;
}

const FILE_PATH_RE = /\b(?:src|app|lib|test|tests|docs|packaging|extension)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9_-]+|\b[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|py|go|rs|json|sh|md)\b/g;
const CONSTRAINT_RE = /\b(?:must|never|do\s+not|don't|always|keep\s+.+\s+intact|without\s+breaking|only\s+use|respect\s+privacy)\b/i;
const ERROR_LINE_RE = /\b(?:TypeError|ReferenceError|SyntaxError|AssertionError|Error:|FATAL|Exception:|failed|reverted)\b/i;

function pushUniqueCapped(target: string[], item: string, maxItems = 12): void {
  const clean = stripSecrets(item).trim().replace(/\s+/g, ' ').slice(0, 180);
  if (!clean || target.includes(clean)) return;
  target.push(clean);
  if (target.length > maxItems) {
    target.shift();
  }
}

/**
 * Extracts touched file paths, accepted/rejected decisions, unresolved errors, and
 * user-stated constraints from a list of chat messages.
 */
export function extractPinnedFacts(
  messages: ChatMessage[],
  existing?: PinnedFacts,
): PinnedFacts {
  const facts: PinnedFacts = {
    touchedFiles: [...(existing?.touchedFiles ?? [])],
    decisions: [...(existing?.decisions ?? [])],
    unresolvedErrors: [...(existing?.unresolvedErrors ?? [])],
    userConstraints: [...(existing?.userConstraints ?? [])],
  };

  for (const m of messages) {
    FILE_PATH_RE.lastIndex = 0;
    let fileMatch: RegExpExecArray | null;
    while ((fileMatch = FILE_PATH_RE.exec(m.content)) !== null) {
      pushUniqueCapped(facts.touchedFiles, fileMatch[0], 16);
    }

    const lines = m.content.split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (m.role === 'user' && CONSTRAINT_RE.test(line)) {
        pushUniqueCapped(facts.userConstraints, line, 10);
      }
      if (ERROR_LINE_RE.test(line)) {
        pushUniqueCapped(facts.unresolvedErrors, line, 8);
      }
      if (/^(?:Accepted|Rejected|Reverted|Applied|Decision:)/i.test(line)) {
        pushUniqueCapped(facts.decisions, line, 10);
      }
    }
  }
  return facts;
}

export function formatPinnedFactsBlock(facts: PinnedFacts): string {
  const sections: string[] = [];
  if (facts.touchedFiles.length > 0) {
    sections.push(`Files: ${facts.touchedFiles.join(', ')}`);
  }
  if (facts.decisions.length > 0) {
    sections.push(`Decisions: ${facts.decisions.join(' | ')}`);
  }
  if (facts.unresolvedErrors.length > 0) {
    sections.push(`Open errors: ${facts.unresolvedErrors.join(' | ')}`);
  }
  if (facts.userConstraints.length > 0) {
    sections.push(`Constraints: ${facts.userConstraints.join(' | ')}`);
  }
  return sections.join('\n');
}

/**
 * Deterministic zero-network fallback summary preserving pinned facts cleanly.
 */
export function buildDeterministicHistorySummary(
  olderMessages: ChatMessage[],
  facts: PinnedFacts,
  maxChars = 1400,
): string {
  const pinned = formatPinnedFactsBlock(facts);
  const digestLines: string[] = [];
  for (let i = 0; i < olderMessages.length; i++) {
    const m = olderMessages[i];
    const first = stripSecrets(m.content).replace(/\s+/g, ' ').trim().slice(0, 95);
    if (first) {
      digestLines.push(`- ${m.role}: ${first}`);
    }
  }

  const header = `[Compacted earlier session (${Math.ceil(olderMessages.length / 2)} turns)]`;
  const pinnedSection = pinned ? `\nPinned state:\n${pinned}` : '';
  const availForDigest = Math.max(120, maxChars - header.length - pinnedSection.length - 32);
  let digest = digestLines.join('\n');
  if (digest.length > availForDigest) {
    digest = `${digest.slice(0, availForDigest - 24)}\n[... older turns trimmed ...]`;
  }
  return `${header}${pinnedSection}\nSummary:\n${digest}`.trim();
}

/**
 * Epoch-aligned history compactor:
 * - Never blocks cloud requests (getHistoryMessages is strictly synchronous).
 * - Keeps the last N turns verbatim and retains older turns byte-identically between epochs.
 * - Background summarization with a local model runs ONLY after turns complete and is
 *   adopted only at the next epoch boundary when RAM and routing mode permit.
 */
export class HistoryCompactor {
  private readonly keepRecentMessages: number;
  private readonly epochMessages: number;
  private readonly maxSummaryChars: number;
  private readonly minFreeMemoryMb: number;

  private pinned: PinnedFacts = {
    touchedFiles: [],
    decisions: [],
    unresolvedErrors: [],
    userConstraints: [],
  };
  private frozenEpoch?: FrozenEpochSnapshot;
  private pendingSummary?: PendingBackgroundSummary;
  private backgroundInFlight?: Promise<void>;

  constructor(opts: HistoryCompactorOptions = {}) {
    const keepTurns = Math.max(1, opts.keepRecentTurns ?? 4);
    const epochTurns = Math.max(2, opts.epochSizeTurns ?? 4);
    this.keepRecentMessages = keepTurns * 2;
    this.epochMessages = epochTurns * 2;
    this.maxSummaryChars = Math.max(400, opts.maxSummaryChars ?? 1400);
    this.minFreeMemoryMb = Math.max(256, opts.minFreeMemoryMb ?? 1536);
  }

  reset(): void {
    this.pinned = {
      touchedFiles: [],
      decisions: [],
      unresolvedErrors: [],
      userConstraints: [],
    };
    this.frozenEpoch = undefined;
    this.pendingSummary = undefined;
    this.backgroundInFlight = undefined;
  }

  pinFile(filePath: string): void {
    pushUniqueCapped(this.pinned.touchedFiles, filePath, 16);
  }

  pinDecision(decision: string): void {
    pushUniqueCapped(this.pinned.decisions, decision, 10);
  }

  pinError(errorText: string): void {
    pushUniqueCapped(this.pinned.unresolvedErrors, errorText, 8);
  }

  pinConstraint(constraint: string): void {
    pushUniqueCapped(this.pinned.userConstraints, constraint, 10);
  }

  getPinnedFacts(): PinnedFacts {
    return {
      touchedFiles: [...this.pinned.touchedFiles],
      decisions: [...this.pinned.decisions],
      unresolvedErrors: [...this.pinned.unresolvedErrors],
      userConstraints: [...this.pinned.userConstraints],
    };
  }

  hasPendingSummaryReady(): boolean {
    return Boolean(this.pendingSummary);
  }

  getFrozenEpochCoveredCount(): number {
    return this.frozenEpoch?.coveredCount ?? 0;
  }

  /**
   * Builds a deterministic carry-over summary preserving touched files, decisions,
   * open errors, and user constraints for starting a fresh chat session.
   */
  buildCarryOverSummary(allMessages: ChatMessage[]): string {
    const combinedFacts = extractPinnedFacts(allMessages, this.pinned);
    return buildDeterministicHistorySummary(allMessages, combinedFacts, this.maxSummaryChars);
  }

  /**
   * Synchronously builds prompt history. Between epoch boundaries, `frozenEpoch.summaryMessage`
   * and retained messages remain byte-identical so prompt caching keeps hitting.
   */
  getHistoryMessages(allMessages: ChatMessage[]): ChatMessage[] {
    if (allMessages.length <= this.keepRecentMessages) {
      return [...allMessages];
    }

    const overflow = allMessages.length - this.keepRecentMessages;
    const targetCovered = Math.floor(overflow / this.epochMessages) * this.epochMessages;

    if (targetCovered <= 0) {
      return [...allMessages];
    }

    if (!this.frozenEpoch || targetCovered > this.frozenEpoch.coveredCount) {
      const olderSlice = allMessages.slice(0, targetCovered);
      this.pinned = extractPinnedFacts(olderSlice, this.pinned);
      const pinnedBlock = formatPinnedFactsBlock(this.pinned);

      let summaryText: string;
      if (this.pendingSummary && this.pendingSummary.coveredCount === targetCovered) {
        summaryText = pinnedBlock
          ? `${this.pendingSummary.text}\n\nPinned state:\n${pinnedBlock}`
          : this.pendingSummary.text;
        this.pendingSummary = undefined;
      } else {
        summaryText = buildDeterministicHistorySummary(
          olderSlice,
          this.pinned,
          this.maxSummaryChars,
        );
      }

      this.frozenEpoch = {
        coveredCount: targetCovered,
        pinnedBlock,
        summaryMessage: { role: 'assistant', content: summaryText },
      };
    }

    return [
      this.frozenEpoch.summaryMessage,
      ...allMessages.slice(this.frozenEpoch.coveredCount),
    ];
  }

  /**
   * Triggers background local summarization after a turn finishes (fire-and-forget).
   * Skips local inference under cloud-only mode, high memory pressure, or when no local
   * model is currently loaded/warm so a model is never cold-loaded just to compact history.
   */
  scheduleBackgroundCompaction(params: {
    allMessages: ChatMessage[];
    routeMode: 'auto' | 'local' | 'cloud';
    localProvider?: ComputeProvider;
    localModel?: string;
    hasWarmLocalModel: () => Promise<boolean>;
    hasForegroundActive?: () => boolean;
    freeMemoryMb?: () => number;
    numCtx?: number;
    onError?: (err: unknown) => void;
  }): Promise<boolean> {
    if (this.backgroundInFlight || params.hasForegroundActive?.()) {
      return Promise.resolve(Boolean(this.pendingSummary));
    }

    const nextCovered = (this.frozenEpoch?.coveredCount ?? 0) + this.epochMessages;
    if (
      params.allMessages.length < nextCovered ||
      this.pendingSummary?.coveredCount === nextCovered
    ) {
      return Promise.resolve(false);
    }

    if (params.routeMode === 'cloud' || !params.localProvider || !params.localModel) {
      return Promise.resolve(false);
    }

    const freeMb = params.freeMemoryMb
      ? params.freeMemoryMb()
      : Math.round(os.freemem() / (1024 * 1024));
    if (freeMb < this.minFreeMemoryMb) {
      return Promise.resolve(false);
    }

    const run = (async () => {
      try {
        if (params.hasForegroundActive?.()) {
          return;
        }
        const isWarm = await params.hasWarmLocalModel();
        if (!isWarm || params.hasForegroundActive?.()) {
          return;
        }
        const olderSlice = params.allMessages.slice(0, nextCovered);
        const extracted = extractPinnedFacts(olderSlice, this.pinned);
        this.pinned = extracted;

        const transcript = olderSlice
          .map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 400)}`)
          .join('\n');

        let llmSummary = '';
        for await (const ev of params.localProvider!.stream(
          [
            {
              role: 'system',
              content:
                'Summarize this coding conversation concisely in 4-6 bullet points. Preserve file names, decisions, errors, and user constraints.',
            },
            { role: 'user', content: transcript },
          ],
          {
            model: params.localModel!,
            numCtx: params.numCtx ?? 6144,
            numPredict: 220,
            temperature: 0,
            think: false,
          },
        )) {
          if (params.hasForegroundActive?.()) {
            return;
          }
          if (ev.type === 'delta') {
            llmSummary += ev.text;
          }
        }

        const clean = stripSecrets(llmSummary).trim().slice(0, this.maxSummaryChars);
        if (clean) {
          this.pendingSummary = {
            coveredCount: nextCovered,
            text: `[Compacted earlier session (${Math.ceil(nextCovered / 2)} turns)]\n${clean}`,
          };
        }
      } catch (err) {
        params.onError?.(err);
      } finally {
        this.backgroundInFlight = undefined;
      }
    })();

    this.backgroundInFlight = run;
    return run.then(() => Boolean(this.pendingSummary));
  }
}
