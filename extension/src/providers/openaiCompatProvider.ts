import {
  buildChatCompletionsUrl,
  buildModelsUrl,
  CLOUD_PRESETS,
  CloudPresetId,
  resolveProviderCacheParam,
  validateCloudBaseUrl,
} from './cloudPresets';
import { ChatMessage, ComputeProvider, ModelInfo, StreamEvent, StreamOptions, ToolCall } from './types';
import { stripSecrets } from '../storage/sanitizer';
import { normalizeNativeToolCall } from '../tools/toolProtocol';
import {
  fetchWithTimeout,
  isAbortLikeError,
  readChunkWithTimeout,
  StreamTimeoutError,
} from './streamHelpers';

export interface CloudProviderConfig {
  preset: CloudPresetId;
  baseUrl: string;
  model: string;
  maxTokens: number;
}

interface OpenAIModelsResponse {
  data?: Array<{ id: string }>;
}

interface OpenAISSEChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  };
  error?: {
    message?: string;
  };
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.message.includes('aborted'));
}

export class OpenAICompatProvider implements ComputeProvider {
  public readonly id = 'openai-compat';
  private readonly unsupportedCacheParams = new Set<string>();
  private readonly unsupportedStreamOptions = new Set<string>();

  constructor(
    private readonly getConfig: () => CloudProviderConfig,
    private readonly getApiKey: () => Promise<string | undefined>,
    private readonly options?: {
      allowLoopbackHttp?: boolean;
      ensureHostApproved?: (host: string, baseUrl: string) => Promise<boolean>;
    },
  ) {}

  isCacheParamDisabledForSession(preset: CloudPresetId, baseUrl: string, model: string): boolean {
    return this.unsupportedCacheParams.has(`${preset}|${baseUrl}|${model}`);
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const cfg = this.getConfig();
    const fallbackModel = cfg.model || CLOUD_PRESETS[cfg.preset]?.defaultModel || 'gpt-4o-mini';
    const urlCheck = validateCloudBaseUrl(cfg.baseUrl, {
      allowLoopbackHttp: this.options?.allowLoopbackHttp,
    });
    if (!urlCheck.valid) {
      return [{ id: fallbackModel, name: fallbackModel, providerId: this.id }];
    }
    const apiKey = await this.getApiKey();
    if (!apiKey) {
      return [{ id: fallbackModel, name: fallbackModel, providerId: this.id }];
    }
    if (this.options?.ensureHostApproved) {
      const hostOk = await this.options.ensureHostApproved(urlCheck.host, urlCheck.url);
      if (!hostOk) {
        return [{ id: fallbackModel, name: fallbackModel, providerId: this.id }];
      }
    }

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
      const res = await fetch(buildModelsUrl(cfg.baseUrl), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: timeoutController.signal,
      });

      if (!res.ok) {
        return [{ id: fallbackModel, name: fallbackModel, providerId: this.id }];
      }

      const data = (await res.json()) as OpenAIModelsResponse;
      const models = (data.data ?? []).map((m) => ({
        id: m.id,
        name: m.id,
        providerId: this.id,
      }));
      return models.length > 0
        ? models
        : [{ id: fallbackModel, name: fallbackModel, providerId: this.id }];
    } catch {
      return [{ id: fallbackModel, name: fallbackModel, providerId: this.id }];
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async *stream(messages: ChatMessage[], opts: StreamOptions): AsyncIterable<StreamEvent> {
    const cfg = this.getConfig();
    const urlCheck = validateCloudBaseUrl(cfg.baseUrl, {
      allowLoopbackHttp: this.options?.allowLoopbackHttp,
    });
    if (!urlCheck.valid) {
      yield {
        type: 'error',
        code: 'API_ERROR',
        message: urlCheck.reason,
      };
      return;
    }

    const apiKey = await this.getApiKey();
    if (!apiKey) {
      yield {
        type: 'error',
        code: 'AUTH',
        message: 'No cloud API key configured. Run "Code-Y: Set API Key" to add one.',
      };
      return;
    }

    if (this.options?.ensureHostApproved) {
      const hostOk = await this.options.ensureHostApproved(urlCheck.host, urlCheck.url);
      if (!hostOk) {
        yield {
          type: 'error',
          code: 'AUTH',
          message: `Cancelled sending cloud API key to unapproved host "${urlCheck.host}".`,
        };
        return;
      }
    }

    const model = opts.model || cfg.model || CLOUD_PRESETS[cfg.preset]?.defaultModel;
    const url = buildChatCompletionsUrl(urlCheck.url);
    const startedAt = Date.now();

    yield { type: 'loading', model };

    const cacheMode = opts.cacheKey
      ? resolveProviderCacheParam(cfg.preset, cfg.baseUrl)
      : 'implicit_only';
    const sessionCacheSig = `${cfg.preset}|${cfg.baseUrl}|${model}`;
    const cacheParamField =
      cacheMode !== 'implicit_only' && !this.unsupportedCacheParams.has(sessionCacheSig)
        ? cacheMode
        : undefined;
    const sendStreamOptions = !this.unsupportedStreamOptions.has(sessionCacheSig);

    const buildPayload = (includeCacheParam: boolean, includeStreamOpts: boolean): Record<string, unknown> => {
      const payload: Record<string, unknown> = {
        model,
        messages,
        stream: true,
        max_tokens: opts.numPredict ?? cfg.maxTokens ?? 1024,
        temperature: opts.temperature ?? 0.2,
      };
      if (includeStreamOpts) {
        payload.stream_options = { include_usage: true };
      }
      if (opts.tools && opts.tools.length > 0) {
        payload.tools = opts.tools;
      }
      if (includeCacheParam && cacheParamField && opts.cacheKey) {
        payload[cacheParamField] = opts.cacheKey;
      }
      return payload;
    };

    const connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
    const firstTokenTimeoutMs = opts.firstTokenTimeoutMs ?? 90_000;
    const idleTimeoutMs = opts.idleTimeoutMs ?? 45_000;

    const sendRequest = (includeCacheParam: boolean, includeStreamOpts: boolean): Promise<Response> =>
      fetchWithTimeout(
        (signal) =>
          fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            signal,
            body: JSON.stringify(buildPayload(includeCacheParam, includeStreamOpts)),
          }),
        connectTimeoutMs,
        opts.signal,
      );

    let response: Response;
    try {
      let useCache = Boolean(cacheParamField);
      let useStreamOpts = sendStreamOptions;
      response = await sendRequest(useCache, useStreamOpts);
      if (response.status === 400 && (useCache || useStreamOpts)) {
        const errBody = await response.text().catch(() => '');
        if (/stream_options|include_usage/i.test(errBody)) {
          this.unsupportedStreamOptions.add(sessionCacheSig);
          useStreamOpts = false;
        }
        if (useCache && (/prompt_cache_key|session_id|unknown|unsupported|extra|unrecognized|invalid/i.test(errBody) || !/stream_options/i.test(errBody))) {
          this.unsupportedCacheParams.add(sessionCacheSig);
          useCache = false;
        }
        if (!useCache && !useStreamOpts && errBody.length > 0) {
          this.unsupportedStreamOptions.add(sessionCacheSig);
        }
        response = await sendRequest(useCache, useStreamOpts);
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
        message: `Could not reach cloud endpoint (${cfg.baseUrl}).`,
      };
      return;
    }

    if (response.status === 401 || response.status === 403) {
      yield {
        type: 'error',
        code: 'AUTH',
        message: 'Cloud API key rejected (401/403). Update your key via "Code-Y: Set API Key".',
      };
      return;
    }

    if (response.status === 429) {
      yield {
        type: 'error',
        code: 'RATE_LIMIT',
        message: 'Cloud provider rate limit reached (HTTP 429).',
      };
      return;
    }

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      yield {
        type: 'error',
        code: 'API_ERROR',
        message: `Cloud API error (${response.status}): ${stripSecrets(bodyText.slice(0, 300)) || response.statusText}`,
      };
      return;
    }

    if (!response.body) {
      yield { type: 'error', code: 'API_ERROR', message: 'Cloud endpoint returned an empty stream.' };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let cachedTokens: number | undefined;
    let doneReason: string | undefined;
    let sawFirstChunk = false;
    let totalChars = 0;
    let ttftMs: number | undefined;
    const partialToolCalls = new Map<number, { id?: string; name: string; arguments: string }>();

    const finalizeToolCalls = (): ToolCall[] => {
      const out: ToolCall[] = [];
      for (const [, raw] of [...partialToolCalls.entries()].sort((a, b) => a[0] - b[0])) {
        const tc = normalizeNativeToolCall({
          id: raw.id,
          name: raw.name,
          arguments: raw.arguments || '{}',
        });
        if (tc) {
          out.push(tc);
        }
      }
      return out;
    };

    const handleSseLine = async function* (
      rawLine: string,
      isTrailingFlush = false,
    ): AsyncIterable<StreamEvent | { kind: 'done_sentinel' }> {
      const line = rawLine.trim();
      if (!line || !line.startsWith('data:')) {
        return;
      }

      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        yield { kind: 'done_sentinel' };
        return;
      }

      let parsed: OpenAISSEChunk;
      try {
        parsed = JSON.parse(payload) as OpenAISSEChunk;
      } catch {
        if (isTrailingFlush) {
          yield {
            type: 'error',
            code: 'API_ERROR',
            message: 'Cloud stream ended with incomplete JSON data.',
          };
        }
        return;
      }
      sawFirstChunk = true;

      if (parsed.error?.message) {
        yield { type: 'error', code: 'API_ERROR', message: stripSecrets(parsed.error.message) };
        return;
      }

      if (parsed.usage) {
        promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
        completionTokens = parsed.usage.completion_tokens ?? completionTokens;
        const hit =
          parsed.usage.prompt_tokens_details?.cached_tokens ??
          parsed.usage.prompt_cache_hit_tokens;
        if (typeof hit === 'number') {
          cachedTokens = hit;
        }
      }

      const finishReason = parsed.choices?.[0]?.finish_reason;
      if (finishReason) {
        doneReason = finishReason;
      }

      const deltaObj = parsed.choices?.[0]?.delta;
      if (deltaObj?.tool_calls) {
        for (const tcDelta of deltaObj.tool_calls) {
          const idx = tcDelta.index ?? 0;
          const cur = partialToolCalls.get(idx) ?? {
            id: tcDelta.id,
            name: '',
            arguments: '',
          };
          if (tcDelta.id) cur.id = tcDelta.id;
          if (tcDelta.function?.name) cur.name += tcDelta.function.name;
          if (tcDelta.function?.arguments) cur.arguments += tcDelta.function.arguments;
          partialToolCalls.set(idx, cur);
        }
      }

      const thinkingDelta = deltaObj?.reasoning_content ?? deltaObj?.reasoning;
      if (thinkingDelta) {
        yield { type: 'thinking', text: thinkingDelta };
      }

      const delta = deltaObj?.content;
      if (delta) {
        if (ttftMs === undefined) {
          ttftMs = Date.now() - startedAt;
        }
        totalChars += delta.length;
        yield { type: 'delta', text: delta };
      }
    };

    try {
      while (true) {
        const readTimeout = sawFirstChunk ? idleTimeoutMs : firstTokenTimeoutMs;
        const { done, value } = await readChunkWithTimeout(reader, readTimeout, model, opts.signal);
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          for await (const item of handleSseLine(rawLine, false)) {
            if ('kind' in item && item.kind === 'done_sentinel') {
              const toolCalls = finalizeToolCalls();
              if (toolCalls.length > 0) {
                yield { type: 'tool_calls', calls: toolCalls };
              }
              const latencyMs = Date.now() - startedAt;
              const estCompletion = completionTokens ?? Math.max(1, Math.round(totalChars / 4));
              const tokensPerSec =
                latencyMs > 0 ? Number(((estCompletion / latencyMs) * 1000).toFixed(1)) : undefined;
              yield {
                type: 'done',
                doneReason,
                promptTokens,
                completionTokens: estCompletion,
                cachedTokens,
                tokensPerSec,
                ttftMs,
                latencyMs,
              };
              return;
            }
            const ev = item as StreamEvent;
            yield ev;
            if (ev.type === 'error') {
              return;
            }
          }
        }
      }

      buffer += decoder.decode();
      if (buffer.trim()) {
        for await (const item of handleSseLine(buffer, true)) {
          if ('kind' in item && item.kind === 'done_sentinel') {
            break;
          }
          const ev = item as StreamEvent;
          yield ev;
          if (ev.type === 'error') {
            return;
          }
        }
      }

      const toolCalls = finalizeToolCalls();
      if (!sawFirstChunk && totalChars === 0 && toolCalls.length === 0) {
        yield {
          type: 'error',
          code: 'API_ERROR',
          message: 'Cloud endpoint closed the stream without returning any data.',
        };
        return;
      }
      if (toolCalls.length > 0) {
        yield { type: 'tool_calls', calls: toolCalls };
      }
      const latencyMs = Date.now() - startedAt;
      const estCompletion = completionTokens ?? Math.max(1, Math.round(totalChars / 4));
      const tokensPerSec =
        latencyMs > 0 ? Number(((estCompletion / latencyMs) * 1000).toFixed(1)) : undefined;
      yield {
        type: 'done',
        doneReason,
        promptTokens,
        completionTokens: estCompletion,
        cachedTokens,
        tokensPerSec,
        ttftMs,
        latencyMs,
      };
    } catch (err) {
      if (err instanceof StreamTimeoutError) {
        yield { type: 'error', code: 'TIMEOUT', message: err.message };
      } else if (isAbortLikeError(err) || isAbortError(err)) {
        yield { type: 'error', code: 'ABORTED', message: 'Generation stopped.' };
      } else {
        yield {
          type: 'error',
          code: 'API_ERROR',
          message: stripSecrets(err instanceof Error ? err.message : 'Cloud streaming failed.'),
        };
      }
    } finally {
      reader.releaseLock();
    }
  }
}
