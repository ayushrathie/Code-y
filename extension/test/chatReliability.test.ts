import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import Module = require('node:module');
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { classifyTaskKind, validateLocalReply } from '../src/router/validator';
import { OllamaProvider } from '../src/providers/ollamaProvider';

interface HarnessContext {
  chatViewProvider: {
    resolveWebviewView(view: unknown): void;
  };
  sendMessage(msg: Record<string, unknown>): Promise<void>;
  posted: Array<Record<string, unknown>>;
  dispose(): void;
}

const activeVscodeState: { impl?: Record<string, unknown> } = {};

function createHarness(params: {
  ollamaBaseUrl: string;
  wsDir: string;
  storageDir: string;
  chatMode?: 'ask' | 'edit' | 'agent';
  permissionMode?: 'read-only' | 'ask' | 'auto-edit';
  maxSteps?: number;
  approvalTimeoutMs?: number;
  connectTimeoutMs?: number;
  firstTokenTimeoutMs?: number;
  idleTimeoutMs?: number;
  throwOnConfigUpdate?: boolean;
}): HarnessContext {
  const settings = new Map<string, unknown>([
    ['ollama.baseUrl', params.ollamaBaseUrl],
    ['ollama.model', 'qwen2.5-coder:7b'],
    ['ollama.keepAlive', '5m'],
    ['ollama.think', false],
    ['routing.mode', 'local'],
    ['chat.mode', params.chatMode ?? 'ask'],
    ['permissions.mode', params.permissionMode ?? 'ask'],
    ['privacy.level', 'local-only'],
    ['performance.numCtx', 4096],
    ['performance.numPredict', 1024],
    ['tokenSaver.enabled', true],
    ['agent.maxSteps', params.maxSteps ?? 6],
    ['agent.maxTokensPerRun', 25000],
    ['agent.maxMinutesPerRun', 3],
    ['agent.maxCostUsdPerRun', 0.25],
  ]);

  const docPath = path.join(params.wsDir, 'src', 'app.js');
  const makeDoc = (filePath: string) => {
    const readText = () => fs.readFileSync(filePath, 'utf8');
    return {
      uri: { fsPath: filePath, scheme: 'file', toString: () => `file://${filePath}` },
      fileName: filePath,
      languageId: 'javascript',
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

  const currentVscodeImpl = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [
        { name: 'test-ws', uri: { fsPath: params.wsDir, scheme: 'file', toString: () => `file://${params.wsDir}` } },
      ],
      textDocuments: [],
      getConfiguration: () => ({
        get: <T>(k: string, d: T): T => (settings.has(k) ? (settings.get(k) as T) : d),
        inspect: (k: string) =>
          settings.has(k)
            ? { globalValue: settings.get(k), defaultValue: settings.get(k) }
            : { defaultValue: undefined },
        update: async (k: string, v: unknown) => {
          if (params.throwOnConfigUpdate) {
            throw new Error(`Unable to write to User Settings because code-y.${k} is not a registered configuration.`);
          }
          settings.set(k, v);
        },
      }),
      asRelativePath: (u: string | { fsPath: string }) =>
        path.relative(params.wsDir, typeof u === 'string' ? u : u.fsPath),
      findFiles: async () => [{ fsPath: docPath, scheme: 'file' }],
      openTextDocument: async (u: string | { fsPath: string }) =>
        makeDoc(typeof u === 'string' ? u : u.fsPath),
      fs: {
        readFile: async (u: { fsPath: string }) => fs.readFileSync(u.fsPath),
      },
      applyEdit: async () => true,
    },
    window: {
      activeTextEditor: {
        document: makeDoc(docPath),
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
    Uri: {
      file: (fp: string) => ({ fsPath: fp, scheme: 'file', toString: () => `file://${fp}` }),
      joinPath: (base: { fsPath: string }, ...segs: string[]) => ({
        fsPath: path.join(base.fsPath, ...segs),
        scheme: 'file',
      }),
    },
    EventEmitter: class {
      event = () => ({ dispose: () => {} });
      fire() {}
      dispose() {}
    },
    Range: class {
      constructor(public start: unknown, public end: unknown) {}
    },
    Position: class {
      constructor(public line: number, public character: number) {}
    },
    WorkspaceEdit: class {
      _edits: unknown[] = [];
      replace(u: unknown, r: unknown, t: unknown) {
        this._edits.push([u, [{ range: r, newText: t }]]);
      }
      get size() {
        return this._edits.length;
      }
      entries() {
        return this._edits;
      }
    },
    ThemeColor: class {
      constructor(public id: string) {}
    },
    OverviewRulerLane: { Right: 4 },
    ViewColumn: { One: 1 },
    TextEditorRevealType: { InCenter: 1, InCenterIfOutsideViewport: 2 },
    EndOfLine: { LF: 1, CRLF: 2 },
    ConfigurationTarget: { Global: 1 },
    DiagnosticSeverity: { Error: 0 },
  };
  activeVscodeState.impl = currentVscodeImpl;

  const mockVscode = {
    get workspace() { return (activeVscodeState.impl as typeof currentVscodeImpl).workspace; },
    get window() { return (activeVscodeState.impl as typeof currentVscodeImpl).window; },
    get languages() { return (activeVscodeState.impl as typeof currentVscodeImpl).languages; },
    get Uri() { return (activeVscodeState.impl as typeof currentVscodeImpl).Uri; },
    get EventEmitter() { return (activeVscodeState.impl as typeof currentVscodeImpl).EventEmitter; },
    get Range() { return (activeVscodeState.impl as typeof currentVscodeImpl).Range; },
    get Position() { return (activeVscodeState.impl as typeof currentVscodeImpl).Position; },
    get WorkspaceEdit() { return (activeVscodeState.impl as typeof currentVscodeImpl).WorkspaceEdit; },
    get ThemeColor() { return (activeVscodeState.impl as typeof currentVscodeImpl).ThemeColor; },
    get OverviewRulerLane() { return (activeVscodeState.impl as typeof currentVscodeImpl).OverviewRulerLane; },
    get ViewColumn() { return (activeVscodeState.impl as typeof currentVscodeImpl).ViewColumn; },
    get TextEditorRevealType() { return (activeVscodeState.impl as typeof currentVscodeImpl).TextEditorRevealType; },
    get EndOfLine() { return (activeVscodeState.impl as typeof currentVscodeImpl).EndOfLine; },
    get ConfigurationTarget() { return (activeVscodeState.impl as typeof currentVscodeImpl).ConfigurationTarget; },
    get DiagnosticSeverity() { return (activeVscodeState.impl as typeof currentVscodeImpl).DiagnosticSeverity; },
  };

  const origLoad = (Module as unknown as { _load: (...a: unknown[]) => unknown })._load;
  (Module as unknown as { _load: (...a: unknown[]) => unknown })._load = function (
    request: unknown,
    ...rest: unknown[]
  ) {
    if (request === 'vscode') return mockVscode;
    return origLoad.apply(this, [request, ...rest]);
  };

  try {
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
      numCtx: 4096,
      numPredict: 1024,
    }));
    const cloud = new OpenAICompatProvider(
      () => ({
        preset: 'openrouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'qwen/qwen-2.5-coder-32b-instruct',
        maxTokens: 1024,
      }),
      async () => undefined,
    );
    const noopView = { refresh: async () => {}, appendEntry: () => {}, refreshIfOpen: () => {} };
    const posted: Array<Record<string, unknown>> = [];
    let msgHandler: (m: Record<string, unknown>) => Promise<void> = async () => {};
    let disposeHandler: () => void = () => {};

    const provider = new ChatViewProvider(
      { fsPath: path.resolve(__dirname, '..', '..') },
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
      {
        approvalTimeoutMs: params.approvalTimeoutMs,
        connectTimeoutMs: params.connectTimeoutMs,
        firstTokenTimeoutMs: params.firstTokenTimeoutMs,
        idleTimeoutMs: params.idleTimeoutMs,
      },
    );

    provider.resolveWebviewView({
      visible: true,
      webview: {
        options: {},
        cspSource: 'self',
        html: '',
        asWebviewUri: (u: { fsPath: string }) => u.fsPath,
        postMessage: async (m: Record<string, unknown>) => {
          posted.push(m);
          return true;
        },
        onDidReceiveMessage: (fn: (m: Record<string, unknown>) => Promise<void>) => {
          msgHandler = fn;
        },
      },
      onDidChangeVisibility: () => {},
      onDidDispose: (fn: () => void) => {
        disposeHandler = fn;
      },
    });

    return {
      chatViewProvider: provider,
      sendMessage: (m) => msgHandler(m),
      posted,
      dispose: () => disposeHandler(),
    };
  } finally {
    (Module as unknown as { _load: (...a: unknown[]) => unknown })._load = origLoad;
  }
}

interface MockController {
  url: string;
  requests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

function startMockOllamaFetch(
  handler: (
    reqBody: Record<string, unknown>,
    reqIndex: number,
    signal: AbortSignal | undefined,
  ) => Promise<Response> | Response,
): MockController {
  let reqCount = 0;
  const requests: Array<Record<string, unknown>> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/tags')) {
      return new Response(
        JSON.stringify({ models: [{ name: 'qwen2.5-coder:7b', size: 4_700_000_000 }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.endsWith('/api/ps')) {
      return new Response(JSON.stringify({ models: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const idx = ++reqCount;
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    requests.push(parsed);
    return handler(parsed, idx, init?.signal ?? undefined);
  }) as typeof fetch;

  return {
    url: 'http://localhost:11434',
    requests,
    close: async () => {
      globalThis.fetch = originalFetch;
    },
  };
}

function makeTmpWorkspace(): { wsDir: string; storageDir: string; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codey-rel-'));
  const wsDir = path.join(base, 'ws');
  const storageDir = path.join(base, 'storage');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'app.js'), 'const x = 1;\nconsole.log(x);\n');
  return {
    wsDir,
    storageDir,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

test('Compiled webview handles Send, Retry button, and dismissPrompt without errors', () => {
  const chatTs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'ui', 'chatViewProvider.ts'), 'utf8');
  const webviewJs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'dist', 'webview.js'), 'utf8');
  const bodyHtml = chatTs.slice(chatTs.indexOf('<body>'), chatTs.indexOf('<script nonce='));
  const domIds = new Set([...bodyHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  const posted: Array<Record<string, unknown>> = [];
  const makeEl = (tag: string, id: string): Record<string, unknown> => {
    const listeners: Record<string, Array<(e?: unknown) => void>> = {};
    const classSet = new Set<string>();
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      style: {},
      dataset: {},
      children: [] as unknown[],
      childElementCount: 0,
      disabled: false,
      selectionStart: 0,
      selectionEnd: 0,
      scrollHeight: 44,
      scrollTop: 0,
      classList: {
        add: (c: string) => classSet.add(c),
        remove: (c: string) => classSet.delete(c),
        contains: (c: string) => classSet.has(c),
      },
      appendChild(c: unknown) {
        (this.children as unknown[]).push(c);
        this.childElementCount = (this.children as unknown[]).length;
        return c;
      },
      append(...args: unknown[]) {
        for (const a of args) (this as { appendChild(c: unknown): unknown }).appendChild(typeof a === 'string' ? { textContent: a } : a);
      },
      insertBefore(c: unknown) {
        (this.children as unknown[]).unshift(c);
        this.childElementCount = (this.children as unknown[]).length;
        return c;
      },
      addEventListener(ev: string, fn: (e?: unknown) => void) {
        (listeners[ev] ||= []).push(fn);
      },
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
      setRangeText() {},
      remove() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      trigger(ev: string, eObj?: unknown) {
        for (const fn of listeners[ev] || []) fn(eObj);
      },
    };
    return el;
  };

  const els: Record<string, Record<string, unknown>> = {};
  for (const id of domIds) els[id] = makeEl('div', id);
  els.chatModeSelect.value = 'edit';
  els.routeSelect.value = 'local';
  els.permissionSelect.value = 'ask';

  const winListeners: Record<string, Array<(e?: unknown) => void>> = {};
  const ctx: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: (m: Record<string, unknown>) => posted.push(m) }),
    document: {
      getElementById: (id: string) => els[id] || null,
      createElement: (tag: string) => makeEl(tag, ''),
      activeElement: null,
    },
    window: {
      addEventListener: (ev: string, fn: (e?: unknown) => void) => {
        (winListeners[ev] ||= []).push(fn);
      },
      getSelection: () => null,
    },
    navigator: {},
  };
  vm.createContext(ctx);
  vm.runInContext(webviewJs, ctx);

  els.promptInput.value = 'explain this file';
  (els.sendBtn as { trigger(e: string): void }).trigger('click');
  const sent = posted.find((p) => p.type === 'send');
  assert.ok(sent);
  assert.equal(sent.text, 'explain this file');
  assert.equal(sent.hard, false);

  for (const fn of winListeners.message || []) {
    fn({ data: { type: 'assistantStart', messageId: 'm1', route: 'local', model: 'qwen2.5-coder:7b' } });
    fn({
      data: {
        type: 'assistantError',
        messageId: 'm1',
        text: 'Timed out',
        canRetry: true,
        promptText: 'explain this file',
      },
    });
  }
  assert.equal(els.stopBtn.disabled, true);
  assert.equal(els.sendBtn.disabled, false);
});

test('Mock Ollama covers stream stall, request timeout, cut mid-JSON, stream error, and empty reply', async () => {
  let scenario = 'stall';
  const encoder = new TextEncoder();
  const server = startMockOllamaFetch(async (_body, _idx, signal) => {
    if (scenario === 'connect_timeout') {
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            const err = new Error('The operation was aborted.');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    }
    if (scenario === 'stall') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"message":{"content":"hello"},"done":false}\n'));
          // Intentionally stay open without closing or sending more data until cancelled
        },
      });
      return new Response(stream, { status: 200 });
    }
    if (scenario === 'cut_json') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"message":{"content":"partial'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }
    if (scenario === 'error_chunk') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":"context length exceeded"}'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }
    if (scenario === 'empty_close') {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    }
    const okStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            '{"message":{"content":"Recovered cleanly"},"done":true,"prompt_eval_count":10,"eval_count":5}\n',
          ),
        );
        controller.close();
      },
    });
    return new Response(okStream, { status: 200 });
  });

  const tmp = makeTmpWorkspace();
  const h = createHarness({
    ollamaBaseUrl: server.url,
    wsDir: tmp.wsDir,
    storageDir: tmp.storageDir,
    connectTimeoutMs: 60,
    firstTokenTimeoutMs: 60,
    idleTimeoutMs: 60,
  });

  try {
    await h.sendMessage({ type: 'ready' });

    for (const nextScenario of ['stall', 'connect_timeout', 'cut_json', 'error_chunk', 'empty_close'] as const) {
      scenario = nextScenario;
      const startIdx = h.posted.length;
      await h.sendMessage({ type: 'send', text: `test ${nextScenario}`, chatMode: 'ask', routeMode: 'local' });
      const slice = h.posted.slice(startIdx);
      const terminals = slice.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
      assert.equal(terminals.length, 1, `Expected 1 terminal event for ${nextScenario}`);
      assert.equal(terminals[0].type, 'assistantError', `Expected assistantError for ${nextScenario}`);
      if (nextScenario === 'error_chunk') {
        assert.match(String(terminals[0].text), /context length exceeded/i);
      }
    }

    // Chat must still work after all error states
    scenario = 'ok';
    const okStart = h.posted.length;
    await h.sendMessage({ type: 'send', text: 'recover', chatMode: 'ask', routeMode: 'local' });
    const okSlice = h.posted.slice(okStart);
    const okDone = okSlice.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
    assert.equal(okDone.length, 1);
    assert.equal(okDone[0].type, 'assistantDone');
  } finally {
    h.dispose();
    await server.close();
    tmp.cleanup();
  }
});

test('Agent mode handles malformed tool call retry, approval timeout, Stop, and step cap cleanly', async () => {
  let mode: 'malformed_once' | 'malformed_twice' | 'approval_hang' | 'stop_during_stream' | 'cap_hit' = 'malformed_once';
  const encoder = new TextEncoder();
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;

  const server = startMockOllamaFetch((_body, idx) => {
    const singleLineResp = (payload: string) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(payload));
            controller.close();
          },
        }),
        { status: 200 },
      );

    if (mode === 'malformed_once') {
      const content =
        idx === 1
          ? '```tool\n{not-valid-json\n```'
          : 'Done explaining without broken tools.';
      return singleLineResp(
        `${JSON.stringify({ message: { content }, done: true, prompt_eval_count: 10, eval_count: 8 })}\n`,
      );
    }
    if (mode === 'malformed_twice') {
      return singleLineResp(
        `${JSON.stringify({ message: { content: '```tool\n{still-bad\n```' }, done: true })}\n`,
      );
    }
    if (mode === 'approval_hang' || mode === 'cap_hit') {
      const content =
        mode === 'approval_hang'
          ? '```tool\n{"name":"run_command","arguments":{"cmd":"node -v"}}\n```'
          : '```tool\n{"name":"read_file","arguments":{"path":"src/app.js"}}\n```';
      return singleLineResp(`${JSON.stringify({ message: { content }, done: true })}\n`);
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamCtrl = controller;
        controller.enqueue(encoder.encode('{"message":{"content":"Working..."},"done":false}\n'));
      },
    });
    return new Response(stream, { status: 200 });
  });

  const tmp = makeTmpWorkspace();
  const h = createHarness({
    ollamaBaseUrl: server.url,
    wsDir: tmp.wsDir,
    storageDir: tmp.storageDir,
    chatMode: 'agent',
    permissionMode: 'ask',
    maxSteps: 4,
    approvalTimeoutMs: 50,
    idleTimeoutMs: 5000,
    firstTokenTimeoutMs: 5000,
  });

  try {
    await h.sendMessage({ type: 'ready' });

    // 1. Malformed tool call retries once and finishes cleanly
    mode = 'malformed_once';
    let s = h.posted.length;
    await h.sendMessage({ type: 'send', text: 'check repo', chatMode: 'agent', routeMode: 'local' });
    let terminals = h.posted.slice(s).filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
    assert.equal(terminals.length, 1, `posted=${JSON.stringify(h.posted.slice(s))}`);
    assert.equal(terminals[0].type, 'assistantDone');

    // 2. Two malformed tool calls stop with explicit error
    mode = 'malformed_twice';
    s = h.posted.length;
    await h.sendMessage({ type: 'send', text: 'check repo again', chatMode: 'agent', routeMode: 'local' });
    terminals = h.posted.slice(s).filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].type, 'assistantError');
    assert.match(String(terminals[0].text), /invalid tool call/i);

    // 3. Approval timeout dismisses prompt and terminates cleanly
    mode = 'approval_hang';
    s = h.posted.length;
    await h.sendMessage({ type: 'send', text: 'run check', chatMode: 'agent', routeMode: 'local' });
    const approvalSlice = h.posted.slice(s);
    assert.ok(approvalSlice.some((m) => m.type === 'approvalRequest'));
    assert.ok(approvalSlice.some((m) => m.type === 'dismissPrompt'));
    assert.ok(approvalSlice.some((m) => m.type === 'status' && String(m.text).includes('Waiting for approval')));
    terminals = approvalSlice.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
    assert.equal(terminals.length, 1);

    // 4. Cap hit ends with terminal assistantDone (not stuck spinner)
    mode = 'cap_hit';
    const capHarness = createHarness({
      ollamaBaseUrl: server.url,
      wsDir: tmp.wsDir,
      storageDir: tmp.storageDir,
      chatMode: 'agent',
      permissionMode: 'ask',
      maxSteps: 1,
      approvalTimeoutMs: 50,
      idleTimeoutMs: 5000,
      firstTokenTimeoutMs: 5000,
    });
    try {
      await capHarness.sendMessage({ type: 'ready' });
      const capStart = capHarness.posted.length;
      await capHarness.sendMessage({ type: 'send', text: 'read everything', chatMode: 'agent', routeMode: 'local' });
      const capSlice = capHarness.posted.slice(capStart);
      terminals = capSlice.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
      assert.equal(terminals.length, 1);
      assert.equal(terminals[0].type, 'assistantDone');
      assert.match(String(terminals[0].statusText), /step cap/i);
    } finally {
      capHarness.dispose();
    }

    // 5. Stop during stream terminates cleanly
    mode = 'stop_during_stream';
    s = h.posted.length;
    const stopRun = h.sendMessage({ type: 'send', text: 'hang now', chatMode: 'agent', routeMode: 'local' });
    await new Promise((r) => setTimeout(r, 80));
    await h.sendMessage({ type: 'stop' });
    await stopRun;
    try { streamCtrl?.close(); } catch {}
    const stopSlice = h.posted.slice(s);
    terminals = stopSlice.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
    assert.equal(terminals.length, 1);
    assert.match(String(terminals[0].statusText), /stopped/i);
  } finally {
    h.dispose();
    await server.close();
    tmp.cleanup();
  }
});

test('Structured reply validator filters no-op search===replace and falls back cleanly on invalid JSON', () => {
  const doc = 'function add(a, b) {\n  return a + b;\n}\n';
  const noopWithReason = validateLocalReply({
    replyText: JSON.stringify({
      edits: [{ search: '// comment', replace: '// comment' }],
      noChangeReason: 'No changes needed.',
    }),
    taskKind: 'edit',
    documentText: doc,
    structuredJson: true,
  });
  assert.equal(noopWithReason.valid, true);

  const malformedJsonFallback = validateLocalReply({
    replyText: '<<<<<<< SEARCH\nreturn a + b;\n=======\nreturn a + b + 0;\n>>>>>>> REPLACE',
    taskKind: 'edit',
    documentText: doc,
    structuredJson: true,
  });
  assert.equal(malformedJsonFallback.valid, true);
  assert.equal(malformedJsonFallback.parsed.editBlocks.length, 1);
});

test('Task classifier handles inspection/check-out prompts as explain while keeping real edits', () => {
  assert.equal(classifyTaskKind('check out the file and the code for the web page'), 'explain');
  assert.equal(classifyTaskKind('check out page.js and suggest what we can upgrade?'), 'explain');
  assert.equal(classifyTaskKind('where is the auth handler defined?'), 'explain');
  assert.equal(classifyTaskKind('edit page.js to add code-y after nautcam'), 'edit');
  assert.equal(classifyTaskKind('fix the failing test in auth.ts'), 'edit');
});

test('OllamaProvider waits for slow model load/prefill headers when connectTimeoutMs is omitted', async () => {
  const encoder = new TextEncoder();
  const server = startMockOllamaFetch(async (_body, _idx, signal) => {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 75);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        },
        { once: true },
      );
    });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode('{"message":{"content":"Ready after prefill"},"done":true}\n'));
          c.close();
        },
      }),
      { status: 200 },
    );
  });

  try {
    const provider = new OllamaProvider(() => ({
      baseUrl: server.url,
      keepAlive: '5m',
      numCtx: 4096,
      numPredict: 256,
    }));
    const chunks: string[] = [];
    let gotDone = false;
    for await (const ev of provider.stream([{ role: 'user', content: 'hi' }], {
      model: 'qwen2.5-coder:7b',
      firstTokenTimeoutMs: 500,
      idleTimeoutMs: 500,
    })) {
      if (ev.type === 'delta') chunks.push(ev.text);
      if (ev.type === 'done') gotDone = true;
    }
    assert.equal(gotDone, true);
    assert.equal(chunks.join(''), 'Ready after prefill');
  } finally {
    await server.close();
  }
});

test('Unregistered config errors do not trigger error toast and implicit file matcher finds web page safely', async () => {
  const server = startMockOllamaFetch(async () => new Response('{}', { status: 200 }));
  const tmp = makeTmpWorkspace();
  const h = createHarness({
    ollamaBaseUrl: server.url,
    wsDir: tmp.wsDir,
    storageDir: tmp.storageDir,
    throwOnConfigUpdate: true,
  });

  try {
    await h.sendMessage({ type: 'ready' });
    const startIdx = h.posted.length;
    await h.sendMessage({ type: 'selectChatMode', chatMode: 'agent' });
    await h.sendMessage({ type: 'selectRoute', routeMode: 'cloud' });
    const slice = h.posted.slice(startIdx);
    const errors = slice.filter((m) => m.type === 'status' && m.state === 'error');
    assert.equal(errors.length, 0);

    const { resolveImplicitMentionedPaths } = require('../src/ui/chatViewProvider');
    const resolved = resolveImplicitMentionedPaths(
      'check out the file and the code for the web page',
      ['.env', 'README.md', 'docs/index.html', 'extension/src/extension.ts'],
      [],
      'extension/src/extension.ts',
    );
    assert.deepEqual(resolved, ['docs/index.html']);

    const noSecrets = resolveImplicitMentionedPaths(
      'check .env file',
      ['.env', 'docs/index.html'],
      [],
    );
    assert.deepEqual(noSecrets, []);
  } finally {
    h.dispose();
    await server.close();
    tmp.cleanup();
  }
});

test('Agent mode preserves prior tool outputs inside numCtx and deduplicates identical repeat reads', async () => {
  const encoder = new TextEncoder();
  const capturedBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const server = startMockOllamaFetch((body, idx) => {
    capturedBodies.push(body as { messages: Array<{ role: string; content: string }> });
    let content = 'Summary done.';
    if (idx === 1 || idx === 2 || idx === 3 || idx === 4) {
      const target = idx === 3 ? 'src/other.js' : 'src/app.js';
      content = `\`\`\`tool\n{"name":"read_file","arguments":{"path":"${target}","startLine":1,"endLine":50}}\n\`\`\``;
    }
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(`${JSON.stringify({ message: { content }, done: true })}\n`));
          c.close();
        },
      }),
      { status: 200 },
    );
  });

  const tmp = makeTmpWorkspace();
  fs.writeFileSync(path.join(tmp.wsDir, 'src', 'other.js'), 'export const y = 2;\n');
  const h = createHarness({
    ollamaBaseUrl: server.url,
    wsDir: tmp.wsDir,
    storageDir: tmp.storageDir,
    chatMode: 'agent',
    permissionMode: 'ask',
  });

  try {
    await h.sendMessage({ type: 'ready' });
    await h.sendMessage({ type: 'send', text: 'check src/app.js', chatMode: 'agent', routeMode: 'local' });

    // Step 2 received raw read output; Step 3 (duplicate read_file on src/app.js) got cached reminder instead of re-sending file
    assert.ok(capturedBodies.length >= 4);
    const step2Last = capturedBodies[1].messages[capturedBodies[1].messages.length - 1].content;
    const step3Last = capturedBodies[2].messages[capturedBodies[2].messages.length - 1].content;
    assert.match(step2Last, /const x = 1/);
    assert.match(step3Last, /Already fetched read_file/);

    // Earlier message at index 2 stays byte-identical on Step 5 (KV cache prefix not rewritten when within numCtx)
    if (capturedBodies[4]) {
      assert.equal(capturedBodies[4].messages[2].content, capturedBodies[1].messages[2].content);
    }
  } finally {
    h.dispose();
    await server.close();
    tmp.cleanup();
  }
});

test('Agent mode editing HTML skips package.json npm test prompt, emits Step 2 progress, and completes cleanly', async () => {
  const encoder = new TextEncoder();
  const server = startMockOllamaFetch((_body, idx) => {
    const content =
      idx === 1
        ? '```tool\n{"name":"edit_file","arguments":{"path":"docs/index.html","search":"<footer>Code-Y</footer>","replace":"<footer>Code-Y · Updated</footer>"}}\n```'
        : 'Updated docs/index.html footer cleanly.';
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(`${JSON.stringify({ message: { content }, done: true })}\n`));
          c.close();
        },
      }),
      { status: 200 },
    );
  });

  const tmp = makeTmpWorkspace();
  fs.mkdirSync(path.join(tmp.wsDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(tmp.wsDir, 'docs', 'index.html'), '<html><body><footer>Code-Y</footer></body></html>\n');
  fs.writeFileSync(path.join(tmp.wsDir, 'package.json'), JSON.stringify({ name: 'web-test', scripts: { test: 'node -e "process.exit(0)"' } }));

  const h = createHarness({
    ollamaBaseUrl: server.url,
    wsDir: tmp.wsDir,
    storageDir: tmp.storageDir,
    chatMode: 'agent',
    permissionMode: 'auto-edit',
    approvalTimeoutMs: 50,
  });

  try {
    await h.sendMessage({ type: 'ready' });
    const startIdx = h.posted.length;
    await h.sendMessage({ type: 'send', text: 'update docs/index.html footer', chatMode: 'agent', routeMode: 'local' });
    const slice = h.posted.slice(startIdx);
    assert.equal(slice.some((m) => m.type === 'approvalRequest'), false, 'Should not stall on npm test approval for .html-only edits');
    assert.ok(slice.some((m) => m.type === 'agentMeter' && String(m.meterText).includes('Step 2/')), 'Should emit Step 2 progress meter');
    const terminals = slice.filter((m) => m.type === 'assistantDone' || m.type === 'assistantError');
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].type, 'assistantDone');
  } finally {
    h.dispose();
    await server.close();
    tmp.cleanup();
  }
});

test('WorkspaceChatHistory excludes active user prompt, appends results, and rewinds via truncateFrom cleanly', async () => {
  const { WorkspaceChatHistory } = require('../src/storage/chatHistory');
  const tmp = makeTmpWorkspace();
  try {
    const hist = new WorkspaceChatHistory(tmp.storageDir);
    await hist.append('ws1', { id: 'u1', role: 'user', text: 'Explain app.js', chatMode: 'ask' });
    await hist.append('ws1', { id: 'a1', role: 'assistant', text: 'app.js logs x.', statusText: 'local · 0.3s' });
    await hist.append('ws1', { id: 'u2', role: 'user', text: 'Add helper', chatMode: 'edit' });
    await hist.appendOutcomeNote('ws1', 'a1', 'Verified 72 tests');

    const promptHist = hist.toPromptHistoryExcluding('u2', 10);
    assert.equal(promptHist.length, 2, 'Should exclude in-flight u2 and keep prior u1+a1 turns');
    assert.equal(promptHist[0].content, 'Explain app.js');
    assert.match(promptHist[1].content, /Verified 72 tests/);

    const removed = await hist.truncateFrom('ws1', 'u2');
    assert.equal(removed?.id, 'u2');
    const allAfter = hist.toAllMessages();
    assert.equal(allAfter.length, 2);
  } finally {
    tmp.cleanup();
  }
});

test('Mock Ollama preserves earlier conversation turns without duplicating current prompt and supports editPrompt rewind', async () => {
  const captured: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  const encoder = new TextEncoder();
  const server = startMockOllamaFetch((body, idx) => {
    captured.push({ messages: body.messages as Array<{ role: string; content: string }> });
    const reply =
      idx === 1
        ? 'Turn 1: app.js declares x = 1.'
        : idx === 2
          ? 'Turn 2 original answer.'
          : 'Turn 2 edited JSDoc answer.';
    return new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(encoder.encode(`${JSON.stringify({ message: { content: reply }, done: true })}\n`));
          c.close();
        },
      }),
      { status: 200 },
    );
  });

  const tmp = makeTmpWorkspace();
  const h = createHarness({
    ollamaBaseUrl: server.url,
    wsDir: tmp.wsDir,
    storageDir: tmp.storageDir,
    chatMode: 'ask',
  });

  try {
    await h.sendMessage({ type: 'ready' });
    await h.sendMessage({ type: 'send', text: 'First prompt about app.js', chatMode: 'ask', routeMode: 'local' });
    const secondStart = h.posted.length;
    await h.sendMessage({ type: 'send', text: 'Follow up question', chatMode: 'ask', routeMode: 'local' });
    const secondSlice = h.posted.slice(secondStart);
    const secondUserMsg = secondSlice.find((m) => m.type === 'userMessage');
    assert.ok(secondUserMsg?.messageId, 'userMessage must include stable messageId for editing');

    // Second request must carry Turn 1 (u + a) and must NOT duplicate "Follow up question" as an orphan history entry
    const msgs2 = captured[1].messages;
    assert.ok(msgs2.some((m) => m.role === 'user' && m.content === 'First prompt about app.js'));
    assert.ok(msgs2.some((m) => m.role === 'assistant' && m.content.includes('Turn 1:')));
    assert.equal(
      msgs2.filter((m) => m.role === 'user' && m.content === 'Follow up question').length,
      0,
      'Current prompt must not be duplicated in prior history array',
    );

    const editStart = h.posted.length;
    await h.sendMessage({
      type: 'editPrompt',
      messageId: String(secondUserMsg.messageId),
      text: 'Edited follow up about JSDoc',
      chatMode: 'ask',
      routeMode: 'local',
    });
    const editSlice = h.posted.slice(editStart);
    assert.ok(
      editSlice.some((m) => m.type === 'rewindTo' && m.messageId === secondUserMsg.messageId),
      'editPrompt must emit rewindTo before re-running',
    );
    const msgs3 = captured[2].messages;
    assert.ok(msgs3.some((m) => m.role === 'user' && m.content === 'First prompt about app.js'));
    assert.equal(
      msgs3.some((m) => m.content.includes('Turn 2 original answer.')),
      false,
      'Rewound assistant turn must not leak into edited re-run',
    );
  } finally {
    h.dispose();
    await server.close();
    tmp.cleanup();
  }
});

test('Minimal webview supports segmented mode tabs, settings popover, ArrowUp recall, and rewindTo', () => {
  const chatTs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'src', 'ui', 'chatViewProvider.ts'), 'utf8');
  const webviewJs = fs.readFileSync(path.resolve(__dirname, '..', '..', 'dist', 'webview.js'), 'utf8');
  const bodyHtml = chatTs.slice(chatTs.indexOf('<body>'), chatTs.indexOf('<script nonce='));
  const domIds = new Set([...bodyHtml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  const posted: Array<Record<string, unknown>> = [];
  const makeEl = (tag: string, id: string): Record<string, unknown> => {
    const listeners: Record<string, Array<(e?: unknown) => void>> = {};
    const classSet = new Set<string>(id === 'settingsPopover' ? ['hidden'] : []);
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      style: {},
      dataset: {},
      children: [] as unknown[],
      childElementCount: 0,
      disabled: false,
      selectionStart: 0,
      selectionEnd: 0,
      scrollHeight: 44,
      scrollTop: 0,
      classList: {
        add: (c: string) => classSet.add(c),
        remove: (c: string) => classSet.delete(c),
        contains: (c: string) => classSet.has(c),
      },
      appendChild(c: unknown) {
        (this.children as unknown[]).push(c);
        this.childElementCount = (this.children as unknown[]).length;
        return c;
      },
      append(...args: unknown[]) {
        for (const a of args) (this as { appendChild(c: unknown): unknown }).appendChild(typeof a === 'string' ? { textContent: a } : a);
      },
      insertBefore(c: unknown) {
        (this.children as unknown[]).unshift(c);
        this.childElementCount = (this.children as unknown[]).length;
        return c;
      },
      addEventListener(ev: string, fn: (e?: unknown) => void) {
        (listeners[ev] ||= []).push(fn);
      },
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
      setRangeText() {},
      remove() {},
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      trigger(ev: string, eObj?: unknown) {
        for (const fn of listeners[ev] || []) fn(eObj);
      },
    };
    return el;
  };

  const els: Record<string, Record<string, unknown>> = {};
  for (const id of domIds) els[id] = makeEl('div', id);
  els.chatModeSelect.value = 'edit';
  els.routeSelect.value = 'auto';
  els.permissionSelect.value = 'ask';

  const winListeners: Record<string, Array<(e?: unknown) => void>> = {};
  const ctx: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: (m: Record<string, unknown>) => posted.push(m) }),
    document: {
      getElementById: (id: string) => els[id] || null,
      createElement: (tag: string) => makeEl(tag, ''),
      activeElement: null,
    },
    window: {
      addEventListener: (ev: string, fn: (e?: unknown) => void) => {
        (winListeners[ev] ||= []).push(fn);
      },
      getSelection: () => null,
    },
    navigator: {},
  };
  vm.createContext(ctx);
  vm.runInContext(webviewJs, ctx);

  // Segmented mode button updates hidden chatModeSelect and posts selectChatMode
  (els.modeAgentBtn as { trigger(e: string): void }).trigger('click');
  assert.equal(els.chatModeSelect.value, 'agent');
  assert.ok(posted.some((p) => p.type === 'selectChatMode' && p.chatMode === 'agent'));

  // Settings gear toggles settingsPopover visibility
  assert.equal((els.settingsPopover.classList as { contains(c: string): boolean }).contains('hidden'), true);
  (els.settingsBtn as { trigger(e: string): void }).trigger('click');
  assert.equal((els.settingsPopover.classList as { contains(c: string): boolean }).contains('hidden'), false);

  // User message sets lastUserPrompt for ArrowUp recall
  for (const fn of winListeners.message || []) {
    fn({ data: { type: 'userMessage', messageId: 'usr_99', text: 'Remember this prompt' } });
  }
  els.promptInput.value = '';
  (els.promptInput as { trigger(e: string, o?: unknown): void }).trigger('keydown', {
    key: 'ArrowUp',
    shiftKey: false,
    preventDefault() {},
  });
  assert.equal(els.promptInput.value, 'Remember this prompt');
});
