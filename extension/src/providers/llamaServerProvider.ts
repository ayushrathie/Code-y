import { ChildProcess, execFile, spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { resolveOllamaModelBlobReadOnly, verifyDraftTokenizerMatch } from './ggufReader';
import { ChatMessage, ComputeProvider, ModelInfo, StreamEvent, StreamOptions } from './types';

const execFileAsync = promisify(execFile);

export interface LlamaServerConfig {
  isTrusted: boolean;
  binaryPath: string;
  enabled?: boolean;
  speculativeEnabled?: boolean;
  modelPath: string;
  draftModelPath?: string;
  draftMax?: number;
  cacheReuse?: number;
  numCtx: number;
  defaultModelTag?: string;
  onBeforeStart?: () => Promise<void>;
}

export interface LlamaStreamOptions extends StreamOptions {
  grammar?: string;
  cachePrompt?: boolean;
  draftModelPath?: string;
  draftMax?: number;
}

export interface LlamaRunStats {
  peakRssMb: number;
  pid?: number;
  port?: number;
  cacheTokens?: number;
}

interface LlamaSsePayload {
  choices?: Array<{
    delta?: { content?: string; reasoning_content?: string };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  timings?: {
    cache_n?: number;
    prompt_n?: number;
    prompt_ms?: number;
    predicted_n?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
  };
  error?: { message?: string };
}

export function resolveLlamaServerBinary(configuredPath: string): string | undefined {
  const custom = configuredPath.trim();
  if (custom) {
    return fs.existsSync(custom) ? custom : undefined;
  }
  for (const candidate of ['/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export async function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate localhost port.')));
        return;
      }
      const port = addr.port;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export async function sampleProcessRssMb(pid: number): Promise<number> {
  if (!pid || pid <= 0) {
    return 0;
  }
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], {
      timeout: 2000,
    });
    const kb = Number.parseInt(stdout.trim(), 10);
    if (!Number.isFinite(kb) || kb <= 0) {
      return 0;
    }
    return Number((kb / 1024).toFixed(1));
  } catch {
    return 0;
  }
}

export function buildLlamaServerArgs(params: {
  modelPath: string;
  port: number;
  apiKey: string;
  numCtx: number;
  cacheReuse?: number;
  draftModelPath?: string;
  draftMax?: number;
}): string[] {
  const args = [
    '-m',
    params.modelPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(params.port),
    '--api-key',
    params.apiKey,
    '--no-webui',
    '-c',
    String(Math.max(512, params.numCtx || 4096)),
    '-ngl',
    'all',
    '-fa',
    'on',
    '-ctk',
    'q8_0',
    '-ctv',
    'q8_0',
    '--cache-prompt',
  ];

  if (params.cacheReuse && params.cacheReuse > 0) {
    args.push('--cache-reuse', String(params.cacheReuse));
  }
  if (params.draftModelPath) {
    args.push(
      '--spec-draft-model',
      params.draftModelPath,
      '--spec-draft-ngl',
      'all',
      '--spec-draft-n-max',
      String(Math.max(1, params.draftMax ?? 3)),
    );
  }
  return args;
}

export class LlamaServerProvider implements ComputeProvider {
  readonly id = 'llama-server';

  private child: ChildProcess | undefined;
  private activePort: number | undefined;
  private sessionApiKey: string | undefined;
  private activeSignature: string | undefined;
  private activeModelPath: string | undefined;
  private peakRssMb = 0;
  private lastCacheTokens: number | undefined;
  private startingPromise: Promise<void> | undefined;

  constructor(private readonly getConfig: () => LlamaServerConfig) {}

  getStats(): LlamaRunStats {
    return {
      peakRssMb: this.peakRssMb,
      pid: this.child?.pid,
      port: this.activePort,
      cacheTokens: this.lastCacheTokens,
    };
  }

  resetPeakRss(): void {
    this.peakRssMb = 0;
    this.lastCacheTokens = undefined;
  }

  private async updatePeakRss(): Promise<void> {
    if (this.child?.pid) {
      const rss = await sampleProcessRssMb(this.child.pid);
      if (rss > this.peakRssMb) {
        this.peakRssMb = rss;
      }
    }
  }

  async resolveModelPath(cfg: LlamaServerConfig): Promise<string | undefined> {
    const explicit = cfg.modelPath.trim();
    if (explicit) {
      return fs.existsSync(explicit) ? explicit : undefined;
    }
    const tag = cfg.defaultModelTag?.trim() || 'qwen2.5-coder:7b';
    return resolveOllamaModelBlobReadOnly(tag);
  }

  async listModels(): Promise<ModelInfo[]> {
    const cfg = this.getConfig();
    if (!cfg.isTrusted) {
      return [];
    }
    const bin = resolveLlamaServerBinary(cfg.binaryPath);
    const modelPath = await this.resolveModelPath(cfg);
    if (!bin || !modelPath) {
      return [];
    }
    const sizeBytes = fs.statSync(modelPath).size;
    return [
      {
        id: path.basename(modelPath),
        name: `llama-server (${cfg.defaultModelTag?.trim() || path.basename(modelPath)})`,
        providerId: this.id,
        sizeBytes,
      },
    ];
  }

  async ensureStarted(override?: {
    numCtx?: number;
    draftModelPath?: string;
    draftMax?: number;
    cacheReuse?: number;
  }): Promise<void> {
    const cfg = this.getConfig();
    if (!cfg.isTrusted) {
      throw new Error('llama-server is disabled in untrusted workspaces.');
    }

    const bin = resolveLlamaServerBinary(cfg.binaryPath);
    if (!bin) {
      throw new Error('llama-server binary not found. Install llama.cpp via Homebrew or set code-y.llamaServer.binaryPath.');
    }

    const modelPath = await this.resolveModelPath(cfg);
    if (!modelPath) {
      throw new Error('No GGUF model found. Pull qwen2.5-coder:7b in Ollama or set code-y.llamaServer.modelPath.');
    }

    const rawDraft =
      override?.draftModelPath !== undefined
        ? override.draftModelPath
        : cfg.speculativeEnabled
          ? (cfg.draftModelPath ?? '')
          : '';
    const draftPath = rawDraft.trim() || undefined;
    if (draftPath) {
      if (!fs.existsSync(draftPath)) {
        throw new Error(`Draft model not found: ${draftPath}`);
      }
      const match = await verifyDraftTokenizerMatch(modelPath, draftPath);
      if (!match.compatible) {
        throw new Error(`Draft model incompatible for speculative decoding: ${match.reason}`);
      }
    }

    const numCtx = override?.numCtx ?? cfg.numCtx ?? 4096;
    const draftMax = override?.draftMax ?? cfg.draftMax ?? 4;
    const cacheReuse = override?.cacheReuse ?? cfg.cacheReuse ?? 0;
    const sig = JSON.stringify({ bin, modelPath, draftPath, draftMax, cacheReuse, numCtx });

    if (this.child && this.child.exitCode === null && this.activeSignature === sig) {
      return;
    }

    if (this.startingPromise) {
      await this.startingPromise;
      if (this.child && this.child.exitCode === null && this.activeSignature === sig) {
        return;
      }
    }

    this.startingPromise = (async () => {
      await this.stop();
      if (cfg.onBeforeStart) {
        await cfg.onBeforeStart();
      }

      const port = await findFreeLoopbackPort();
      const apiKey = crypto.randomBytes(24).toString('hex');
      const args = buildLlamaServerArgs({
        modelPath,
        port,
        apiKey,
        numCtx,
        cacheReuse,
        draftModelPath: draftPath,
        draftMax,
      });

      const stderrTail: string[] = [];
      const proc = spawn(bin, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: { PATH: process.env.PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' },
      });

      proc.stderr?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split('\n')) {
          const clean = line.trim();
          if (clean) {
            stderrTail.push(clean);
            if (stderrTail.length > 20) stderrTail.shift();
          }
        }
      });

      this.child = proc;
      this.activePort = port;
      this.sessionApiKey = apiKey;
      this.activeSignature = sig;
      this.activeModelPath = modelPath;
      this.peakRssMb = 0;

      const deadline = Date.now() + 45_000;
      let ready = false;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) {
          throw new Error(
            `llama-server exited early (${proc.exitCode}): ${stderrTail.slice(-5).join(' | ')}`,
          );
        }
        try {
          const res = await fetch(`http://127.0.0.1:${port}/health`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {
          // Server still binding / loading model
        }
        await new Promise((r) => setTimeout(r, 250));
      }

      if (!ready) {
        await this.stop();
        throw new Error('llama-server did not become healthy within 45 seconds.');
      }
      await this.updatePeakRss();
    })();

    try {
      await this.startingPromise;
    } finally {
      this.startingPromise = undefined;
    }
  }

  async stop(): Promise<void> {
    const proc = this.child;
    this.child = undefined;
    this.activePort = undefined;
    this.sessionApiKey = undefined;
    this.activeSignature = undefined;
    this.activeModelPath = undefined;

    if (!proc || proc.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // Ignore already exited
        }
        resolve();
      }, 2500);

      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }

  async *stream(messages: ChatMessage[], opts: LlamaStreamOptions): AsyncIterable<StreamEvent> {
    const cfg = this.getConfig();
    if (!cfg.isTrusted) {
      yield {
        type: 'error',
        code: 'UNREACHABLE',
        message: 'llama-server is disabled in untrusted workspaces.',
      };
      return;
    }

    yield { type: 'loading', model: opts.model || 'llama-server' };

    try {
      await this.ensureStarted({
        numCtx: opts.numCtx,
        draftModelPath: opts.draftModelPath,
        draftMax: opts.draftMax,
      });
    } catch (err) {
      yield {
        type: 'error',
        code: 'UNREACHABLE',
        message: err instanceof Error ? err.message : String(err),
      };
      return;
    }

    const port = this.activePort;
    const apiKey = this.sessionApiKey;
    if (!port || !apiKey) {
      yield { type: 'error', code: 'UNREACHABLE', message: 'llama-server is not running.' };
      return;
    }

    const startedAt = Date.now();
    const payload: Record<string, unknown> = {
      model: path.basename(this.activeModelPath || opts.model || 'model'),
      messages: messages.map((m) => ({ role: m.role, content: m.content })),
      stream: true,
      temperature: opts.temperature ?? 0.2,
      max_tokens: opts.numPredict ?? 300,
      cache_prompt: opts.cachePrompt ?? true,
    };
    if (opts.grammar) {
      payload.grammar = opts.grammar;
    }

    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: opts.signal,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      yield {
        type: 'error',
        code: aborted ? 'ABORTED' : 'UNREACHABLE',
        message: aborted ? 'Generation stopped.' : 'llama-server request failed.',
      };
      return;
    }

    if (!response.ok || !response.body) {
      const errText = await response.text().catch(() => '');
      yield {
        type: 'error',
        code: 'API_ERROR',
        message: `llama-server returned HTTP ${response.status}: ${errText || response.statusText}`,
      };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let ttftMs: number | undefined;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let tokensPerSec: number | undefined;
    let doneReason: string | undefined;
    let totalChars = 0;

    const rssSampler = setInterval(() => {
      void this.updatePeakRss();
    }, 150);

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || !line.startsWith('data:')) {
            continue;
          }
          const rawData = line.slice(5).trim();
          if (rawData === '[DONE]') {
            await this.updatePeakRss();
            const latencyMs = Date.now() - startedAt;
            const finalCompletion = completionTokens ?? Math.max(1, Math.round(totalChars / 4));
            const finalTps =
              tokensPerSec ??
              (latencyMs > 0 ? Number(((finalCompletion / latencyMs) * 1000).toFixed(1)) : undefined);
            yield {
              type: 'done',
              doneReason,
              promptTokens,
              completionTokens: finalCompletion,
              tokensPerSec: finalTps,
              ttftMs,
              latencyMs,
            };
            return;
          }

          let parsed: LlamaSsePayload;
          try {
            parsed = JSON.parse(rawData) as LlamaSsePayload;
          } catch {
            continue;
          }
          if (parsed.error?.message) {
            yield { type: 'error', code: 'API_ERROR', message: parsed.error.message };
            return;
          }
          if (parsed.usage) {
            promptTokens = parsed.usage.prompt_tokens ?? promptTokens;
            completionTokens = parsed.usage.completion_tokens ?? completionTokens;
          }
          if (parsed.timings) {
            if (typeof parsed.timings.prompt_n === 'number') {
              promptTokens = parsed.timings.prompt_n;
            }
            if (typeof parsed.timings.predicted_n === 'number') {
              completionTokens = parsed.timings.predicted_n;
            }
            if (typeof parsed.timings.predicted_per_second === 'number') {
              tokensPerSec = Number(parsed.timings.predicted_per_second.toFixed(1));
            }
            if (typeof parsed.timings.cache_n === 'number') {
              this.lastCacheTokens = parsed.timings.cache_n;
            }
          }
          const finish = parsed.choices?.[0]?.finish_reason;
          if (finish) {
            doneReason = finish;
          }
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            if (ttftMs === undefined) {
              ttftMs = Date.now() - startedAt;
            }
            totalChars += delta.length;
            yield { type: 'delta', text: delta };
          }
        }
      }

      await this.updatePeakRss();
      const latencyMs = Date.now() - startedAt;
      yield {
        type: 'done',
        doneReason,
        promptTokens,
        completionTokens: completionTokens ?? Math.max(1, Math.round(totalChars / 4)),
        tokensPerSec,
        ttftMs,
        latencyMs,
      };
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError';
      yield {
        type: 'error',
        code: aborted ? 'ABORTED' : 'API_ERROR',
        message: aborted ? 'Generation stopped.' : err instanceof Error ? err.message : 'Streaming failed.',
      };
    } finally {
      clearInterval(rssSampler);
      reader.releaseLock();
    }
  }
}
