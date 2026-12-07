import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractPinnedFacts,
  HistoryCompactor,
} from '../src/context/historyCompactor';
import { buildMessages } from '../src/context/promptBuilder';
import { ChatMessage, ComputeProvider } from '../src/providers/types';

function makeConversation(turnCount: number): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  for (let i = 1; i <= turnCount; i++) {
    msgs.push({
      role: 'user',
      content: `Turn ${i}: inspect src/module_${i}.ts; always preserve backwards compatibility.`,
    });
    msgs.push({
      role: 'assistant',
      content: `Completed analysis for src/module_${i}.ts cleanly.`,
    });
  }
  return msgs;
}

test('historyCompactor retains last N turns verbatim, stays byte-identical between epochs, and adopts summary at next epoch boundary', async () => {
  const compactor = new HistoryCompactor({
    keepRecentTurns: 2, // 4 messages verbatim
    epochSizeTurns: 4, // compact every 8 messages (4 turns)
  });

  // Turns 1..5 -> overflow is <= 6 (< 8), so no compaction yet; strictly verbatim
  const turn5 = makeConversation(5);
  assert.equal(compactor.getHistoryMessages(turn5).length, 10);
  assert.equal(compactor.getFrozenEpochCoveredCount(), 0);

  // Schedule background summarization at turn 5 (10 msgs >= 8 msgs covered for epoch 1)
  let localCalls = 0;
  const mockLocalProvider: ComputeProvider = {
    id: 'mock-local',
    listModels: async () => [],
    async *stream() {
      localCalls++;
      yield {
        type: 'delta',
        text: '- Summarized turns 1-4 cleanly via local model.',
      };
      yield { type: 'done', promptTokens: 120, completionTokens: 16 };
    },
  };

  const ready = await compactor.scheduleBackgroundCompaction({
    allMessages: turn5,
    routeMode: 'auto',
    localProvider: mockLocalProvider,
    localModel: 'qwen2.5-coder:7b',
    hasWarmLocalModel: async () => true,
    freeMemoryMb: () => 4096,
  });
  assert.equal(ready, true);
  assert.equal(localCalls, 1);

  // Turn 6 hits epoch boundary 1 (12 msgs -> overflow 8 == epoch 1!) -> adopts ready LLM summary
  const turn6 = makeConversation(6);
  const histAtTurn6 = compactor.getHistoryMessages(turn6);
  assert.equal(compactor.getFrozenEpochCoveredCount(), 8);
  assert.equal(histAtTurn6.length, 5); // 1 frozen summary + turns 5..6 (4 msgs)
  assert.ok(histAtTurn6[0].content.includes('Summarized turns 1-4 cleanly via local model.'));
  const frozenEpoch1Content = histAtTurn6[0].content;

  // Turn 7 stays inside epoch 1 (overflow = 10 -> floor(10/8)*8 = 8):
  // retained prefix (summary + turns 5..6) MUST stay byte-identical between boundaries!
  const turn7 = makeConversation(7);
  const histAtTurn7 = compactor.getHistoryMessages(turn7);
  assert.equal(histAtTurn7.length, 7); // 1 frozen summary + turns 5..7 (6 msgs)
  assert.equal(histAtTurn7[0].content, frozenEpoch1Content);
  assert.deepEqual(histAtTurn7.slice(0, 5), histAtTurn6);
});

test('historyCompactor falls back deterministically when summary is not ready and preserves pinned facts', () => {
  const compactor = new HistoryCompactor({
    keepRecentTurns: 2,
    epochSizeTurns: 4,
  });

  const msgs: ChatMessage[] = [
    {
      role: 'user',
      content: 'Update src/billing/tax.ts. You must never change public export names.',
    },
    {
      role: 'assistant',
      content: 'Accepted edit to src/billing/tax.ts.\nTypeError: taxRate is undefined on line 19',
    },
    ...makeConversation(6).slice(2),
  ];

  // Cross epoch 1 synchronously without waiting for any background summary
  const compacted = compactor.getHistoryMessages(msgs);
  assert.equal(compactor.getFrozenEpochCoveredCount(), 8);
  assert.ok(compacted[0].content.includes('Pinned state:'));
  assert.ok(compacted[0].content.includes('src/billing/tax.ts'));
  assert.ok(compacted[0].content.includes('Accepted edit to src/billing/tax.ts.'));
  assert.ok(compacted[0].content.includes('TypeError: taxRate is undefined'));
  assert.ok(compacted[0].content.includes('You must never change public export names.'));

  const facts = extractPinnedFacts(msgs);
  assert.ok(facts.touchedFiles.includes('src/billing/tax.ts'));
  assert.ok(facts.userConstraints.length >= 1);
  assert.ok(facts.unresolvedErrors.some((e) => e.includes('TypeError')));
});

test('historyCompactor skips local model under high RAM pressure, cloud-only mode, or cold model without blocking', async () => {
  let streamCalls = 0;
  const mockLocal: ComputeProvider = {
    id: 'mock-local',
    listModels: async () => [],
    async *stream() {
      streamCalls++;
      yield { type: 'delta', text: 'should not run' };
      yield { type: 'done' };
    },
  };
  const turn5 = makeConversation(5);

  const compCloudOnly = new HistoryCompactor({ keepRecentTurns: 2, epochSizeTurns: 4 });
  assert.equal(
    await compCloudOnly.scheduleBackgroundCompaction({
      allMessages: turn5,
      routeMode: 'cloud',
      localProvider: mockLocal,
      localModel: 'qwen2.5-coder:7b',
      hasWarmLocalModel: async () => true,
      freeMemoryMb: () => 4096,
    }),
    false,
  );

  const compLowRam = new HistoryCompactor({
    keepRecentTurns: 2,
    epochSizeTurns: 4,
    minFreeMemoryMb: 1536,
  });
  assert.equal(
    await compLowRam.scheduleBackgroundCompaction({
      allMessages: turn5,
      routeMode: 'auto',
      localProvider: mockLocal,
      localModel: 'qwen2.5-coder:7b',
      hasWarmLocalModel: async () => true,
      freeMemoryMb: () => 800,
    }),
    false,
  );

  const compColdModel = new HistoryCompactor({ keepRecentTurns: 2, epochSizeTurns: 4 });
  assert.equal(
    await compColdModel.scheduleBackgroundCompaction({
      allMessages: turn5,
      routeMode: 'auto',
      localProvider: mockLocal,
      localModel: 'qwen2.5-coder:7b',
      hasWarmLocalModel: async () => false,
      freeMemoryMb: () => 4096,
    }),
    false,
  );

  assert.equal(streamCalls, 0);
});

test('buildMessages preserves compacted summary prefix when preserveFullHistory is true', () => {
  const compactor = new HistoryCompactor({ keepRecentTurns: 2, epochSizeTurns: 4 });
  const msgs = makeConversation(6); // 12 messages -> 1 summary + 4 recent = 5 history messages
  const compacted = compactor.getHistoryMessages(msgs);
  assert.equal(compacted.length, 5);
  assert.ok(compacted[0].content.startsWith('[Compacted earlier session'));

  const promptMessages = buildMessages({
    userPrompt: 'Apply the fix',
    context: { openTabs: [], workspaceFiles: [] },
    history: compacted,
    preserveFullHistory: true,
    expectEdit: false,
  });

  // system + 5 compacted history messages + current user = 7
  assert.equal(promptMessages.length, 7);
  assert.ok(promptMessages[1].content.startsWith('[Compacted earlier session'));
});
