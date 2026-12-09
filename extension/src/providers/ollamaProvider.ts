import { ChatMessage, ComputeProvider, ModelInfo, StreamEvent, StreamOptions, ToolCall } from './types';
import { validateOllamaBaseUrl } from './cloudPresets';
import { isEmbeddingModel } from './modelFilter';
import { normalizeNativeToolCall } from '../tools/toolProtocol';
import {
  fetchWithTimeout,
  isAbortLikeError,
  readChunkWithTimeout,
  StreamTimeoutError,
} from './streamHelpers';

export interface OllamaConfig {
  baseUrl: string;
  keepAlive: string;
  numCtx: number;
  numPredict: number;
}

interface OllamaTagsResponse {
  models?: Array<{
    name: string;
    model?: string;
    size?: number;
  }>;
}

interface OllamaChatChunk {
  model?: string;
  message?: {
    role?: string;
    content?: string;
    thinking?: string;
    tool_calls?: Array<{
      id?: string;
      function?: {
        name?: string;
        arguments?: Record<string, unknown> | string;
      };
    }>;
  };
  done?: boolean;
  done_reason?: string;
  error?: string;
  eval_count?: number;
  eval_duration?: number;
  prompt_eval_count?: number;
}

function normalizeBaseUrl(url: string): string {
  const checked = validateOllamaBaseUrl(url);
  if (!checked.valid) {
    throw new Error(checked.reason);
  }
  return checked.url;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'));
}

export class OllamaProvider implements ComputeProvider {
  public readonly id = 'ollama';

  constructor(private readonly getConfig: () => OllamaConfig) {}

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const baseUrl = normalizeBaseUrl(this.getConfig().baseUrl);
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => timeoutController.abort(), 4000);
    const onAbort = () => timeoutController.abort();
    if (signal) {
      if (signal.aborted) {
        timeoutController.abort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    try {
      const res = await fetch(`${baseUrl}/api/tags`, {
        method: 'GET',
        signal: timeoutController.signal,
      });

      if (!res.ok) {
        throw new Error(`Ollama returned HTTP ${res.status}`);
      }

      const data = (await res.json()) as OllamaTagsResponse;
      const models = (data.models ?? []).filter((m) => !isEmbeddingModel(m.name));
      return models.map((m) => ({
        id: m.name,
        name: m.name,
        providerId: this.id,
        sizeBytes: m.size,
      }));
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Ollama returned HTTP')) {
        throw err;
      }
      throw new Error(`Ollama is not running at ${baseUrl}`);
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * Unloads a model from Ollama memory (keep_alive: 0) so 16 GB Macs keep only one model loaded.
   */
  async unloadModel(model: string): Promise<void> {
    const baseUrl = normalizeBaseUrl(this.getConfig().baseUrl);
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [], keep_alive: 0, stream: false }),
    }).catch(() => {});
  }

  /**
   * Pre-warms a model in GPU memory with an empty request so cold-load latency (~4-10s)
   * happens while typing instead of after pressing Send.
   */
  async warmModel(model: string): Promise<void> {
    if (!model) {
      return;
    }
    const cfg = this.getConfig();
    const baseUrl = normalizeBaseUrl(cfg.baseUrl);
    await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [],
        keep_alive: cfg.keepAlive || '5m',
        stream: false,
        options: { num_ctx: Math.min(cfg.numCtx || 4096, 4096) },
      }),
    }).catch(() => {});
  }

  async *stream(messages: ChatMessage[], opts: StreamOptions): AsyncIterable<StreamEvent> {
    const cfg = this.getConfig();
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(cfg.baseUrl);
    } catch (err) {
      yield {
        type: 'error',
        code: 'UNREACHABLE',
        message: err instanceof Error ? err.message : 'Invalid Ollama base URL.',
      };
      return;
    }
    const startedAt = Date.now();

    yield { type: 'loading', model: opts.model };

    const firstTokenTimeoutMs = opts.firstTokenTimeoutMs ?? 120_000;
    const idleTimeoutMs = opts.idleTimeoutMs ?? 45_000;
    // Ollama holds HTTP response headers until model load + prompt prefill finish,
    // so header-wait must cover firstTokenTimeoutMs unless an explicit connectTimeoutMs is passed.
    const headerWaitTimeoutMs = opts.connectTimeoutMs ?? firstTokenTimeoutMs;

    const sendChatRequest = (includeTools: boolean, includeThink: boolean) => {
      const payload: Record<string, unknown> = {
        model: opts.model,
        messages: messages.map((m) =>
          m.role === 'tool'
            ? { role: 'tool', content: m.content }
            : { role: m.role, content: m.content, ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}) },
        ),
        stream: true,
        keep_alive: opts.keepAlive ?? cfg.keepAlive ?? '5m',
        options: {
          num_ctx: opts.numCtx ?? cfg.numCtx ?? 4096,
          num_predict: opts.numPredict ?? cfg.numPredict ?? 1024,
          temperature: opts.temperature ?? 0.2,
        },
      };
      if (includeThink && opts.think !== undefined) {
        payload.think = opts.think;
      }
      if (opts.format !== undefined) {
        payload.format = opts.format;
      }
      if (includeTools && opts.tools && opts.tools.length > 0) {
        payload.tools = opts.tools;
      }
      return fetchWithTimeout(
        (signal) =>
          fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal,
            body: JSON.stringify(payload),
          }),
        headerWaitTimeoutMs,
        opts.signal,
      );
    };

    let response: Response;
    try {
      let allowTools = Boolean(opts.tools && opts.tools.length > 0);
      let allowThink = opts.think !== undefined;
      response = await sendChatRequest(allowTools, allowThink);
      for (let retry = 0; retry < 2 && response.status === 400; retry++) {
        const errBody = await response.text().catch(() => '');
        if (allowThink && /think/i.test(errBody)) {
          allowThink = false;
          response = await sendChatRequest(allowTools, false);
          continue;
        }
        if (allowTools && /tool/i.test(errBody)) {
          allowTools = false;
          response = await sendChatRequest(false, allowThink);
          continue;
        }
        yield {
          type: 'error',
          code: 'API_ERROR',
          message: `Ollama error (400): ${errBody || response.statusText}`,
        };
        return;
      }
    } catch (err) {
      if (err instanceof StreamTimeoutError) {
        yield { type: 'error', code: 'TIMEOUT', message: err.message };
        return;
      }
      if (isAbortLikeError(err) || isAbortError(err)) {
        yield { type: 'error', code: 'ABORTED', message: 'Generation stopped.' };
        return;
      }
      yield {
        type: 'error',
        code: 'UNREACHABLE',
        message: `Cannot reach Ollama at ${baseUrl}. Start Ollama and try again.`,
      };
      return;
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      yield {
        type: 'error',
        code: 'API_ERROR',
        message: `Ollama error (${response.status}): ${bodyText || response.statusText}`,
      };
      return;
    }

    if (!response.body) {
      yield { type: 'error', code: 'API_ERROR', message: 'Ollama returned an empty response stream.' };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let emittedDone = false;
    let sawFirstChunk = false;
    let ttftMs: number | undefined;
    const collectedToolCalls: ToolCall[] = [];

    const handleParsedChunk = async function* (chunk: OllamaChatChunk): AsyncIterable<StreamEvent> {
      sawFirstChunk = true;
      if (chunk.error) {
        yield { type: 'error', code: 'API_ERROR', message: chunk.error };
        emittedDone = true;
        return;
      }

      if (chunk.message?.tool_calls) {
        for (const rawCall of chunk.message.tool_calls) {
          const normalized = normalizeNativeToolCall({
            id: rawCall.id,
            name: rawCall.function?.name,
            arguments: rawCall.function?.arguments,
          });
          if (normalized) {
            collectedToolCalls.push(normalized);
          }
        }
      }

      const thinkingDelta = chunk.message?.thinking;
      if (thinkingDelta) {
        yield { type: 'thinking', text: thinkingDelta };
      }

      const delta = chunk.message?.content;
      if (delta) {
        if (ttftMs === undefined) {
          ttftMs = Date.now() - startedAt;
        }
        yield { type: 'delta', text: delta };
      }

      if (chunk.done) {
        emittedDone = true;
        if (collectedToolCalls.length > 0) {
          yield { type: 'tool_calls', calls: collectedToolCalls };
        }
        const tokensPerSec =
          chunk.eval_count && chunk.eval_duration && chunk.eval_duration > 0
            ? Number((chunk.eval_count / (chunk.eval_duration / 1e9)).toFixed(1))
            : undefined;

        yield {
          type: 'done',
          doneReason: chunk.done_reason,
          promptTokens: chunk.prompt_eval_count,
          completionTokens: chunk.eval_count,
          tokensPerSec,
          ttftMs,
          latencyMs: Date.now() - startedAt,
        };
      }
    };

    try {
      while (true) {
        const readTimeout = sawFirstChunk ? idleTimeoutMs : firstTokenTimeoutMs;
        const { done, value } = await readChunkWithTimeout(reader, readTimeout, opts.model, opts.signal);
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) {
            continue;
          }

          let chunk: OllamaChatChunk;
          try {
            chunk = JSON.parse(line) as OllamaChatChunk;
          } catch {
            continue;
          }

          for await (const ev of handleParsedChunk(chunk)) {
            yield ev;
            if (ev.type === 'error' || ev.type === 'done') {
              return;
            }
          }
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        try {
          const chunk = JSON.parse(buffer.trim()) as OllamaChatChunk;
          for await (const ev of handleParsedChunk(chunk)) {
            yield ev;
            if (ev.type === 'error' || ev.type === 'done') {
              return;
            }
          }
        } catch {
          yield {
            type: 'error',
            code: 'API_ERROR',
            message: 'Ollama stream ended with incomplete JSON data.',
          };
          return;
        }
      }

      if (!emittedDone) {
        if (!sawFirstChunk) {
          yield {
            type: 'error',
            code: 'API_ERROR',
            message: 'Ollama closed the stream without returning any data.',
          };
          return;
        }
        if (collectedToolCalls.length > 0) {
          yield { type: 'tool_calls', calls: collectedToolCalls };
        }
        yield { type: 'done', doneReason: 'eof', latencyMs: Date.now() - startedAt };
      }
    } catch (err) {
      if (err instanceof StreamTimeoutError) {
        yield { type: 'error', code: 'TIMEOUT', message: err.message };
      } else if (isAbortLikeError(err) || isAbortError(err)) {
        yield { type: 'error', code: 'ABORTED', message: 'Generation stopped.' };
      } else {
        yield {
          type: 'error',
          code: 'API_ERROR',
          message: err instanceof Error ? err.message : 'Streaming failed.',
        };
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * Streams `/api/pull` over HTTP and emits structured progress percentages without spawning a terminal.
   */
  async pullModel(
    model: string,
    onProgress?: (update: { status: string; percent?: number }) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const cleanModel = model.trim();
    if (!cleanModel) {
      throw new Error('Model name is required.');
    }
    const baseUrl = normalizeBaseUrl(this.getConfig().baseUrl);
    const response = await fetch(`${baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({ name: cleanModel, stream: true }),
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Ollama returned HTTP ${response.status}: ${errText || response.statusText}`);
    }
    if (!response.body) {
      throw new Error('Ollama returned an empty response while pulling model.');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) {
            continue;
          }
          let parsed: { status?: string; total?: number; completed?: number; error?: string };
          try {
            parsed = JSON.parse(trimmed) as {
              status?: string;
              total?: number;
              completed?: number;
              error?: string;
            };
          } catch {
            continue;
          }
          if (parsed.error) {
            throw new Error(parsed.error);
          }
          const percent =
            typeof parsed.total === 'number' && parsed.total > 0 && typeof parsed.completed === 'number'
              ? Math.max(0, Math.min(100, Math.round((parsed.completed / parsed.total) * 100)))
              : undefined;
          onProgress?.({
            status: parsed.status ?? 'Downloading model...',
            percent,
          });
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
