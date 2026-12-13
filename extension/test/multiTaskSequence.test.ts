import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module = require('node:module');
import * as os from 'node:os';
import * as path from 'node:path';
import { budgetPromptMessages, sanitizeHistoryForMode } from '../src/context/promptBudget';
import { buildMessages, EDIT_FORMAT_RULES_FOOTER } from '../src/context/promptBuilder';
import { SessionPromptMemory } from '../src/context/promptMemory';
import { TEXT_TOOL_PROTOCOL_FOOTER } from '../src/tools/toolProtocol';
import { ChatMessage } from '../src/providers/types';

function startMockFetchRouter(
  handler: (url: string, body: Record<string, unknown>, callIdx: number) => Response | Promise<Response>,
): { install: () => () => void; urls: string[] } {
  let calls = 0;
  const urls: string[] = [];
  const origFetch = globalThis.fetch;
  return {
    urls,
    install() {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/api/tags')) {
          return new Response(
            JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b', size: 4_700_000_000 }] }),
            { status: 200 },
          );
        }
        calls++;
        urls.push(url);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        return handler(url, body, calls);
      }) as typeof fetch;
      return () => {
        globalThis.fetch = origFetch;
      };
    },
  };
}

function makeSequenceHarness(params: {
  ollamaBaseUrl: string;
  wsDir: string;
  storageDir: string;
  numCtx?: number;
  maxSteps?: number;
}) {
  const settings = new Map<string, unknown>([
    ['ollama.baseUrl', params.ollamaBaseUrl],
    ['ollama.model', 'qwen2.5-coder:7b'],
    ['ollama.keepAlive', '5m'],
    ['ollama.think', false],
    ['routing.mode', 'local'],
    ['chat.mode', 'ask'],
    ['permissions.mode', 'auto-edit'],
    ['privacy.level', 'local-only'],
    ['performance.numCtx', params.numCtx ?? 6144],
    ['performance.numPredict', 1024],
    ['journal.modelSummaries', false],
    ['tokenSaver.enabled', true],
    ['tokenSaver.contextPlanner', false],
    ['agent.maxSteps', params.maxSteps ?? 12],
    ['agent.maxTokensPerRun', 50000],
    ['agent.maxMinutesPerRun', 5],
    ['agent.maxCostUsdPerRun', 0.25],
  ]);

  const activeFilePath = path.join(params.wsDir, 'src', 'app.ts');
  const makeDoc = (filePath: string) => {
    const readText = () => fs.readFileSync(filePath, 'utf8');
    return {
      uri: { fsPath: filePath, scheme: 'file', toString: () => `file://${filePath}` },
      fileName: filePath,
      languageId: 'typescript',
      eol: 1,
      getText: readText,
      get lineCount() {
        return readText().split('\n').length;
      },
      lineAt: (i: number) => ({ text: readText().split('\n')[i] ?? '' }),
      positionAt: (offset: number) => {
        const prefix = readText().slice(0, offset).split('\n');
        return { line: prefix.length - 1, character: prefix[prefix.length - 1].length };
      },
    };
  };

  const mockVscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [
        { name: 'seq-ws', uri: { fsPath: params.wsDir, scheme: 'file', toString: () => `file://${params.wsDir}` } },
      ],
      textDocuments: [],
      getConfiguration: () => ({
        get: <T>(k: string, d: T): T => (settings.has(k) ? (settings.get(k) as T) : d),
        inspect: (k: string) =>
          settings.has(k)
            ? { globalValue: settings.get(k), defaultValue: settings.get(k) }
            : { defaultValue: undefined },
        update: async (k: string, v: unknown) => {
          settings.set(k, v);
        },
      }),
      asRelativePath: (u: string | { fsPath: string }) =>
        path.relative(params.wsDir, typeof u === 'string' ? u : u.fsPath),
      findFiles: async () => [{ fsPath: activeFilePath, scheme: 'file' }],
      openTextDocument: async (u: string | { fsPath: string }) =>
        makeDoc(typeof u === 'string' ? u : u.fsPath),
      fs: {
        readFile: async (u: { fsPath: string }) => fs.readFileSync(u.fsPath),
      },
      applyEdit: async () => true,
    },
    window: {
      activeTextEditor: {
        document: makeDoc(activeFilePath),
        selection: { active: { line: 0, character: 0 }, isEmpty: true },
      },
      tabGroups: { all: [] },
      visibleTextEditors: [],
      createTextEditorDecorationType: () => ({ dispose: () => {} }),
      onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
      onDidChangeTextEditorSelection: () => ({ dispose: () => {} }),
      showTextDocument: async (doc: { fileName: string }) => ({
        document: doc,
        revealRange: () => {},
        setDecorations: () => {},
        edit: async (cb: (eb: { replace: (r: unknown, s: string) => void; insert: (p: unknown, s: string) => void; delete: (r: unknown) => void }) => void) => {
          let replaced = '';
          cb({
            replace: (_r: unknown, s: string) => { replaced = s; },
            insert: () => {},
            delete: () => {},
          });
          if (replaced) {
            fs.writeFileSync(doc.fileName, replaced);
          }
          return true;
        },
      }),
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
    },
    languages: {
      getDiagnostics: () => [],
      onDidChangeDiagnostics: () => ({ dispose: () => {} }),
    },
    TabInputTextDiff: class {},
    ViewColumn: { One: 1 },
    TextEditorRevealType: { InCenter: 1, InCenterIfOutsideViewport: 2 },
    EndOfLine: { LF: 1, CRLF: 2 },
    EventEmitter: class {
      event = () => ({ dispose: () => {} });
      fire() {}
      dispose() {}
    },
    ThemeColor: class { constructor(public id: string) {} },
    OverviewRulerLane: { Right: 4 },
    Uri: {
      file: (fp: string) => ({ fsPath: fp, scheme: 'file', toString: () => `file://${fp}` }),
      from: (p: { path?: string; scheme?: string }) => ({
        fsPath: p.path ?? '',
        scheme: p.scheme ?? 'file',
        toString: () => `file://${p.path ?? ''}`,
      }),
      joinPath: (b: { fsPath: string }, ...segs: string[]) => ({
        fsPath: path.join(b.fsPath, ...segs),
        scheme: 'file',
      }),
    },
    Range: class { constructor(public start: unknown, public end: unknown) {} },
    Position: class { constructor(public line: number, public character: number) {} },
    WorkspaceEdit: class {
      replace() {}
      get size() { return 0; }
      entries() { return []; }
    },
    ConfigurationTarget: { Global: 1 },
    DiagnosticSeverity: { Error: 0 },
  };

  for (const k of Object.keys(require.cache)) {
    if (k.includes('/code-y/extension/dist-test/')) {
      delete require.cache[k];
    }
  }
  const mod = Module as unknown as { _load: (req: string, ...a: unknown[]) => unknown };
  const origLoad = mod._load;
  mod._load = function (req: string, ...rest: unknown[]) {
    if (req === 'vscode') return mockVscode;
    return origLoad.apply(this, [req, ...rest]);
  };

  const { OllamaProvider } = require('../src/providers/ollamaProvider');
  const { OpenAICompatProvider } = require('../src/providers/openaiCompatProvider');
  const { ChatViewProvider } = require('../src/ui/chatViewProvider');
  const { WorkspaceChatHistory } = require('../src/storage/chatHistory');
  const { TaskJournal } = require('../src/storage/taskJournal');
  const { UsageLogger } = require('../src/storage/usageLogger');
  const { PermissionAuditLog } = require('../src/tools/auditLog');
  const { EditEngine } = require('../src/edits/editEngine');

  const ollama = new OllamaProvider(() => ({
    baseUrl: String(settings.get('ollama.baseUrl')),
    keepAlive: '5m',
    numCtx: Number(settings.get('performance.numCtx')),
    numPredict: Number(settings.get('performance.numPredict')),
  }));
  const cloud = new OpenAICompatProvider(
    () => ({ preset: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'x', maxTokens: 512 }),
    async () => undefined,
  );
  const noopView = { refresh: async () => {}, appendEntry: () => {}, refreshIfOpen: () => {} };
  const posted: Array<Record<string, unknown>> = [];
  const provider = new ChatViewProvider(
    { fsPath: path.resolve(__dirname, '../..') },
    ollama,
    cloud,
    { hasCloudApiKey: async () => false, getCloudApiKey: async () => undefined },
    new EditEngine(),
    new TaskJournal(path.join(params.storageDir, 'journal.json')),
    new UsageLogger(path.join(params.storageDir, 'usage.json')),
    new WorkspaceChatHistory(params.storageDir),
    { refresh: async () => {} },
    noopView,
    new PermissionAuditLog(path.join(params.storageDir, 'audit.json')),
    noopView,
    { get: () => false, update: async () => {} },
    undefined,
    undefined,
    params.storageDir,
    undefined,
    { approvalTimeoutMs: 500, connectTimeoutMs: 1000, firstTokenTimeoutMs: 1000, idleTimeoutMs: 1000 },
  );

  let handler: ((m: Record<string, unknown>) => Promise<void>) | undefined;
  let disposeHandler: (() => void) | undefined;
  provider.resolveWebviewView({
    visible: true,
    webview: {
      options: {},
      cspSource: 'self',
      html: '',
      asWebviewUri: (u: { fsPath: string }) => u.fsPath,
      postMessage: async (m: Record<string, unknown>) => {
        posted.push(m);
      },
      onDidReceiveMessage: (fn: (m: Record<string, unknown>) => Promise<void>) => {
        handler = fn;
        return { dispose: () => {} };
      },
    },
    onDidDispose: (fn: () => void) => {
      disposeHandler = fn;
      return { dispose: () => {} };
    },
    onDidChangeVisibility: () => ({ dispose: () => {} }),
  });

  return {
    posted,
    sendMessage: (m: Record<string, unknown>) => handler!(m),
    dispose() {
      try { disposeHandler?.(); } catch {}
      mod._load = origLoad;
    },
  };
}

test('budgetPromptMessages shrinks in priority order while preserving system rules, Task, and format footers', () => {
  const bigHistory: ChatMessage[] = [];
  for (let i = 0; i < 8; i++) {
    bigHistory.push({ role: 'user', content: `Turn ${i} question: ` + 'x '.repeat(350) });
    bigHistory.push({ role: 'assistant', content: `Turn ${i} answer: ` + 'y '.repeat(350) });
  }
  const built = buildMessages({
    userPrompt: 'Update greet() to handle empty names',
    history: bigHistory,
    preserveFullHistory: true,
    chatMode: 'agent',
    expectEdit: false,
    enableTools: true,
    context: {
      workspaceFiles: Array.from({ length: 40 }, (_, i) => `src/file${i}.ts`),
      openTabs: ['src/app.ts'],
      activeFilePath: 'src/app.ts',
      activeLanguageId: 'typescript',
      cursorLine: 5,
      windowStartLine: 1,
      windowEndLine: 80,
      totalLines: 80,
      windowedCode: Array.from({ length: 80 }, (_, i) => `export const line${i} = ${i};`).join('\n'),
      mentionedFiles: [{ path: 'src/big.ts', content: 'export const big = true;\n'.repeat(120) }],
    },
    terminalOutput: 'Error line 1\n' + 'stack frame\n'.repeat(90),
  });

  const res = budgetPromptMessages({
    messages: built,
    modelId: 'qwen2.5-coder:7b',
    numCtx: 2048,
    numPredict: 512,
    route: 'local',
    calibrationFactor: 1.25,
  });

  assert.equal(res.shrunk, true);
  assert.ok(res.droppedHistoryCount > 0);
  assert.equal(res.messages[0].content, built[0].content, 'System message must stay verbatim');
  const lastContent = res.messages[res.messages.length - 1].content;
  assert.ok(lastContent.includes('Task:\nUpdate greet() to handle empty names'), 'Task must never be truncated');
  assert.ok(lastContent.includes(TEXT_TOOL_PROTOCOL_FOOTER), 'Tool protocol footer must never be truncated');

  // Verify Edit mode footer also survives aggressive middle trim
  const editBuilt = buildMessages({
    userPrompt: 'Fix export',
    expectEdit: true,
    editFormat: 'search-replace',
    context: {
      workspaceFiles: ['src/a.ts'],
      openTabs: ['src/a.ts'],
      activeFilePath: 'src/a.ts',
      windowStartLine: 1,
      windowEndLine: 100,
      totalLines: 100,
      windowedCode: 'export const veryLong = "' + 'abc '.repeat(1200) + '";',
    },
  });
  const editBudget = budgetPromptMessages({
    messages: editBuilt,
    modelId: 'qwen2.5-coder:7b',
    numCtx: 1024,
    numPredict: 256,
    route: 'local',
    forceAggressiveShrink: true,
  });
  const editLast = editBudget.messages[editBudget.messages.length - 1].content;
  assert.ok(editLast.includes('Task:\nFix export'));
  assert.ok(editLast.includes(EDIT_FORMAT_RULES_FOOTER));
});

test('SessionPromptMemory only skips when content is verbatim in retainedHistory and resets at epoch boundaries', () => {
  const mem = new SessionPromptMemory();
  const baseInput = {
    workspaceFiles: ['src/a.ts', 'src/b.ts'],
    activeFilePath: 'src/a.ts',
    windowStartLine: 1,
    windowEndLine: 10,
    windowedCode: 'export function secretFn() { return 99; }',
    mentionedFiles: [{ path: 'src/b.ts', content: 'export const B_CONST = 777;' }],
  };

  // Turn 1: initial send
  const r1 = mem.checkAndRemember({ ...baseInput, retainedHistory: [] });
  assert.equal(r1.skipWorkspaceFiles, false);
  assert.equal(r1.skipActiveFileContent, false);
  assert.equal(r1.unchangedMentions.size, 0);

  // Turn 2: if retainedHistory only contains summary text without code/tree, nothing is skipped
  const r2 = mem.checkAndRemember({
    ...baseInput,
    retainedHistory: [{ role: 'user', content: 'Explain secretFn' }],
  });
  assert.equal(r2.skipWorkspaceFiles, false);
  assert.equal(r2.skipActiveFileContent, false);
  assert.equal(r2.unchangedMentions.size, 0);

  // Turn 3: if retainedHistory DOES contain code/tree verbatim, dedupe activates cleanly
  const r3 = mem.checkAndRemember({
    ...baseInput,
    retainedHistory: [
      {
        role: 'user',
        content: 'Workspace files:\nsrc/a.ts\nsrc/b.ts\nexport function secretFn() { return 99; }\nexport const B_CONST = 777;',
      },
    ],
  });
  assert.equal(r3.skipWorkspaceFiles, true);
  assert.equal(r3.skipActiveFileContent, true);
  assert.equal(r3.unchangedMentions.has('src/b.ts'), true);

  // Epoch boundary forces full re-send
  assert.equal(mem.syncEpoch(0), false);
  assert.equal(mem.syncEpoch(8), true);
  const r4 = mem.checkAndRemember({
    ...baseInput,
    retainedHistory: [
      { role: 'user', content: 'export function secretFn() { return 99; }' },
    ],
  });
  assert.equal(r4.skipActiveFileContent, false);

  // Mode sanitization strips SEARCH/REPLACE, JSON edits, and tool fences cleanly across modes
  const sanitizedForAsk = sanitizeHistoryForMode(
    [
      {
        role: 'assistant',
        content: '<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE',
      },
      {
        role: 'assistant',
        content: '{"edits":[{"search":"a","replace":"b"}]}',
      },
      {
        role: 'assistant',
        content: 'Checking.\n```tool\n{"name":"read_file","arguments":{"path":"src/a.ts"}}\n```',
      },
    ],
    'ask',
  );
  assert.doesNotMatch(sanitizedForAsk[0].content, /<<<<<<< SEARCH/);
  assert.doesNotMatch(sanitizedForAsk[1].content, /"edits"/);
  assert.doesNotMatch(sanitizedForAsk[2].content, /```tool/);
});

test('16-turn mock sequence enforces fixed num_ctx, mode isolation, truncation retry, loop stop, Stop/error recovery, and New Chat with Summary', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codey-seq-'));
  const wsDir = path.join(tmpDir, 'ws');
  const storageDir = path.join(tmpDir, 'storage');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'app.ts'), 'export function hello() {\n  return "world";\n}\n');

  const encoder = new TextEncoder();
  const capturedReqs: Array<{
    numCtx: number;
    hasFormat: boolean;
    isEditFormat: boolean;
    isAgentFormat: boolean;
    toolsCount: number;
    hasEditRules: boolean;
    hasDedupeStub: boolean;
    userMsgsCount: number;
  }> = [];

  let truncationTriggered = false;
  let loopCalls = 0;
  const mock = startMockFetchRouter((_url, body, idx) => {
    const msgs = (body.messages as Array<{ role: string; content: string }>) ?? [];
    const options = (body.options as Record<string, unknown>) ?? {};
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user')?.content ?? '';
    const allJoined = msgs.map((m) => m.content).join('\n');
    const numCtx = Number(options.num_ctx ?? 0);
    capturedReqs.push({
      numCtx,
      hasFormat: Boolean(body.format),
      isEditFormat: Boolean((body.format as { properties?: Record<string, unknown> } | undefined)?.properties?.edits),
      isAgentFormat: Boolean((body.format as { properties?: Record<string, unknown> } | undefined)?.properties?.tool),
      toolsCount: Array.isArray(body.tools) ? body.tools.length : 0,
      hasEditRules: lastUser.includes('SEARCH/REPLACE') || lastUser.includes('matching this schema'),
      hasDedupeStub: lastUser.includes('unchanged in session memory'),
      userMsgsCount: msgs.length,
    });

    // Inject specific conditions by task content:
    // Turn 4: simulate Ollama truncation once (prompt_eval_count >= num_ctx -> triggers retry once smaller!)
    if (!truncationTriggered && lastUser.includes('4. Trigger truncation detection')) {
      truncationTriggered = true;
      return new Response(
        `${JSON.stringify({ message: { content: 'Truncated half reply' }, done: true, prompt_eval_count: 6144, eval_count: 8 })}\n`,
        { status: 200 },
      );
    }
    // Turn 7: simulate HTTP 500 provider error between tasks
    if (lastUser.includes('7. Error turn recovery test')) {
      return new Response('server error', { status: 500 });
    }
    // Turn 10: Agent repeats identical read_file -> nudge on #2, stop on #3!
    if (allJoined.includes('10. Loop detection stop on repeated reads') && loopCalls < 3 && !lastUser.includes('11. Ask after loop stop')) {
      loopCalls++;
      return new Response(
        `${JSON.stringify({
          message: {
            content: '',
            tool_calls: [{ id: `tc_${idx}`, function: { name: 'read_file', arguments: { path: 'src/app.ts', startLine: 1, endLine: 20 } } }],
          },
          done: true,
          prompt_eval_count: 1400,
          eval_count: 12,
        })}\n`,
        { status: 200 },
      );
    }
    // Turn 13: slow stream aborted cleanly by Stop
    if (lastUser.includes('13. Interrupted by Stop')) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(encoder.encode(`${JSON.stringify({ message: { content: 'Partial ' }, done: false })}\n`));
          },
        }),
        { status: 200 },
      );
    }

    const fmtProps = (body.format as { properties?: Record<string, unknown> } | undefined)?.properties;
    const reply = fmtProps?.tool
      ? JSON.stringify({ tool: 'final_answer', arguments: { answer: `Turn response #${idx}` } })
      : fmtProps?.edits
        ? JSON.stringify({ edits: [{ search: 'return "world";', replace: 'return "code-y";' }] })
        : `Turn response #${idx}`;
    return new Response(
      `${JSON.stringify({
        message: { content: reply },
        done: true,
        prompt_eval_count: lastUser.includes('14. High context usage') ? 4800 : 1800,
        eval_count: 24,
      })}\n`,
      { status: 200 },
    );
  });

  const unpatch = mock.install();
  const h = makeSequenceHarness({
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    wsDir,
    storageDir,
    numCtx: 6144,
  });

  try {
    await h.sendMessage({ type: 'ready' });
    const tasks: Array<{ mode: 'ask' | 'edit' | 'agent'; text: string; expectError?: boolean; stopAfterMs?: number }> = [
      { mode: 'ask', text: '1. Explain hello() in src/app.ts' },
      { mode: 'edit', text: '2. Update return value in src/app.ts' },
      { mode: 'agent', text: '3. Check src/app.ts structure' },
      { mode: 'ask', text: '4. Trigger truncation detection then retry cleanly' },
      { mode: 'edit', text: '5. Modify src/app.ts again' },
      { mode: 'agent', text: '6. Audit src/app.ts without editing' },
      { mode: 'ask', text: '7. Error turn recovery test', expectError: true },
      { mode: 'ask', text: '8. Ask immediately after error' },
      { mode: 'edit', text: '9. Edit after error turn' },
      { mode: 'agent', text: '10. Loop detection stop on repeated reads' },
      { mode: 'ask', text: '11. Ask after loop stop' },
      { mode: 'edit', text: '12. Edit long conversation turn' },
      { mode: 'ask', text: '13. Interrupted by Stop', stopAfterMs: 60 },
      { mode: 'agent', text: '14. High context usage triggers hint banner (>75%)' },
      { mode: 'ask', text: '15. Follow-up ask after high usage' },
    ];

    for (const t of tasks) {
      const startPosted = h.posted.length;
      if (t.stopAfterMs) {
        const p = h.sendMessage({ type: 'send', text: t.text, chatMode: t.mode, routeMode: 'local' });
        await new Promise((r) => setTimeout(r, t.stopAfterMs));
        await h.sendMessage({ type: 'stop' });
        await p;
      } else {
        await h.sendMessage({ type: 'send', text: t.text, chatMode: t.mode, routeMode: 'local' });
      }
      const turnEvents = h.posted.slice(startPosted);
      const terminals = turnEvents.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
      assert.equal(terminals.length, 1, `Task "${t.text}" must emit exactly one terminal event`);
      if (t.expectError) {
        assert.equal(terminals[0].type, 'assistantError');
      } else {
        assert.equal(terminals[0].type, 'assistantDone', `Unexpected error on "${t.text}": ${JSON.stringify(terminals[0])}`);
      }
    }

    // Verify invariants across ALL captured local requests:
    assert.ok(capturedReqs.length >= 16);
    for (const req of capturedReqs) {
      assert.equal(req.numCtx, 6144, 'Every local request must use fixed num_ctx=6144');
      assert.equal(req.hasDedupeStub, false, 'Local requests must never use SessionPromptMemory dedupe stubs');
      if (req.toolsCount > 0) {
        assert.equal(req.hasEditRules, false, 'Agent requests must never carry EDIT_FORMAT_RULES_FOOTER');
        assert.equal(req.isEditFormat, false, 'Agent requests must never enable Edit JSON schema');
        assert.equal(req.isAgentFormat, true, 'Local Agent requests must use AGENT_TOOL_CALL_JSON_SCHEMA');
      }
    }

    // Turn 14 triggered >= 75% context usage hint (4800 / 6144 = 78%)
    const hints = h.posted.filter((m) => m.type === 'contextBudgetHint' && m.show === true);
    assert.ok(hints.length >= 1, 'Expected contextBudgetHint banner when prompt_eval_count >= 75% numCtx');

    // Click "New chat with a summary" -> clears old session and emits carry-over summary card
    const beforeClear = h.posted.length;
    await h.sendMessage({ type: 'newChatWithSummary' });
    const afterClear = h.posted.slice(beforeClear);
    assert.ok(afterClear.some((m) => m.type === 'historyCleared'));
    assert.ok(afterClear.some((m) => m.type === 'assistantDone' && String(m.statusText).includes('Carry-over summary')));

    // Turn 16 after summary starts fresh and succeeds cleanly
    const t16Start = h.posted.length;
    await h.sendMessage({ type: 'send', text: '16. Fresh ask after carry-over summary', chatMode: 'ask', routeMode: 'local' });
    const t16Terminals = h.posted.slice(t16Start).filter((m) => m.type === 'assistantDone');
    assert.equal(t16Terminals.length, 1);

    // Pre-call token cap guard stops BEFORE exceeding maxTokensPerRun
    const { AgentRunBudget } = require('../src/agent/runBudget');
    const budget = new AgentRunBudget(
      { maxSteps: 12, maxTokensPerRun: 5000, maxMinutesPerRun: 5, maxCostUsdPerRun: 0.25 },
      'local',
      'qwen2.5-coder:7b',
    );
    budget.recordModelStep({ promptTokens: 3200, completionTokens: 200, providerReported: true });
    const gate = budget.checkCanStartStep(Date.now(), 2100);
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, 'token_cap');
    assert.match(gate.message, /would exceed token cap/);
  } finally {
    h.dispose();
    unpatch();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
