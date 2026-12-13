import { ChatMessage } from '../providers/types';
import { compactOlderToolResults, stripToolCallBlocksForDisplay } from './promptMemory';
import { countMessagesTokensExact, countTextTokensExact } from './tokenizer';

export const CTX_BUCKETS = [4096, 6144, 8192, 12288, 16384, 32768] as const;

/**
 * Snaps an arbitrary context token target to a clean fixed bucket so Ollama's
 * llama-server preserves its KV cache instead of restarting for odd sizes.
 */
export function snapToCtxBucket(tokens: number, minBucket = 4096, maxBucket = 32768): number {
  const clamped = Math.max(minBucket, Math.min(maxBucket, Math.ceil(tokens)));
  for (const bucket of CTX_BUCKETS) {
    if (bucket >= clamped && bucket <= maxBucket) {
      return bucket;
    }
  }
  return maxBucket;
}

const toolTokenCache = new Map<string, number>();

/**
 * Estimates prompt tokens consumed by tool JSON definitions (serialized once per schema/model).
 */
export function estimateToolSchemaTokens(tools: unknown[] | undefined, modelId: string): number {
  if (!tools || tools.length === 0) {
    return 0;
  }
  const key = `${modelId}:${tools.length}`;
  const cached = toolTokenCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const serialized = JSON.stringify(tools);
  const tokens = countTextTokensExact(serialized, modelId).tokens + tools.length * 12;
  toolTokenCache.set(key, tokens);
  return tokens;
}

/**
 * Estimates full outbound prompt tokens including message framing, tool definitions,
 * and a 15% tokenizer margin for local GGUF/Qwen tokenizers over cl100k_base.
 */
export function estimateRequestPromptTokens(params: {
  messages: ChatMessage[];
  modelId: string;
  tools?: unknown[];
  route: 'local' | 'cloud';
  calibrationFactor?: number;
}): number {
  const msgTokens = countMessagesTokensExact(params.messages, params.modelId).tokens;
  const toolTokens = estimateToolSchemaTokens(params.tools, params.modelId);
  const rawTotal = msgTokens + toolTokens;
  const scale = params.calibrationFactor && Number.isFinite(params.calibrationFactor)
    ? Math.max(1.0, Math.min(1.8, params.calibrationFactor))
    : 1.0;
  return Math.ceil(rawTotal * scale);
}

/**
 * Finds the start index of the protected tail (`Task:\n` and mode/tool format rules)
 * inside the final user message so context trimming never deletes task or format instructions.
 */
function findProtectedTailStart(content: string): number {
  const taskIdx = content.lastIndexOf('\n\nTask:\n');
  if (taskIdx !== -1) {
    return taskIdx;
  }
  if (content.startsWith('Task:\n')) {
    return 0;
  }
  const markers = [
    '\n\nWhen proposing changes to an existing file,',
    '\n\nRespond ONLY with valid JSON matching this schema:',
    '\n\nRespond ONLY with valid JSON: {"tool":',
    '\n\nIf calling a tool via text, emit one',
  ];
  let earliest = -1;
  for (const m of markers) {
    const idx = content.lastIndexOf(m);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  return earliest;
}

function shrinkSectionBlock(block: string, maxBlockChars: number): string {
  if (block.length <= maxBlockChars) {
    return block;
  }
  const headChars = Math.max(120, Math.floor(maxBlockChars * 0.55));
  const tailChars = Math.max(80, maxBlockChars - headChars - 56);
  return `${block.slice(0, headChars)}\n[... trimmed to fit context budget ...]\n${block.slice(-tailChars)}`;
}

/**
 * Trims expendable context sections in the current user turn (`Workspace files`, `Open tabs`,
 * `Terminal output`, `Referenced file`, `Active file` middle lines) while ALWAYS keeping
 * `Task:\n...` and format/tool protocol footers at the end verbatim.
 */
export function trimUserContentPreservingTail(content: string, maxChars: number): string {
  if (content.length <= maxChars) {
    return content;
  }

  const tailStart = findProtectedTailStart(content);
  const head = tailStart >= 0 ? content.slice(0, tailStart) : '';
  const tail = tailStart >= 0 ? content.slice(tailStart) : content;

  if (tailStart < 0) {
    // No Task/rules footer found — shrink safely keeping start and end
    return shrinkSectionBlock(content, maxChars);
  }

  if (tail.length >= maxChars) {
    // Even the protected tail exceeds maxChars: keep the rules/task intact rather than chopping them off
    return tail;
  }

  const headBudget = Math.max(0, maxChars - tail.length);
  if (head.length <= headBudget) {
    return `${head}${tail}`;
  }

  // Split head into top-level double-newline sections and shrink oldest/lowest-priority first
  const sections = head.split('\n\n');
  const compressByPrefix = (prefix: string, replacement: string): boolean => {
    let changed = false;
    for (let i = 0; i < sections.length; i++) {
      if (sections[i].startsWith(prefix) && sections[i].length > replacement.length) {
        sections[i] = replacement;
        changed = true;
      }
    }
    return changed;
  };

  if (sections.join('\n\n').length > headBudget) {
    compressByPrefix('Workspace files:\n', 'Workspace files: [omitted for context budget]');
  }
  if (sections.join('\n\n').length > headBudget) {
    compressByPrefix('Open tabs:\n', 'Open tabs: [omitted for context budget]');
  }
  if (sections.join('\n\n').length > headBudget) {
    compressByPrefix('Recent session journal', 'Recent session journal: [omitted for context budget]');
  }
  if (sections.join('\n\n').length > headBudget) {
    for (let i = 0; i < sections.length; i++) {
      if (sections[i].startsWith('Referenced file ')) {
        const firstLine = sections[i].split('\n')[0];
        sections[i] = `${firstLine} [omitted for context budget]`;
      }
    }
  }
  if (sections.join('\n\n').length > headBudget) {
    for (let i = 0; i < sections.length; i++) {
      if (sections[i].startsWith('Failing terminal output')) {
        sections[i] = shrinkSectionBlock(sections[i], Math.min(800, Math.max(220, Math.floor(headBudget * 0.4))));
      }
    }
  }
  let joinedHead = sections.join('\n\n');
  if (joinedHead.length > headBudget) {
    // Keep as much of Active file as fits headBudget
    joinedHead = headBudget > 160
      ? shrinkSectionBlock(joinedHead, headBudget)
      : '[Earlier context trimmed to fit context budget]';
  }

  return `${joinedHead}${tail}`;
}

export interface BudgetPromptResult {
  messages: ChatMessage[];
  estimatedTokens: number;
  safeInputBudget: number;
  usageRatio: number;
  isLongContext: boolean;
  shrunk: boolean;
  compactedToolOutputs: boolean;
  droppedHistoryCount: number;
  trimmedCurrentUserContext: boolean;
}

/**
 * Enforces a hard pre-flight token budget against `numCtx` before sending to Ollama/cloud:
 * 1. Returns `messages` byte-identical when already within budget (preserves KV cache).
 * 2. Shrinks in fixed priority order: older tool results -> older history -> current user context middle.
 * 3. NEVER drops `messages[0]` (system rules) or the `Task:` / format rules tail of the current turn.
 */
export function budgetPromptMessages(params: {
  messages: ChatMessage[];
  modelId: string;
  numCtx: number;
  numPredict: number;
  tools?: unknown[];
  route: 'local' | 'cloud';
  calibrationFactor?: number;
  forceAggressiveShrink?: boolean;
}): BudgetPromptResult {
  const reserveOutput = Math.min(Math.max(384, Math.round(params.numPredict * 0.5)), Math.floor(params.numCtx * 0.25));
  // Target <= 82% of numCtx pre-flight so prompt_eval_count stays cleanly outside 15% of numCtx.
  const safeInputBudget = Math.max(512, Math.min(Math.floor(params.numCtx * 0.82), params.numCtx - reserveOutput));
  const targetBudget = params.forceAggressiveShrink
    ? Math.max(512, Math.floor(safeInputBudget * 0.7))
    : safeInputBudget;

  const estimate = (msgs: ChatMessage[]) =>
    estimateRequestPromptTokens({
      messages: msgs,
      modelId: params.modelId,
      tools: params.tools,
      route: params.route,
      calibrationFactor: params.calibrationFactor,
    });

  let working = params.messages;
  let currentEst = estimate(working);
  const initialEst = currentEst;
  let compactedToolOutputs = false;
  let droppedHistoryCount = 0;
  let trimmedCurrentUserContext = false;

  if (!params.forceAggressiveShrink && currentEst <= safeInputBudget) {
    const usageRatio = currentEst / Math.max(1, params.numCtx);
    return {
      messages: working,
      estimatedTokens: currentEst,
      safeInputBudget,
      usageRatio,
      isLongContext: usageRatio >= 0.75,
      shrunk: false,
      compactedToolOutputs: false,
      droppedHistoryCount: 0,
      trimmedCurrentUserContext: false,
    };
  }

  // Step 1: Compact older tool outputs (2 -> 1 -> 0 recent verbatim)
  for (const keepTools of [2, 1, 0]) {
    const compacted = compactOlderToolResults(working, keepTools);
    if (compacted !== working) {
      working = compacted;
      compactedToolOutputs = true;
      currentEst = estimate(working);
      if (currentEst <= targetBudget) break;
    }
  }

  // Step 2: Drop oldest middle messages (between system[0] and current turn[last])
  if (currentEst > targetBudget && working.length > 2) {
    const sys = working[0];
    const currentTurn = working[working.length - 1];
    const middle = working.slice(1, -1);

    // Protect current-run assistant/tool/feedback tail if inside an Agent multi-step run:
    // keep stripping from index 0 (oldest chatHistory turns first).
    while (middle.length > 0 && currentEst > targetBudget) {
      middle.shift();
      droppedHistoryCount++;
      // Avoid orphan leading assistant/tool message if possible
      if (middle.length > 0 && middle[0].role === 'tool') {
        middle.shift();
        droppedHistoryCount++;
      }
      working = [sys, ...middle, currentTurn];
      currentEst = estimate(working);
    }
  }

  // Step 3: Trim expendable middle context in task turn (and any oversized tool blobs) while keeping Task + format rules intact
  if (currentEst > targetBudget && working.length >= 2) {
    const taskMsgIdx = [...working]
      .reverse()
      .findIndex((m) => m.role === 'user' && (m.content.includes('\n\nTask:\n') || m.content.startsWith('Task:\n')));
    const targetIdx = taskMsgIdx >= 0 ? working.length - 1 - taskMsgIdx : working.length - 1;
    const targetMsg = working[targetIdx];
    const overTokens = Math.max(100, currentEst - targetBudget + 128);
    const maxChars = Math.max(320, targetMsg.content.length - overTokens * 3);
    const nextContent = trimUserContentPreservingTail(targetMsg.content, maxChars);
    if (nextContent !== targetMsg.content) {
      working = working.map((m, idx) => (idx === targetIdx ? { ...m, content: nextContent } : m));
      trimmedCurrentUserContext = true;
      currentEst = estimate(working);
    }
    if (currentEst > targetBudget && targetIdx < working.length - 1) {
      working = working.map((m, idx) =>
        idx > targetIdx && m.content.length > 900
          ? { ...m, content: shrinkSectionBlock(m.content, 700) }
          : m,
      );
      currentEst = estimate(working);
    }
  }

  const usageRatio = Math.max(initialEst, currentEst) / Math.max(1, params.numCtx);
  return {
    messages: working,
    estimatedTokens: currentEst,
    safeInputBudget,
    usageRatio,
    isLongContext: usageRatio >= 0.75 || droppedHistoryCount > 0 || trimmedCurrentUserContext,
    shrunk: compactedToolOutputs || droppedHistoryCount > 0 || trimmedCurrentUserContext,
    compactedToolOutputs,
    droppedHistoryCount,
    trimmedCurrentUserContext,
  };
}

/**
 * Strips mode-specific protocol payloads (SEARCH/REPLACE blocks, JSON edit objects, raw ```tool blocks)
 * from older chat history turns when entering a mode where those artifacts would mislead the model.
 */
export function sanitizeHistoryForMode(
  messages: ChatMessage[],
  targetMode: 'ask' | 'edit' | 'agent',
): ChatMessage[] {
  return messages
    .map((m) => {
      if (m.role !== 'assistant') {
        return m;
      }
      let content = stripToolCallBlocksForDisplay(m.content);
      const rawTrimmed = content.trim();
      if (rawTrimmed.startsWith('{') && /"tool"\s*:\s*"/.test(rawTrimmed)) {
        content = '[Earlier agent JSON turn omitted]';
      }
      if (targetMode !== 'edit') {
        content = content.replace(
          /<<<<<<< SEARCH[\s\S]*?>>>>>>> REPLACE/g,
          '[Earlier file edit block omitted]',
        );
        content = content.replace(
          /<<<NEW_FILE\s+path="[^"]*">>>[\s\S]*?<<<END_NEW_FILE>>>/g,
          '[Earlier new file block omitted]',
        );
        const trimmed = content.trim();
        if (trimmed.startsWith('{') && /"edits"\s*:\s*\[/.test(trimmed)) {
          content = '[Earlier structured JSON edit applied/proposed]';
        }
      }
      content = content.replace(/\n{3,}/g, '\n\n').trim();
      return content ? { ...m, content } : { ...m, content: '[Tool action completed]' };
    });
}
