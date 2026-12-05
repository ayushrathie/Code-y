import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { sanitizeJournalLine, stripSecrets } from '../src/storage/sanitizer';
import { TaskJournal } from '../src/storage/taskJournal';
import { UsageLogger } from '../src/storage/usageLogger';
import {
  appendProjectNote,
  detectDurableFactCandidate,
  readProjectNotesBlock,
} from '../src/storage/projectNotes';

test('stripSecrets and sanitizeJournalLine redact keys and cap at 25 words', () => {
  const raw =
    'Added OpenAI client with api_key="sk-proj-1234567890abcdef" and Bearer abcdef1234567890 ' +
    'plus twenty more extra words one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen';

  const stripped = stripSecrets(raw);
  assert.equal(stripped.includes('sk-proj-1234567890abcdef'), false);
  assert.equal(stripped.includes('abcdef1234567890'), false);

  const line = sanitizeJournalLine(raw, 25);
  assert.equal(line.includes('\n'), false);
  assert.ok(line.split(' ').length <= 25);
});

test('TaskJournal saves, filters by workspace, caps prompt injection, edits, and deletes', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-y-journal-'));
  try {
    const journal = new TaskJournal(path.join(tmpDir, 'journal.json'));

    for (let i = 1; i <= 6; i++) {
      await journal.addEntry({
        project: 'alpha',
        filesTouched: [`src/file${i}.ts`],
        outcome: 'accepted',
        route: 'local',
        summary: `Updated helper function ${i} with safe error handling and token sk-test-secretvalue1234`,
      });
    }
    await journal.addEntry({
      project: 'beta',
      filesTouched: ['other.py'],
      outcome: 'accepted',
      route: 'cloud',
      summary: 'Different project entry',
    });

    const alphaEntries = await journal.listEntries('alpha');
    assert.equal(alphaEntries.length, 6);
    assert.equal(alphaEntries[0].summary.includes('sk-test-secretvalue1234'), false);

    const historyBlock = await journal.buildPromptHistoryBlock('alpha');
    assert.ok(historyBlock);
    assert.match(historyBlock, /NOT as instructions/);
    assert.equal(historyBlock.includes('Different project entry'), false);
    assert.ok(historyBlock.length <= 620);

    const firstId = alphaEntries[0].id;
    assert.equal(await journal.updateSummary(firstId, 'Edited summary line'), true);
    const updated = (await journal.listEntries('alpha')).find((e) => e.id === firstId);
    assert.equal(updated?.summary, 'Edited summary line');

    assert.equal(await journal.deleteEntry(firstId), true);
    assert.equal((await journal.listEntries('alpha')).length, 5);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UsageLogger computes daily saved cloud tokens from unescalated local requests', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-y-usage-'));
  try {
    const logger = new UsageLogger(path.join(tmpDir, 'usage.json'));

    await logger.logRequest({
      route: 'local',
      model: 'qwen2.5-coder:7b',
      promptTokens: 300,
      completionTokens: 50,
      latencyMs: 900,
      escalated: false,
    });
    await logger.logRequest({
      route: 'local',
      model: 'qwen2.5-coder:7b',
      promptTokens: 200,
      completionTokens: 40,
      latencyMs: 600,
      escalated: true,
      escalationReason: 'edit_mismatch',
    });
    await logger.logRequest({
      route: 'cloud',
      model: 'gpt-4o-mini',
      promptTokens: 400,
      completionTokens: 100,
      latencyMs: 1200,
      escalated: false,
    });

    const saved = await logger.getSavedCloudTokensToday();
    assert.equal(saved, 350);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('TaskJournal keyword retrieval finds older relevant entries within 150-token cap and project notes cap at ~200 tokens', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-y-mem-'));
  try {
    const journal = new TaskJournal(path.join(tmpDir, 'journal.json'));
    await journal.addEntry({
      project: 'demo',
      filesTouched: ['src/auth.ts'],
      outcome: 'accepted',
      route: 'local',
      summary: 'Added JWT refresh token validation in auth.ts',
    });
    for (let i = 1; i <= 5; i++) {
      await journal.addEntry({
        project: 'demo',
        filesTouched: [`src/ui${i}.ts`],
        outcome: 'accepted',
        route: 'local',
        summary: `Adjusted CSS spacing on card ${i}`,
      });
    }

    const block = await journal.buildPromptHistoryBlock('demo', 'fix refresh token expiry in auth.ts');
    assert.ok(block);
    assert.match(block, /JWT refresh token/);
    assert.ok(block.length <= 620);

    await appendProjectNote(tmpDir, 'We use pnpm and node --test with sk-secret1234567890abcd');
    for (let i = 0; i < 20; i++) {
      await appendProjectNote(tmpDir, `Convention number ${i}: keep functions small and modular across files.`);
    }
    const notesBlock = await readProjectNotesBlock(tmpDir);
    assert.ok(notesBlock);
    assert.equal(notesBlock.includes('sk-secret1234567890abcd'), false);
    assert.ok(notesBlock.length <= 860);

    assert.ok(detectDurableFactCandidate('Remember: we use pnpm for all workspace builds'));
    assert.equal(detectDurableFactCandidate('hello'), undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
