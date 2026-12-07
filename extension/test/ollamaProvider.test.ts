import test from 'node:test';
import assert from 'node:assert/strict';
import { OllamaProvider } from '../src/providers/ollamaProvider';
import { APP_BYLINE, DEFAULT_LOCAL_MODEL } from '../src/brand';

test('OllamaProvider lists models and computes tokens/sec from eval_count and eval_duration', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/tags')) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'qwen2.5-coder:7b', size: 4_500_000_000 },
              { name: 'nomic-embed-text:latest', size: 274_000_000 },
              { name: 'bge-m3:latest', size: 1_200_000_000 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const encoder = new TextEncoder();
      const ndjson = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('{"message":{"role":"assistant","content":"// hi"},"done":false}\n'),
          );
          controller.enqueue(
            encoder.encode(
              '{"message":{"role":"assistant","content":" there"},"done":true,"eval_count":20,"eval_duration":500000000,"prompt_eval_count":100}\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(ndjson, { status: 200 });
    }) as typeof fetch;

    const provider = new OllamaProvider(() => ({
      baseUrl: 'http://localhost:11434',
      keepAlive: '5m',
      numCtx: 6144,
      numPredict: 1024,
    }));

    const models = await provider.listModels();
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'qwen2.5-coder:7b');

    const events = [];
    for await (const ev of provider.stream(
      [{ role: 'user', content: 'hi' }],
      { model: 'qwen2.5-coder:7b' },
    )) {
      events.push(ev);
    }

    assert.equal(events[0].type, 'loading');
    assert.deepEqual(
      events.filter((e) => e.type === 'delta').map((e) => (e.type === 'delta' ? e.text : '')),
      ['// hi', ' there'],
    );
    const done = events[events.length - 1];
    assert.equal(done.type, 'done');
    if (done.type === 'done') {
      assert.equal(done.tokensPerSec, 40);
      assert.equal(done.promptTokens, 100);
      assert.equal(done.completionTokens, 20);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OllamaProvider returns UNREACHABLE error when Ollama is stopped', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;

    const provider = new OllamaProvider(() => ({
      baseUrl: 'http://localhost:11434',
      keepAlive: '5m',
      numCtx: 6144,
      numPredict: 1024,
    }));

    const events = [];
    for await (const ev of provider.stream(
      [{ role: 'user', content: 'hi' }],
      { model: 'qwen2.5-coder:7b' },
    )) {
      events.push(ev);
    }

    const err = events.find((e) => e.type === 'error');
    assert.ok(err && err.type === 'error');
    assert.equal(err.code, 'UNREACHABLE');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OllamaProvider forwards think=false, falls back cleanly on 400, and exposes doneReason', async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  try {
    let call = 0;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      call++;
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      if (call === 1) {
        return new Response('unknown field think', { status: 400 });
      }
      const encoder = new TextEncoder();
      const ndjson = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              '{"message":{"role":"assistant","content":"ok"},"done":true,"done_reason":"length","eval_count":5,"eval_duration":100000000}\n',
            ),
          );
          controller.close();
        },
      });
      return new Response(ndjson, { status: 200 });
    }) as typeof fetch;

    const provider = new OllamaProvider(() => ({
      baseUrl: 'http://localhost:11434',
      keepAlive: '5m',
      numCtx: 4096,
      numPredict: 1024,
    }));

    const events = [];
    for await (const ev of provider.stream(
      [{ role: 'user', content: 'hi' }],
      { model: 'granite4.2:8b', think: false },
    )) {
      events.push(ev);
    }

    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].think, false);
    assert.equal('think' in bodies[1], false);
    const done = events.find((e) => e.type === 'done');
    assert.ok(done && done.type === 'done');
    assert.equal(done.doneReason, 'length');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OllamaProvider.pullModel reports download progress percentages and throws on error chunk', async () => {
  assert.equal(APP_BYLINE, 'By Rathee Clan');
  assert.equal(DEFAULT_LOCAL_MODEL, 'qwen2.5-coder:7b');

  const originalFetch = globalThis.fetch;
  try {
    const encoder = new TextEncoder();
    globalThis.fetch = (async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"status":"pulling manifest"}\n'));
          controller.enqueue(encoder.encode('{"status":"downloading","completed":50,"total":100}\n'));
          controller.enqueue(encoder.encode('{"status":"success"}\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    const provider = new OllamaProvider(() => ({
      baseUrl: 'http://localhost:11434',
      keepAlive: '5m',
      numCtx: 4096,
      numPredict: 1024,
    }));

    const updates: Array<{ status: string; percent?: number }> = [];
    await provider.pullModel('qwen2.5-coder:7b', (u) => updates.push(u));
    assert.equal(updates.some((u) => u.percent === 50), true);
    assert.equal(updates[updates.length - 1].status, 'success');

    globalThis.fetch = (async () => {
      const errStream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":"pull model manifest: file does not exist"}\n'));
          controller.close();
        },
      });
      return new Response(errStream, { status: 200 });
    }) as typeof fetch;

    await assert.rejects(() => provider.pullModel('missing:tag'), /does not exist/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
