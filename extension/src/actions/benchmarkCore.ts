import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  buildEditResponseGrammar,
  inspectEditCompletion,
  parseStructuredJsonEditResponse,
  SEARCH_REPLACE_JSON_SCHEMA,
} from '../edits/editGrammar';
import { applySearchReplaceBlocks } from '../edits/matcher';
import { parseModelResponse } from '../edits/parser';
import { LlamaServerProvider } from '../providers/llamaServerProvider';
import { OllamaProvider } from '../providers/ollamaProvider';
import { ChatMessage } from '../providers/types';

const execFileAsync = promisify(execFile);

export interface BenchmarkPrompt {
  name: string;
  filePath: string;
  docText: string;
  prompt: string;
  taskInstruction: string;
  verifySemantic: (updatedText: string) => boolean;
}

export const BENCHMARK_SYSTEM_PROMPT =
  'You are a terse coding assistant. Output ONLY SEARCH/REPLACE blocks.';

export const JSON_SCHEMA_SYSTEM_PROMPT =
  'You are a terse coding assistant. Respond ONLY with a JSON object matching the schema: {"edits":[{"filePath":"...","search":"exact existing lines","replace":"new lines"}]}. Do not include markdown fences.';

export const BENCHMARK_PROMPTS: BenchmarkPrompt[] = [
  {
    name: 'Comment above line',
    filePath: 'demo.ts',
    docText: 'export function double(n: number): number {\n  return n * 2;\n}\n',
    taskInstruction: 'Add a short comment above export function double.',
    prompt:
      'File: demo.ts\n```ts\nexport function double(n: number): number {\n  return n * 2;\n}\n```\n\nTask:\nAdd a short comment above export function double.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /\/\/[^\n]*\n\s*export function double|\/\*[\s\S]*?\*\/\s*\n\s*export function double/.test(after),
  },
  {
    name: 'Guard zero division',
    filePath: 'math.ts',
    docText: 'export function divide(a: number, b: number): number {\n  return a / b;\n}\n',
    taskInstruction: 'Throw an Error if b === 0 before dividing.',
    prompt:
      'File: math.ts\n```ts\nexport function divide(a: number, b: number): number {\n  return a / b;\n}\n```\n\nTask:\nThrow an Error if b === 0 before dividing.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /(b\s*===\s*0|!\s*b\b)/.test(after) && /throw\s+new\s+Error/.test(after),
  },
  {
    name: 'Rename variable',
    filePath: 'sum.ts',
    docText: 'const x = [1, 2, 3];\nconst total = x.reduce((a, b) => a + b, 0);\nconsole.log(total);\n',
    taskInstruction: 'Rename x to numbers.',
    prompt:
      'File: sum.ts\n```ts\nconst x = [1, 2, 3];\nconst total = x.reduce((a, b) => a + b, 0);\nconsole.log(total);\n```\n\nTask:\nRename x to numbers.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /\bconst\s+numbers\s*=/.test(after) &&
      /\bnumbers\.reduce/.test(after) &&
      !/\bconst\s+x\s*=/.test(after),
  },
  {
    name: 'Null guard',
    filePath: 'str.ts',
    docText: 'export function upper(name: string | null): string {\n  return name.toUpperCase();\n}\n',
    taskInstruction: 'Return empty string if name is null.',
    prompt:
      'File: str.ts\n```ts\nexport function upper(name: string | null): string {\n  return name.toUpperCase();\n}\n```\n\nTask:\nReturn empty string if name is null.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /(name\s*===\s*null|name\s*==\s*null|!\s*name|name\s*\?\.)/.test(after) &&
      /(?:return\s+['"]{2}|:\s*['"]{2}|\?\?\s*['"]{2})/.test(after),
  },
  {
    name: 'Fix off-by-one loop',
    filePath: 'loop.ts',
    docText:
      'export function sumAll(arr: number[]): number {\n  let s = 0;\n  for (let i = 0; i <= arr.length; i++) {\n    s += arr[i];\n  }\n  return s;\n}\n',
    taskInstruction: 'Fix the off-by-one loop condition.',
    prompt:
      'File: loop.ts\n```ts\nexport function sumAll(arr: number[]): number {\n  let s = 0;\n  for (let i = 0; i <= arr.length; i++) {\n    s += arr[i];\n  }\n  return s;\n}\n```\n\nTask:\nFix the off-by-one loop condition.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /i\s*<\s*arr\.length/.test(after) && !/i\s*<=\s*arr\.length/.test(after),
  },
  {
    name: 'Clamp negative',
    filePath: 'clamp.ts',
    docText: 'export function clampPositive(n: number): number {\n  return n;\n}\n',
    taskInstruction: 'Return 0 when n is less than 0.',
    prompt:
      'File: clamp.ts\n```ts\nexport function clampPositive(n: number): number {\n  return n;\n}\n```\n\nTask:\nReturn 0 when n is less than 0.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /(n\s*<\s*0|n\s*<=\s*0|Math\.max\s*\(\s*0\s*,\s*n\s*\))/.test(after),
  },
  {
    name: 'Empty array guard',
    filePath: 'arr.ts',
    docText: 'export function firstItem(items: string[]): string {\n  return items[0];\n}\n',
    taskInstruction:
      'Return undefined if items is empty and update return type to string | undefined.',
    prompt:
      'File: arr.ts\n```ts\nexport function firstItem(items: string[]): string {\n  return items[0];\n}\n```\n\nTask:\nReturn undefined if items is empty and update return type to string | undefined.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /string\s*\|\s*undefined/.test(after) &&
      /(items\.length\s*===\s*0|items\.length\s*>\s*0|items\.length\s*<\s*1|!\s*items\.length|items\?\.\[0\])/.test(
        after,
      ),
  },
  {
    name: 'Safe JSON parse',
    filePath: 'cfg.ts',
    docText:
      'export function parseConfig(raw: string): Record<string, unknown> {\n  return JSON.parse(raw);\n}\n',
    taskInstruction: 'Wrap JSON.parse in try/catch and return {} on error.',
    prompt:
      'File: cfg.ts\n```ts\nexport function parseConfig(raw: string): Record<string, unknown> {\n  return JSON.parse(raw);\n}\n```\n\nTask:\nWrap JSON.parse in try/catch and return {} on error.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /try\s*\{[\s\S]*JSON\.parse\(raw\)[\s\S]*\}\s*catch/.test(after) &&
      /return\s*\{\s*\}/.test(after),
  },
  {
    name: 'Deduplicate array',
    filePath: 'uniq.ts',
    docText: 'export function uniqueIds(ids: string[]): string[] {\n  return ids;\n}\n',
    taskInstruction: 'Return deduplicated array using Set.',
    prompt:
      'File: uniq.ts\n```ts\nexport function uniqueIds(ids: string[]): string[] {\n  return ids;\n}\n```\n\nTask:\nReturn deduplicated array using Set.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) => /new\s+Set\s*\(\s*ids\s*\)/.test(after),
  },
  {
    name: 'Strict equality',
    filePath: 'state.ts',
    docText: 'export function isReady(status: string): boolean {\n  return status == "ready";\n}\n',
    taskInstruction: 'Use strict equality === instead of ==.',
    prompt:
      'File: state.ts\n```ts\nexport function isReady(status: string): boolean {\n  return status == "ready";\n}\n```\n\nTask:\nUse strict equality === instead of ==.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /status\s*===\s*["']ready["']/.test(after) && !/status\s*==\s*["']ready["']/.test(after),
  },
  {
    name: 'Trim whitespace',
    filePath: 'email.ts',
    docText: 'export function cleanEmail(email: string): string {\n  return email.toLowerCase();\n}\n',
    taskInstruction: 'Trim leading/trailing whitespace before lowercasing.',
    prompt:
      'File: email.ts\n```ts\nexport function cleanEmail(email: string): string {\n  return email.toLowerCase();\n}\n```\n\nTask:\nTrim leading/trailing whitespace before lowercasing.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) => /email\.trim\(\)\.toLowerCase\(\)/.test(after),
  },
  {
    name: 'Explicit return type',
    filePath: 'sq.ts',
    docText: 'export function square(n: number) {\n  return n * n;\n}\n',
    taskInstruction: 'Add explicit : number return type to square.',
    prompt:
      'File: sq.ts\n```ts\nexport function square(n: number) {\n  return n * n;\n}\n```\n\nTask:\nAdd explicit : number return type to square.\nRespond ONLY with a SEARCH/REPLACE block:\n<<<<<<< SEARCH\nexact existing lines\n=======\nnew lines\n>>>>>>> REPLACE',
    verifySemantic: (after) =>
      /square\s*\(\s*n\s*:\s*number\s*\)\s*:\s*number/.test(after),
  },
];

export type EditFailureBucket =
  | 'no_block_produced'
  | 'malformed_block'
  | 'truncated_by_numPredict'
  | 'search_not_found'
  | 'applied_wrong_result'
  | 'applied_and_correct';

export interface FailureBreakdown {
  no_block_produced: number;
  malformed_block: number;
  truncated_by_numPredict: number;
  search_not_found: number;
  applied_wrong_result: number;
  applied_and_correct: number;
}

export interface ModelBenchmarkRow {
  id: string;
  provider: 'ollama' | 'llama-server';
  label: string;
  model: string;
  editFormat: 'search-replace' | 'search-replace-gbnf' | 'ollama-json-schema';
  medianTokPerSec: number;
  medianTtftMs: number;
  editsApplied: number;
  editsCorrect: number;
  totalPrompts: number;
  peakMemoryMb: number;
  repeats: number;
  breakdown: FailureBreakdown;
}

export function buildJsonSchemaEditPrompt(bp: BenchmarkPrompt): string {
  return [
    `File: ${bp.filePath}`,
    '```ts',
    bp.docText.trimEnd(),
    '```',
    '',
    `Task:\n${bp.taskInstruction}`,
    'Respond with JSON matching {"edits":[{"search":"exact existing lines","replace":"new lines"}]}.',
  ].join('\n');
}

export function computeMedian(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Number(sorted[mid].toFixed(1));
  }
  return Number(((sorted[mid - 1] + sorted[mid]) / 2).toFixed(1));
}

export function evaluateEditReply(params: {
  promptItem: BenchmarkPrompt;
  reply: string;
  doneReason?: string;
  format: 'search-replace' | 'ollama-json-schema';
  extraSyntaxCheck?: (before: string, after: string) => boolean;
}): { bucket: EditFailureBucket; applied: boolean; correct: boolean; detail?: string } {
  const { promptItem, reply, doneReason, format, extraSyntaxCheck } = params;

  if (format === 'ollama-json-schema') {
    if (doneReason === 'length' && reply.trim().length > 0 && !reply.trim().endsWith('}')) {
      return { bucket: 'truncated_by_numPredict', applied: false, correct: false, detail: 'json truncated' };
    }
    const parsedJson = parseStructuredJsonEditResponse(reply);
    if (parsedJson.parseError) {
      return { bucket: 'malformed_block', applied: false, correct: false, detail: parsedJson.parseError };
    }
    if (parsedJson.editBlocks.length === 0) {
      return {
        bucket: 'no_block_produced',
        applied: false,
        correct: false,
        detail: parsedJson.noChangeReason || 'empty edits array',
      };
    }
    const applied = applySearchReplaceBlocks(promptItem.docText, parsedJson.editBlocks);
    if (!applied.ok) {
      return { bucket: 'search_not_found', applied: false, correct: false, detail: applied.error };
    }
    const semanticOk = promptItem.verifySemantic(applied.updatedText);
    const syntaxOk = extraSyntaxCheck ? extraSyntaxCheck(promptItem.docText, applied.updatedText) : true;
    if (!semanticOk || !syntaxOk) {
      return {
        bucket: 'applied_wrong_result',
        applied: true,
        correct: false,
        detail: `semanticOk=${semanticOk}, syntaxOk=${syntaxOk}`,
      };
    }
    return { bucket: 'applied_and_correct', applied: true, correct: true };
  }

  const completionState = inspectEditCompletion(reply, doneReason);
  const parsed = parseModelResponse(reply);
  if (completionState.truncated && parsed.editBlocks.length === 0) {
    return { bucket: 'truncated_by_numPredict', applied: false, correct: false, detail: 'truncated' };
  }
  if (parsed.editBlocks.length === 0) {
    const hasMarkers = /<<<<<<<|=======|>>>>>>>/.test(reply);
    return {
      bucket: hasMarkers ? 'malformed_block' : 'no_block_produced',
      applied: false,
      correct: false,
      detail: completionState.noChangeReason || 'no block',
    };
  }
  const applied = applySearchReplaceBlocks(promptItem.docText, parsed.editBlocks);
  if (!applied.ok) {
    return { bucket: 'search_not_found', applied: false, correct: false, detail: applied.error };
  }
  const semanticOk = promptItem.verifySemantic(applied.updatedText);
  const syntaxOk = extraSyntaxCheck ? extraSyntaxCheck(promptItem.docText, applied.updatedText) : true;
  if (!semanticOk || !syntaxOk) {
    return {
      bucket: 'applied_wrong_result',
      applied: true,
      correct: false,
      detail: `semanticOk=${semanticOk}, syntaxOk=${syntaxOk}`,
    };
  }
  return { bucket: 'applied_and_correct', applied: true, correct: true };
}

export async function sampleOllamaMemoryMb(ollamaBaseUrl = 'http://localhost:11434'): Promise<number> {
  let processRssMb = 0;
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'rss=,comm='], { timeout: 2000 });
    let totalKb = 0;
    for (const line of stdout.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(.+)$/);
      if (m && /\bollama\b/i.test(m[2])) {
        totalKb += Number.parseInt(m[1], 10);
      }
    }
    processRssMb = Number((totalKb / 1024).toFixed(1));
  } catch {
    processRssMb = 0;
  }

  let apiSizeMb = 0;
  try {
    const res = await fetch(`${ollamaBaseUrl.replace(/\/+$/, '')}/api/ps`);
    if (res.ok) {
      const json = (await res.json()) as { models?: Array<{ size_vram?: number; size?: number }> };
      const sumBytes = (json.models ?? []).reduce(
        (acc, m) => acc + (m.size_vram || m.size || 0),
        0,
      );
      apiSizeMb = Number((sumBytes / (1024 * 1024)).toFixed(1));
    }
  } catch {
    apiSizeMb = 0;
  }

  return Math.max(processRssMb, apiSizeMb);
}

export async function stopAllOllamaModels(
  ollama: OllamaProvider,
  ollamaBaseUrl = 'http://localhost:11434',
): Promise<void> {
  const cleanUrl = ollamaBaseUrl.replace(/\/+$/, '');
  let loadedNames: string[] = [];
  try {
    const res = await fetch(`${cleanUrl}/api/ps`);
    if (res.ok) {
      const json = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
      loadedNames = (json.models ?? [])
        .map((m) => m.name || m.model || '')
        .filter(Boolean);
    }
  } catch {
    return;
  }

  for (const name of loadedNames) {
    try {
      await execFileAsync('ollama', ['stop', name], { timeout: 5000 });
    } catch {
      await ollama.unloadModel(name).catch(() => {});
    }
  }

  for (let i = 0; i < 12; i++) {
    try {
      const res = await fetch(`${cleanUrl}/api/ps`);
      if (res.ok) {
        const json = (await res.json()) as { models?: unknown[] };
        if (!json.models || json.models.length === 0) {
          return;
        }
      }
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

export interface BenchmarkEngineSpec {
  id: string;
  provider: 'ollama' | 'llama-server';
  label: string;
  model: string;
  editFormat: 'search-replace' | 'search-replace-gbnf' | 'ollama-json-schema';
  grammar?: string;
  ollamaFormat?: Record<string, unknown>;
  llamaOverride?: { draftModelPath?: string; draftMax?: number; numCtx?: number };
}

export interface FairBenchmarkOptions {
  ollama?: OllamaProvider;
  ollamaModel?: string;
  ollamaBaseUrl?: string;
  includeOllamaJsonSchema?: boolean;
  llamaServer?: LlamaServerProvider;
  llamaModelLabel?: string;
  includeLlamaGbnf?: boolean;
  speculativeConfigs?: Array<{ label: string; draftModelPath: string; draftMax: number }>;
  customSpecs?: BenchmarkEngineSpec[];
  prompts?: BenchmarkPrompt[];
  repeats?: number;
  cooldownMs?: number;
  extraSyntaxCheck?: (before: string, after: string) => boolean;
  onCaseEvaluated?: (specId: string, promptName: string, outcome: { bucket: EditFailureBucket; applied: boolean; correct: boolean; detail?: string; reply: string }) => void;
  signal?: AbortSignal;
  onProgress?: (msg: string) => void;
}

function emptyBreakdown(): FailureBreakdown {
  return {
    no_block_produced: 0,
    malformed_block: 0,
    truncated_by_numPredict: 0,
    search_not_found: 0,
    applied_wrong_result: 0,
    applied_and_correct: 0,
  };
}

export async function runFairBenchmarkSuite(opts: FairBenchmarkOptions): Promise<ModelBenchmarkRow[]> {
  const prompts = opts.prompts ?? BENCHMARK_PROMPTS;
  const repeats = Math.max(5, opts.repeats ?? 5);
  const cooldownMs = opts.cooldownMs ?? 2000;
  const ollamaUrl = opts.ollamaBaseUrl ?? 'http://localhost:11434';

  const specs: BenchmarkEngineSpec[] = opts.customSpecs ? [...opts.customSpecs] : [];
  if (!opts.customSpecs) {
    if (opts.ollama && opts.ollamaModel) {
      specs.push({
        id: 'ollama-baseline',
        provider: 'ollama',
        label: `Ollama (${opts.ollamaModel})`,
        model: opts.ollamaModel,
        editFormat: 'search-replace',
      });
      if (opts.includeOllamaJsonSchema) {
        specs.push({
          id: 'ollama-json-schema',
          provider: 'ollama',
          label: `Ollama JSON Schema (${opts.ollamaModel})`,
          model: opts.ollamaModel,
          editFormat: 'ollama-json-schema',
          ollamaFormat: SEARCH_REPLACE_JSON_SCHEMA,
        });
      }
    }
    if (opts.llamaServer) {
      const labelModel = opts.llamaModelLabel || 'qwen2.5-coder:7b';
      if (opts.includeLlamaGbnf !== false) {
        specs.push({
          id: 'llama-sr-gbnf',
          provider: 'llama-server',
          label: `llama-server SEARCH/REPLACE GBNF (${labelModel})`,
          model: labelModel,
          editFormat: 'search-replace-gbnf',
          grammar: buildEditResponseGrammar(),
        });
      }
      for (const specCfg of opts.speculativeConfigs ?? []) {
        specs.push({
          id: `llama-spec-${specCfg.draftMax}`,
          provider: 'llama-server',
          label: specCfg.label,
          model: labelModel,
          editFormat: 'search-replace-gbnf',
          grammar: buildEditResponseGrammar(),
          llamaOverride: {
            draftModelPath: specCfg.draftModelPath,
            draftMax: specCfg.draftMax,
            numCtx: 4096,
          },
        });
      }
    }
  }
  if (specs.length === 0) return [];

  const stats = new Map<
    string,
    {
      tokPerSec: number[];
      ttftMs: number[];
      peakMemoryMb: number;
      applied: number;
      correct: number;
      breakdown: FailureBreakdown;
    }
  >();
  for (const s of specs) {
    stats.set(s.id, {
      tokPerSec: [],
      ttftMs: [],
      peakMemoryMb: 0,
      applied: 0,
      correct: 0,
      breakdown: emptyBreakdown(),
    });
  }

  const runSinglePass = async (
    spec: BenchmarkEngineSpec,
    isWarmup: boolean,
    recordEdits: boolean,
  ) => {
    if (opts.signal?.aborted) return;
    const acc = stats.get(spec.id)!;

    if (spec.provider === 'ollama' && opts.ollama) {
      if (opts.llamaServer) await opts.llamaServer.stop();
      const passPrompts = isWarmup ? [prompts[0]] : prompts;
      const isJson = spec.editFormat === 'ollama-json-schema';
      for (let i = 0; i < passPrompts.length; i++) {
        if (opts.signal?.aborted) break;
        const bp = passPrompts[i];
        opts.onProgress?.(`${spec.label} (${isWarmup ? 'warmup' : `${i + 1}/${passPrompts.length}`})`);
        const messages: ChatMessage[] = [
          { role: 'system', content: isJson ? JSON_SCHEMA_SYSTEM_PROMPT : BENCHMARK_SYSTEM_PROMPT },
          { role: 'user', content: isJson ? buildJsonSchemaEditPrompt(bp) : bp.prompt },
        ];
        let reply = '';
        let doneReason: string | undefined;
        for await (const ev of opts.ollama.stream(messages, {
          model: spec.model,
          numCtx: 4096,
          numPredict: 300,
          temperature: 0.2,
          think: false,
          format: spec.ollamaFormat,
          signal: opts.signal,
        })) {
          if (ev.type === 'delta') reply += ev.text;
          else if (ev.type === 'done') {
            doneReason = ev.doneReason;
            if (!isWarmup) {
              if (ev.tokensPerSec !== undefined) acc.tokPerSec.push(ev.tokensPerSec);
              if (ev.ttftMs !== undefined) acc.ttftMs.push(ev.ttftMs);
            }
          }
        }
        const rss = await sampleOllamaMemoryMb(ollamaUrl);
        if (rss > acc.peakMemoryMb) acc.peakMemoryMb = rss;
        if (recordEdits) {
          const outcome = evaluateEditReply({
            promptItem: bp,
            reply,
            doneReason,
            format: isJson ? 'ollama-json-schema' : 'search-replace',
            extraSyntaxCheck: opts.extraSyntaxCheck,
          });
          acc.breakdown[outcome.bucket]++;
          if (outcome.applied) acc.applied++;
          if (outcome.correct) acc.correct++;
          opts.onCaseEvaluated?.(spec.id, bp.name, { ...outcome, reply });
        }
      }
      await stopAllOllamaModels(opts.ollama, ollamaUrl);
      return;
    }

    if (spec.provider === 'llama-server' && opts.llamaServer) {
      if (opts.ollama) await stopAllOllamaModels(opts.ollama, ollamaUrl);
      opts.llamaServer.resetPeakRss();
      if (spec.llamaOverride) {
        await opts.llamaServer.ensureStarted(spec.llamaOverride);
      } else {
        await opts.llamaServer.ensureStarted({ numCtx: 4096, draftModelPath: '' });
      }
      const passPrompts = isWarmup ? [prompts[0]] : prompts;
      for (let i = 0; i < passPrompts.length; i++) {
        if (opts.signal?.aborted) break;
        const bp = passPrompts[i];
        opts.onProgress?.(`${spec.label} (${isWarmup ? 'warmup' : `${i + 1}/${passPrompts.length}`})`);
        const messages: ChatMessage[] = [
          { role: 'system', content: BENCHMARK_SYSTEM_PROMPT },
          { role: 'user', content: bp.prompt },
        ];
        let reply = '';
        let doneReason: string | undefined;
        for await (const ev of opts.llamaServer.stream(messages, {
          model: spec.model,
          numCtx: 4096,
          numPredict: 300,
          temperature: 0.2,
          grammar: spec.grammar,
          draftModelPath: spec.llamaOverride?.draftModelPath ?? '',
          draftMax: spec.llamaOverride?.draftMax,
          signal: opts.signal,
        })) {
          if (ev.type === 'delta') reply += ev.text;
          else if (ev.type === 'done') {
            doneReason = ev.doneReason;
            if (!isWarmup) {
              if (ev.tokensPerSec !== undefined) acc.tokPerSec.push(ev.tokensPerSec);
              if (ev.ttftMs !== undefined) acc.ttftMs.push(ev.ttftMs);
            }
          }
        }
        const rss = opts.llamaServer.getStats().peakRssMb;
        if (rss > acc.peakMemoryMb) acc.peakMemoryMb = rss;
        if (recordEdits) {
          const outcome = evaluateEditReply({
            promptItem: bp,
            reply,
            doneReason,
            format: 'search-replace',
            extraSyntaxCheck: opts.extraSyntaxCheck,
          });
          acc.breakdown[outcome.bucket]++;
          if (outcome.applied) acc.applied++;
          if (outcome.correct) acc.correct++;
          opts.onCaseEvaluated?.(spec.id, bp.name, { ...outcome, reply });
        }
      }
      await opts.llamaServer.stop();
    }
  };

  for (const s of specs) {
    if (opts.signal?.aborted) break;
    await runSinglePass(s, true, false);
    if (cooldownMs > 0) await new Promise((r) => setTimeout(r, cooldownMs));
  }

  for (let rep = 0; rep < repeats; rep++) {
    if (opts.signal?.aborted) break;
    const rotated = specs.slice(rep % specs.length).concat(specs.slice(0, rep % specs.length));
    for (const s of rotated) {
      if (opts.signal?.aborted) break;
      opts.onProgress?.(`Repeat ${rep + 1}/${repeats}: ${s.label}`);
      await runSinglePass(s, false, rep === 0);
      if (cooldownMs > 0) await new Promise((r) => setTimeout(r, cooldownMs));
    }
  }

  return specs.map((s) => {
    const acc = stats.get(s.id)!;
    return {
      id: s.id,
      provider: s.provider,
      label: s.label,
      model: s.model,
      editFormat: s.editFormat,
      medianTokPerSec: computeMedian(acc.tokPerSec),
      medianTtftMs: Math.round(computeMedian(acc.ttftMs)),
      editsApplied: acc.applied,
      editsCorrect: acc.correct,
      totalPrompts: prompts.length,
      peakMemoryMb: acc.peakMemoryMb,
      repeats,
      breakdown: acc.breakdown,
    };
  });
}
