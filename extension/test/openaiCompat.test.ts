import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChatCompletionsUrl,
  buildModelsUrl,
  resolveCloudEndpoint,
} from '../src/providers/cloudPresets';
import { OpenAICompatProvider } from '../src/providers/openaiCompatProvider';

test('buildChatCompletionsUrl handles base URLs with or without /v1', () => {
  assert.equal(
    buildChatCompletionsUrl('https://openrouter.ai/api/v1'),
    'https://openrouter.ai/api/v1/chat/completions',
  );
  assert.equal(
    buildChatCompletionsUrl('https://api.deepseek.com'),
    'https://api.deepseek.com/v1/chat/completions',
  );
  assert.equal(
    buildChatCompletionsUrl('https://api.z.ai/api/paas/v4/'),
    'https://api.z.ai/api/paas/v4/chat/completions',
  );
  assert.equal(
    buildModelsUrl('https://api.groq.com/openai/v1'),
    'https://api.groq.com/openai/v1/models',
  );
});

test('resolveCloudEndpoint falls back to preset defaults when custom settings are empty', () => {
  const groq = resolveCloudEndpoint('groq', '', '');
  assert.equal(groq.baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(groq.model, 'llama-3.3-70b-versatile');

  const custom = resolveCloudEndpoint('cerebras', 'https://my-proxy.local/v1', 'qwen-32b');
  assert.equal(custom.baseUrl, 'https://my-proxy.local/v1');
  assert.equal(custom.model, 'qwen-32b');
});

test('OpenAICompatProvider parses SSE chunks and returns error when API key is missing', async () => {
  const missingKeyProvider = new OpenAICompatProvider(
    () => ({
      preset: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      maxTokens: 512,
    }),
    async () => undefined,
  );

  const missingEvents = [];
  for await (const ev of missingKeyProvider.stream(
    [{ role: 'user', content: 'hi' }],
    { model: 'openai/gpt-4o-mini' },
  )) {
    missingEvents.push(ev);
  }
  assert.equal(missingEvents[0].type, 'error');
  if (missingEvents[0].type === 'error') {
    assert.equal(missingEvents[0].code, 'AUTH');
  }

  const originalFetch = globalThis.fetch;
  try {
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'),
        );
        controller.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":" world"}}],"usage":{"prompt_tokens":12,"completion_tokens":2}}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });

    globalThis.fetch = (async () =>
      new Response(sseStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;

    const provider = new OpenAICompatProvider(
      () => ({
        preset: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-4o-mini',
        maxTokens: 512,
      }),
      async () => 'sk-test-123',
    );

    const events = [];
    for await (const ev of provider.stream(
      [{ role: 'user', content: 'say hello' }],
      { model: 'openai/gpt-4o-mini' },
    )) {
      events.push(ev);
    }

    assert.equal(events[0].type, 'loading');
    assert.deepEqual(
      events.filter((e) => e.type === 'delta').map((e) => (e.type === 'delta' ? e.text : '')),
      ['Hello', ' world'],
    );
    const done = events[events.length - 1];
    assert.equal(done.type, 'done');
    if (done.type === 'done') {
      assert.equal(done.promptTokens, 12);
      assert.equal(done.completionTokens, 2);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
