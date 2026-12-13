import test from 'node:test';
import assert from 'node:assert/strict';
import { decideEscalation, decideInitialRoute } from '../src/router/router';
import { classifyTaskKind, validateLocalReply } from '../src/router/validator';
import {
  pickPreferredLocalModel,
  resolveTieredLocalModel,
  selectInferenceBudgets,
} from '../src/providers/modelTiers';

test('Auto router sends short single-file tasks to local Ollama', () => {
  const decision = decideInitialRoute({
    mode: 'auto',
    privacyLevel: 'allow-cloud',
    prompt: 'add a comment above the first line',
    openFileCount: 2,
    contextLineCount: 80,
    localAvailable: true,
    hasCloudKey: true,
  });

  assert.equal(decision.route, 'local');
  assert.equal(decision.requiresCloudApproval, false);
});

test('Auto router sends hard or multi-file tasks to cloud when key is set', () => {
  const hardDecision = decideInitialRoute({
    mode: 'auto',
    privacyLevel: 'ask-before-cloud',
    prompt: 'fix this bug',
    userMarkedHard: true,
    localAvailable: true,
    hasCloudKey: true,
  });
  assert.equal(hardDecision.route, 'cloud');
  assert.equal(hardDecision.requiresCloudApproval, true);

  const multiFileDecision = decideInitialRoute({
    mode: 'auto',
    privacyLevel: 'allow-cloud',
    prompt: 'refactor auth middleware across all files',
    localAvailable: true,
    hasCloudKey: true,
  });
  assert.equal(multiFileDecision.route, 'cloud');
  assert.equal(multiFileDecision.requiresCloudApproval, false);

  const fullAppDecision = decideInitialRoute({
    mode: 'auto',
    privacyLevel: 'allow-cloud',
    prompt: 'create a social network website from a to z',
    localAvailable: true,
    hasCloudKey: true,
  });
  assert.equal(fullAppDecision.route, 'cloud');
});

test('Auto router falls back to cloud when Ollama is offline and key exists', () => {
  const decision = decideInitialRoute({
    mode: 'auto',
    privacyLevel: 'allow-cloud',
    prompt: 'add a comment',
    localAvailable: false,
    hasCloudKey: true,
  });

  assert.equal(decision.route, 'cloud');
  assert.equal(decision.fallbackFromLocal, true);
});

test('local-only privacy level never routes or escalates to cloud', () => {
  const cloudBlocked = decideInitialRoute({
    mode: 'cloud',
    privacyLevel: 'local-only',
    prompt: 'help',
    localAvailable: true,
    hasCloudKey: true,
  });
  assert.equal(cloudBlocked.route, 'blocked');

  const autoStaysLocal = decideInitialRoute({
    mode: 'auto',
    privacyLevel: 'local-only',
    prompt: 'refactor across all files',
    userMarkedHard: true,
    localAvailable: true,
    hasCloudKey: true,
  });
  assert.equal(autoStaysLocal.route, 'local');

  const escBlocked = decideEscalation({
    mode: 'auto',
    privacyLevel: 'local-only',
    hasCloudKey: true,
    failureReason: 'edit_mismatch',
  });
  assert.equal(escBlocked.shouldEscalate, false);
});

test('validator triggers escalation on unparseable or mismatched edits', () => {
  assert.equal(classifyTaskKind('add a comment above line 1'), 'edit');
  assert.equal(classifyTaskKind('explain this function'), 'explain');

  const noEdit = validateLocalReply({
    replyText: 'Sure, just add a comment at the top.',
    taskKind: 'edit',
    documentText: 'const x = 1;\n',
  });
  assert.equal(noEdit.valid, false);
  assert.equal(noEdit.reason, 'no_parseable_edit');

  const mismatch = validateLocalReply({
    replyText: '<<<<<<< SEARCH\nconst z = 99;\n=======\nconst z = 100;\n>>>>>>> REPLACE',
    taskKind: 'edit',
    documentText: 'const x = 1;\n',
  });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.reason, 'edit_mismatch');

  const esc = decideEscalation({
    mode: 'auto',
    privacyLevel: 'allow-cloud',
    hasCloudKey: true,
    failureReason: mismatch.reason!,
  });
  assert.equal(esc.shouldEscalate, true);
  assert.equal(esc.requiresCloudApproval, false);
});

test('model tiers and inference budgets cap small tasks at 300 tokens and num_ctx 4096 by default', () => {
  const small = selectInferenceBudgets({
    prompt: 'add a comment above line 1',
    taskKind: 'edit',
    approxPromptTokens: 600,
    configuredNumCtx: 4096,
    configuredNumPredict: 1024,
  });
  assert.equal(small.tier, 'fast');
  assert.equal(small.numCtx, 4096);
  assert.equal(small.numPredict, 300);

  const large = selectInferenceBudgets({
    prompt: 'implement retry backoff with jitter for fetchUser',
    taskKind: 'edit',
    approxPromptTokens: 3400,
    configuredNumCtx: 4096,
    configuredNumPredict: 1024,
  });
  assert.equal(large.tier, 'quality');
  assert.equal(large.numCtx, 4096);
  assert.equal(large.numPredict, 1024);

  const resolvedFast = resolveTieredLocalModel({
    tier: 'fast',
    fastModel: 'qwen2.5-coder:1.5b',
    qualityModel: 'qwen2.5-coder:7b',
    selectedModel: 'qwen2.5-coder:7b',
    installedModels: ['qwen2.5-coder:1.5b', 'qwen2.5-coder:7b'],
  });
  assert.equal(resolvedFast, 'qwen2.5-coder:1.5b');

  const heavy = selectInferenceBudgets({
    prompt: 'create a website from a to z and connect pages cleanly',
    taskKind: 'edit',
    approxPromptTokens: 700,
    configuredNumCtx: 4096,
    configuredNumPredict: 1024,
  });
  assert.ok(heavy.numPredict >= 2048);

  const preferred = pickPreferredLocalModel([
    { id: 'granite4.2:8b', name: 'granite4.2:8b', providerId: 'ollama', sizeBytes: 5_300_000_000 },
    { id: 'qwen2.5-coder:3b', name: 'qwen2.5-coder:3b', providerId: 'ollama', sizeBytes: 1_900_000_000 },
    { id: 'qwen3.5:9b', name: 'qwen3.5:9b', providerId: 'ollama', sizeBytes: 7_600_000_000 },
  ]);
  assert.equal(preferred, 'qwen2.5-coder:3b');
});
