import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDeviceModelPlan,
  buildOllamaInstallCommand,
  classifyDeviceHardware,
} from '../src/actions/hardwareProfile';

test('hardware profiler separates compact low-storage devices from high-parameter performance devices', () => {
  const GB = 1024 ** 3;

  // Low storage (< 25 GB free) or <= 8 GB RAM -> strictly compact tier
  const lowStorage = classifyDeviceHardware(16 * GB, 18 * GB);
  assert.equal(lowStorage.tier, 'compact');
  const compactPlan = buildDeviceModelPlan(lowStorage);
  assert.equal(compactPlan.recommendedFast, 'qwen2.5-coder:1.5b');
  assert.equal(compactPlan.recommendedQuality, 'qwen2.5-coder:3b');
  assert.equal(compactPlan.options.some((o) => /14b|32b|7b/i.test(o.tag)), false);

  // Balanced (16 GB RAM, 35 GB free) -> excludes 14B/32B heavy models
  const balanced = classifyDeviceHardware(16 * GB, 35 * GB);
  assert.equal(balanced.tier, 'balanced');
  const balancedPlan = buildDeviceModelPlan(balanced);
  assert.equal(balancedPlan.recommendedQuality, 'qwen2.5-coder:3b');
  assert.equal(balancedPlan.options.some((o) => /14b|32b/i.test(o.tag)), false);

  // Performance (>= 32 GB RAM, >= 65 GB free) -> unlocks 14B/32B higher-parameter models
  const perf = classifyDeviceHardware(36 * GB, 120 * GB);
  assert.equal(perf.tier, 'performance');
  const perfPlan = buildDeviceModelPlan(perf);
  assert.equal(perfPlan.recommendedFast, 'qwen2.5-coder:3b');
  assert.equal(perfPlan.recommendedQuality, 'qwen2.5-coder:32b');
  assert.ok(perfPlan.options.some((o) => o.tag === 'qwen2.5-coder:14b'));
});

test('buildOllamaInstallCommand starts ollama serve before pulling deduplicated models', () => {
  const cmd = buildOllamaInstallCommand(['qwen2.5-coder:1.5b', 'qwen2.5-coder:3b', 'qwen2.5-coder:3b']);
  const serveIdx = cmd.indexOf('ollama serve');
  const pullIdx = cmd.indexOf('ollama pull qwen2.5-coder:1.5b && ollama pull qwen2.5-coder:3b');
  assert.ok(serveIdx !== -1);
  assert.ok(pullIdx > serveIdx);
});
