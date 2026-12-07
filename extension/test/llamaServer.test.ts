import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { BENCHMARK_PROMPTS, computeMedian } from '../src/actions/benchmarkCore';
import {
  readGgufHeaderInfo,
  resolveOllamaModelBlobReadOnly,
  verifyDraftTokenizerMatch,
} from '../src/providers/ggufReader';
import {
  buildLlamaServerArgs,
  findFreeLoopbackPort,
  LlamaServerProvider,
} from '../src/providers/llamaServerProvider';

function writeGgufString(chunks: Buffer[], str: string): void {
  const b = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(8);
  len.writeUInt32LE(b.length, 0);
  chunks.push(len, b);
}

function buildSyntheticGguf(opts: {
  arch: string;
  tokModel: string;
  tokens: string[];
}): Buffer {
  const chunks: Buffer[] = [];
  const header = Buffer.alloc(24);
  header.write('GGUF', 0, 'ascii');
  header.writeUInt32LE(3, 4); // version 3
  header.writeUInt32LE(0, 8); // tensor_count lo
  header.writeUInt32LE(3, 16); // kv_count = 3
  chunks.push(header);

  writeGgufString(chunks, 'general.architecture');
  const tStr = Buffer.alloc(4);
  tStr.writeUInt32LE(8, 0);
  chunks.push(tStr);
  writeGgufString(chunks, opts.arch);

  writeGgufString(chunks, 'tokenizer.ggml.model');
  chunks.push(tStr);
  writeGgufString(chunks, opts.tokModel);

  writeGgufString(chunks, 'tokenizer.ggml.tokens');
  const tArr = Buffer.alloc(16);
  tArr.writeUInt32LE(9, 0); // ARRAY
  tArr.writeUInt32LE(8, 4); // elem type STRING
  tArr.writeUInt32LE(opts.tokens.length, 8);
  chunks.push(tArr);
  for (const tok of opts.tokens) {
    writeGgufString(chunks, tok);
  }
  return Buffer.concat(chunks);
}

test('LlamaServerProvider disables listing and streaming in untrusted workspaces', async () => {
  const provider = new LlamaServerProvider(() => ({
    isTrusted: false,
    binaryPath: '/opt/homebrew/bin/llama-server',
    modelPath: '/tmp/fake.gguf',
    numCtx: 4096,
  }));

  const models = await provider.listModels();
  assert.deepEqual(models, []);

  const events = [];
  for await (const ev of provider.stream([{ role: 'user', content: 'hi' }], { model: 'qwen' })) {
    events.push(ev);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  if (events[0].type === 'error') {
    assert.match(events[0].message, /untrusted workspaces/i);
  }
});

test('buildLlamaServerArgs pins 127.0.0.1, --api-key, KV cache flags, and speculative flags', async () => {
  const port = await findFreeLoopbackPort();
  assert.ok(port > 1024);

  const args = buildLlamaServerArgs({
    modelPath: '/tmp/main.gguf',
    port,
    apiKey: 'secret-session-token',
    numCtx: 4096,
    cacheReuse: 256,
    draftModelPath: '/tmp/draft.gguf',
    draftMax: 5,
  });

  assert.ok(args.includes('--host') && args[args.indexOf('--host') + 1] === '127.0.0.1');
  assert.ok(args.includes('--api-key') && args[args.indexOf('--api-key') + 1] === 'secret-session-token');
  assert.ok(args.includes('--no-webui'));
  assert.ok(args.includes('--cache-prompt'));
  assert.ok(args.includes('--cache-reuse') && args[args.indexOf('--cache-reuse') + 1] === '256');
  assert.ok(args.includes('--spec-draft-model') && args[args.indexOf('--spec-draft-model') + 1] === '/tmp/draft.gguf');
  assert.ok(args.includes('--spec-draft-n-max') && args[args.indexOf('--spec-draft-n-max') + 1] === '5');
});

test('ggufReader resolves read-only Ollama blob and verifies draft tokenizer equality', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codey-gguf-test-'));
  try {
    const fakeHash = 'a'.repeat(64);
    const manifestDir = path.join(tmpDir, 'manifests', 'registry.ollama.ai', 'library', 'qwen2.5-coder');
    const blobsDir = path.join(tmpDir, 'blobs');
    fs.mkdirSync(manifestDir, { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });

    const blobPath = path.join(blobsDir, `sha256-${fakeHash}`);
    const draftOkPath = path.join(tmpDir, 'draft-ok.gguf');
    const draftPaddedPath = path.join(tmpDir, 'draft-padded.gguf');
    const draftMismatchPath = path.join(tmpDir, 'draft-bad.gguf');

    fs.writeFileSync(
      blobPath,
      buildSyntheticGguf({ arch: 'qwen2', tokModel: 'gpt2', tokens: ['a', 'b', 'c', '[PAD3]'] }),
    );
    fs.writeFileSync(
      draftOkPath,
      buildSyntheticGguf({ arch: 'qwen2', tokModel: 'gpt2', tokens: ['a', 'b', 'c', '[PAD3]'] }),
    );
    fs.writeFileSync(
      draftPaddedPath,
      buildSyntheticGguf({ arch: 'qwen2', tokModel: 'gpt2', tokens: ['a', 'b', 'c'] }),
    );
    fs.writeFileSync(
      draftMismatchPath,
      buildSyntheticGguf({ arch: 'qwen2', tokModel: 'llama', tokens: ['a', 'b', 'c'] }),
    );

    fs.writeFileSync(
      path.join(manifestDir, '7b'),
      JSON.stringify({
        layers: [{ mediaType: 'application/vnd.ollama.image.model', digest: `sha256:${fakeHash}` }],
      }),
    );

    const resolved = await resolveOllamaModelBlobReadOnly('qwen2.5-coder:7b', tmpDir);
    assert.equal(resolved, blobPath);

    const header = await readGgufHeaderInfo(blobPath);
    assert.equal(header.architecture, 'qwen2');
    assert.equal(header.tokenizerModel, 'gpt2');
    assert.equal(header.tokenCount, 4);
    assert.equal(header.coreTokenCount, 3);

    const okRes = await verifyDraftTokenizerMatch(blobPath, draftOkPath);
    assert.equal(okRes.compatible, true);

    const paddedRes = await verifyDraftTokenizerMatch(blobPath, draftPaddedPath);
    assert.equal(paddedRes.compatible, true);

    const badRes = await verifyDraftTokenizerMatch(blobPath, draftMismatchPath);
    assert.equal(badRes.compatible, false);
    assert.match(badRes.reason ?? '', /Tokenizer model mismatch/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('benchmarkCore exposes >= 10 prompts, accurate median, and application-scoped llamaServer settings', () => {
  assert.ok(BENCHMARK_PROMPTS.length >= 10);
  assert.equal(computeMedian([10, 30, 20]), 20);
  assert.equal(computeMedian([10, 40, 20, 30]), 25);

  const pkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'),
  ) as {
    contributes: {
      configuration: {
        properties: Record<string, { scope?: string; default?: unknown }>;
      };
    };
  };
  for (const key of [
    'code-y.llamaServer.enabled',
    'code-y.llamaServer.speculativeDecoding',
    'code-y.llamaServer.binaryPath',
    'code-y.llamaServer.modelPath',
    'code-y.llamaServer.draftModelPath',
    'code-y.llamaServer.draftMax',
  ]) {
    assert.equal(pkg.contributes.configuration.properties[key]?.scope, 'application');
  }
  assert.equal(pkg.contributes.configuration.properties['code-y.llamaServer.enabled']?.default, false);
  assert.equal(pkg.contributes.configuration.properties['code-y.llamaServer.speculativeDecoding']?.default, false);
  assert.equal(pkg.contributes.configuration.properties['code-y.llamaServer.draftMax']?.default, 4);
});

test('LlamaServerProvider.stream forwards draftModelPath and draftMax overrides to ensureStarted', async () => {
  const seenOverrides: Array<Record<string, unknown>> = [];
  class ProbeProvider extends LlamaServerProvider {
    override async ensureStarted(override?: {
      numCtx?: number;
      draftModelPath?: string;
      draftMax?: number;
      cacheReuse?: number;
    }): Promise<void> {
      seenOverrides.push({ ...(override ?? {}) });
      throw new Error('probe-stop');
    }
  }

  const provider = new ProbeProvider(() => ({
    isTrusted: true,
    binaryPath: '/opt/homebrew/bin/llama-server',
    modelPath: '/tmp/main.gguf',
    numCtx: 4096,
  }));

  for await (const _ of provider.stream([{ role: 'user', content: 'hi' }], {
    model: 'qwen',
    numCtx: 4096,
    draftModelPath: '/tmp/draft.gguf',
    draftMax: 8,
  })) {
    // consume probe error
  }

  assert.equal(seenOverrides.length, 1);
  assert.deepEqual(seenOverrides[0], {
    numCtx: 4096,
    draftModelPath: '/tmp/draft.gguf',
    draftMax: 8,
  });
});
