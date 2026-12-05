import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compactOlderToolResults,
  SessionPromptMemory,
  stripToolCallBlocksForDisplay,
} from '../src/context/promptMemory';
import { buildMessages } from '../src/context/promptBuilder';
import { ChatMessage } from '../src/providers/types';

test('SessionPromptMemory deduplicates unchanged workspace, active window, and @file mentions', () => {
  const mem = new SessionPromptMemory();
  const baseInput = {
    workspaceFiles: ['src/a.ts', 'src/b.ts'],
    activeFilePath: 'src/a.ts',
    windowStartLine: 1,
    windowEndLine: 40,
    windowedCode: 'export const a = 1;\n'.repeat(10),
    mentionedFiles: [{ path: 'src/b.ts', content: 'export const b = 2;\n'.repeat(8) }],
  };

  // Turn 1: nothing sent yet
  const turn1 = mem.checkAndRemember(baseInput);
  assert.equal(turn1.skipWorkspaceFiles, false);
  assert.equal(turn1.skipActiveFileContent, false);
  assert.equal(turn1.unchangedMentions.size, 0);
  assert.equal(turn1.stats.estimatedTokensSaved, 0);

  // Turn 2: identical context -> all deduplicated
  const turn2 = mem.checkAndRemember(baseInput);
  assert.equal(turn2.skipWorkspaceFiles, true);
  assert.equal(turn2.skipActiveFileContent, true);
  assert.equal(turn2.unchangedMentions.has('src/b.ts'), true);
  assert.ok(turn2.stats.estimatedTokensSaved > 50);

  // Invalidate active file after an edit -> next turn resends it while keeping workspace/mention deduped
  mem.invalidateFile('src/a.ts');
  const turn3 = mem.checkAndRemember(baseInput);
  assert.equal(turn3.skipWorkspaceFiles, true);
  assert.equal(turn3.skipActiveFileContent, false);
  assert.equal(turn3.unchangedMentions.has('src/b.ts'), true);

  // Reset clears all session memory
  mem.reset();
  const turn4 = mem.checkAndRemember(baseInput);
  assert.equal(turn4.skipWorkspaceFiles, false);
  assert.equal(turn4.skipActiveFileContent, false);
  assert.equal(turn4.unchangedMentions.size, 0);
});

test('compactOlderToolResults retains latest N tool outputs verbatim and summarizes older ones', () => {
  const messages: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'fix bug' },
    { role: 'assistant', content: 'calling read_file 1' },
    { role: 'tool', name: 'read_file', content: 'line1\nline2\nline3\nline4' },
    { role: 'assistant', content: 'calling search_text' },
    { role: 'user', content: 'Tool result for search_text:\nmatch A\nmatch B' },
    { role: 'assistant', content: 'calling read_file 2' },
    { role: 'tool', name: 'read_file', content: 'recent tool 1' },
    { role: 'assistant', content: 'calling read_file 3' },
    { role: 'user', content: 'Tool result for read_file:\nrecent tool 2' },
  ];

  const compacted = compactOlderToolResults(messages, 2);
  assert.match(compacted[3].content, /^\[Memory: read_file output already processed \(4 lines: line1\)\]$/);
  assert.match(compacted[5].content, /^\[Memory: tool output already processed \(3 lines: Tool result for search_text:\)\]$/);
  assert.equal(compacted[7].content, 'recent tool 1');
  assert.equal(compacted[9].content, 'Tool result for read_file:\nrecent tool 2');
});

test('stripToolCallBlocksForDisplay removes closed and streaming tool blocks cleanly', () => {
  const raw = [
    'Checking the router.',
    '```tool',
    '{"name":"read_file","arguments":{"path":"src/a.ts"}}',
    '```',
    '',
    '```tool',
    '{"name":"edit_file"',
  ].join('\n');

  assert.equal(stripToolCallBlocksForDisplay(raw), 'Checking the router.');
});

test('buildMessages preserves identical system prefix across turns while deduplicating user context', () => {
  const context = {
    workspaceName: 'demo',
    workspaceFiles: ['src/app.ts', 'src/util.ts'],
    openTabs: ['src/app.ts'],
    activeFilePath: 'src/app.ts',
    activeLanguageId: 'typescript',
    cursorLine: 10,
    windowStartLine: 1,
    windowEndLine: 20,
    totalLines: 20,
    windowedCode: 'export function run() { return 1; }',
    mentionedFiles: [{ path: 'src/util.ts', content: 'export const util = true;' }],
  };

  const m1 = buildMessages({
    context,
    userPrompt: 'Explain run()',
    projectNotesBlock: 'Project notes:\n- Uses TypeScript',
    expectEdit: false,
  });

  const m2 = buildMessages({
    context,
    userPrompt: 'Now optimize it',
    projectNotesBlock: 'Project notes:\n- Uses TypeScript',
    expectEdit: false,
    skipWorkspaceFiles: true,
    skipActiveFileContent: true,
    unchangedMentions: new Set(['src/util.ts']),
  });

  // System prompt stays byte-identical for Ollama KV cache hit
  assert.equal(m1[0].role, 'system');
  assert.equal(m1[0].content, m2[0].content);

  // Turn 1 includes full context; Turn 2 includes session memory placeholders
  assert.match(m1[1].content, /export function run/);
  assert.match(m2[1].content, /unchanged in session memory/);
  assert.match(m2[1].content, /Workspace files: \[unchanged \(2 files\) in session memory\]/);
  assert.doesNotMatch(m2[1].content, /export const util = true;/);
});
