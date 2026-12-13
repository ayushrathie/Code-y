import { renderMarkdownInto } from './markdown';

interface ModelItem {
  id: string;
  name: string;
  providerId: string;
}

interface CodeBlockItem {
  lang: string;
  code: string;
}

interface ProposedFileItem {
  path: string;
  content: string;
}

interface FileEditSummary {
  filePath: string;
  blockCount: number;
}

interface ContextStatePayload {
  activeFilePath?: string;
  selectionLines?: number;
  openTabCount: number;
}

interface StoredMessageItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  chatMode?: ChatMode;
  route?: 'local' | 'cloud';
  model?: string;
  escalatedFrom?: string;
  statusText?: string;
  outcomeNote?: string;
}

interface ActivityPayload {
  id: string;
  tool: string;
  label: string;
  target: string;
  status: 'running' | 'done' | 'error';
  detail?: string;
}

type PermissionMode = 'read-only' | 'ask' | 'auto-edit';
type PrivacyLevel = 'local-only' | 'ask-before-cloud' | 'allow-cloud';
type ChatMode = 'ask' | 'edit' | 'agent';

interface AgentPlanStepItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';
}

type ExtensionMessage =
  | {
      type: 'models';
      models: ModelItem[];
      selectedModel: string;
      ollamaOnline: boolean;
      error?: string;
    }
  | {
      type: 'init';
      byline?: string;
      chatMode?: ChatMode;
      routeMode: 'auto' | 'local' | 'cloud';
      permissionMode: PermissionMode;
      privacyLevel: PrivacyLevel;
      cloudPreset?: string;
      hasCloudKey?: boolean;
      history: StoredMessageItem[];
      workspaceFiles: string[];
      contextState: ContextStatePayload;
    }
  | { type: 'contextState'; contextState: ContextStatePayload; workspaceFiles?: string[] }
  | { type: 'cloudKeyStatus'; hasCloudKey: boolean }
  | {
      type: 'status';
      state: 'idle' | 'loading' | 'running' | 'done' | 'error';
      text: string;
    }
  | { type: 'userMessage'; messageId?: string; text: string }
  | { type: 'rewindTo'; messageId: string }
  | {
      type: 'assistantStart';
      messageId: string;
      route: 'local' | 'cloud';
      model: string;
      chatMode?: ChatMode;
      escalatedFrom?: string;
    }
  | { type: 'agentMeter'; messageId: string; meterText: string }
  | { type: 'agentPlan'; messageId: string; steps: AgentPlanStepItem[] }
  | {
      type: 'agentQuestion';
      requestId: string;
      messageId: string;
      question: string;
      options?: string[];
    }
  | {
      type: 'agentUndoDone';
      messageId: string;
      restoredCount: number;
      deletedCount: number;
      warnings?: string[];
    }
  | { type: 'thinkingDelta'; messageId: string; text: string }
  | { type: 'assistantDelta'; messageId: string; text: string }
  | { type: 'assistantReplace'; messageId: string; text: string }
  | { type: 'activity'; messageId: string; activity: ActivityPayload }
  | { type: 'stepLog'; messageId: string; text: string }
  | {
      type: 'assistantDone';
      messageId: string;
      statusText: string;
      fileEdits?: FileEditSummary[];
      codeBlocks?: CodeBlockItem[];
      proposedFiles?: ProposedFileItem[];
      proposedCommitMessage?: string;
      saveNoteCandidate?: string;
      hasCheckpoint?: boolean;
      undoDisclaimer?: string;
      externalWarnings?: string[];
    }
  | {
      type: 'assistantError';
      messageId: string;
      text: string;
      canRetry?: boolean;
      promptText?: string;
      hasCheckpoint?: boolean;
      undoDisclaimer?: string;
      externalWarnings?: string[];
    }
  | { type: 'dismissPrompt'; requestId: string }
  | {
      type: 'approvalRequest';
      requestId: string;
      messageId: string;
      toolName: string;
      summary: string;
      detail?: string;
      allowAlwaysWorkspace?: boolean;
    }
  | { type: 'editOutcome'; messageId: string; filePath: string; outcome: 'applied' | 'rejected' }
  | { type: 'routeMode'; routeMode: 'auto' | 'local' | 'cloud' }
  | { type: 'permissionMode'; permissionMode: PermissionMode }
  | { type: 'privacyLevel'; privacyLevel: PrivacyLevel }
  | { type: 'terminalAttached'; preview: string }
  | { type: 'clipboardPasteText'; text: string }
  | { type: 'contextBudgetHint'; show: boolean; reason?: string; usagePct?: number }
  | { type: 'historyCleared' };

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
};

const vscode = acquireVsCodeApi();

const modelSelect = document.getElementById('modelSelect') as HTMLSelectElement;
const chatModeSelect = document.getElementById('chatModeSelect') as HTMLSelectElement;
const routeSelect = document.getElementById('routeSelect') as HTMLSelectElement;
const permissionSelect = document.getElementById('permissionSelect') as HTMLSelectElement;
const cloudPresetSelect = document.getElementById('cloudPresetSelect') as HTMLSelectElement;
const ollamaCtrlBtn = document.getElementById('ollamaCtrlBtn') as HTMLButtonElement;
const ollamaStatusPill = document.getElementById('ollamaStatusPill') as HTMLButtonElement;
const settingsBtn = document.getElementById('settingsBtn') as HTMLButtonElement;
const settingsPopover = document.getElementById('settingsPopover') as HTMLDivElement;
const targetSummaryBtn = document.getElementById('targetSummaryBtn') as HTMLButtonElement;
const modeAskBtn = document.getElementById('modeAskBtn') as HTMLButtonElement;
const modeEditBtn = document.getElementById('modeEditBtn') as HTMLButtonElement;
const modeAgentBtn = document.getElementById('modeAgentBtn') as HTMLButtonElement;
const pullModelBtn = document.getElementById('pullModelBtn') as HTMLButtonElement;
const apiKeyBtn = document.getElementById('apiKeyBtn') as HTMLButtonElement;
const privacyBadge = document.getElementById('privacyBadge') as HTMLButtonElement;
const dockRightBtn = document.getElementById('dockRightBtn') as HTMLButtonElement;
const clearBtn = document.getElementById('clearBtn') as HTMLButtonElement;
const refreshBtn = document.getElementById('refreshBtn') as HTMLButtonElement;
const statusLine = document.getElementById('statusLine') as HTMLSpanElement;
const messagesEl = document.getElementById('messages') as HTMLDivElement;
const contextChipsEl = document.getElementById('contextChips') as HTMLDivElement;
const attachTerminalBtn = document.getElementById('attachTerminalBtn') as HTMLButtonElement;
const mentionPopup = document.getElementById('mentionPopup') as HTMLDivElement;
const promptInput = document.getElementById('promptInput') as HTMLTextAreaElement;
const sendBtn = document.getElementById('sendBtn') as HTMLButtonElement;
const stopBtn = document.getElementById('stopBtn') as HTMLButtonElement;
const contextHintBanner = document.getElementById('contextHintBanner') as HTMLDivElement | null;
const contextHintText = document.getElementById('contextHintText') as HTMLSpanElement | null;
const newChatSummaryBtn = document.getElementById('newChatSummaryBtn') as HTMLButtonElement | null;
const dismissContextHintBtn = document.getElementById('dismissContextHintBtn') as HTMLButtonElement | null;

const messageBodies = new Map<string, HTMLDivElement>();
const messageRawText = new Map<string, string>();
const messageContainers = new Map<string, HTMLDivElement>();
const messageThoughtBoxes = new Map<
  string,
  { box: HTMLDetailsElement; summaryLabel: HTMLSpanElement; content: HTMLDivElement; startedAt: number }
>();
const messageActivities = new Map<string, { list: HTMLDivElement; items: Map<string, HTMLDivElement> }>();
const messageAgentCards = new Map<
  string,
  {
    root: HTMLDivElement;
    meter: HTMLDivElement;
    planBox: HTMLUListElement;
    logBox: HTMLDivElement;
  }
>();

let isStreaming = false;
let isOllamaOnline = false;
let lastUserPrompt = '';
const renderedCards: Array<{ id: string; card: HTMLDivElement }> = [];
let workspaceFiles: string[] = [];
let currentContextState: ContextStatePayload = { openTabCount: 0 };
let includeActiveFile = true;
let includeSelection = true;
let includeOpenTabs = true;
let attachedTerminalPreview: string | undefined;
const mentionedFiles = new Set<string>();
let mentionMatches: string[] = [];
let mentionSelectedIdx = 0;

function setStreaming(active: boolean): void {
  isStreaming = active;
  sendBtn.disabled = active;
  if (active) {
    sendBtn.classList.add('hidden');
    stopBtn.classList.remove('hidden');
    stopBtn.disabled = false;
  } else {
    stopBtn.classList.add('hidden');
    stopBtn.disabled = true;
    sendBtn.classList.remove('hidden');
  }
}

function setStatus(state: 'idle' | 'loading' | 'running' | 'done' | 'error', text: string): void {
  statusLine.className = `status-line ${state}`;
  statusLine.textContent = text;
}

let appByline = 'By Rathee Clan';

function syncModeTabs(mode: string): void {
  const map: Array<[HTMLButtonElement, string]> = [
    [modeAskBtn, 'ask'],
    [modeEditBtn, 'edit'],
    [modeAgentBtn, 'agent'],
  ];
  for (const [btn, m] of map) {
    if (!btn) continue;
    if (m === mode) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  }
}

function updateTargetSummary(): void {
  const route = routeSelect.value || 'auto';
  const modelName = modelSelect.value || (isOllamaOnline ? 'Ollama' : 'Offline');
  const cloudPreset = cloudPresetSelect.value || 'openrouter';
  if (targetSummaryBtn) {
    if (route === 'cloud') {
      targetSummaryBtn.textContent = `Cloud · ${cloudPreset} ▾`;
    } else if (route === 'local') {
      targetSummaryBtn.textContent = `${isOllamaOnline ? 'Local' : 'Ollama Off'} · ${modelName} ▾`;
    } else {
      targetSummaryBtn.textContent = `${isOllamaOnline ? `Auto · ${modelName}` : `Auto · ${cloudPreset}`} ▾`;
    }
  }
  if (ollamaStatusPill) {
    if (route === 'cloud') {
      ollamaStatusPill.className = 'pill-btn status-pill active-blue';
      ollamaStatusPill.textContent = `Cloud · ${cloudPreset}`;
      ollamaStatusPill.title = 'Using Cloud provider (open settings to switch)';
    } else if (isOllamaOnline) {
      ollamaStatusPill.className = 'pill-btn status-pill active-green';
      ollamaStatusPill.textContent = `● ${modelName}`;
      ollamaStatusPill.title = 'Ollama running · click for quick settings';
    } else {
      ollamaStatusPill.className = 'pill-btn status-pill';
      ollamaStatusPill.textContent = 'Start Ollama';
      ollamaStatusPill.title = 'Click to start local Ollama server';
    }
  }
}

function setSettingsOpen(open: boolean): void {
  if (!settingsPopover) return;
  if (open) {
    settingsPopover.classList.remove('hidden');
  } else {
    settingsPopover.classList.add('hidden');
  }
}

function showEmptyStateIfNeeded(): void {
  if (messagesEl.children.length === 0) {
    const el = document.createElement('div');
    el.id = 'emptyState';
    el.className = 'empty-state';

    const titleRow = document.createElement('div');
    titleRow.className = 'empty-header';
    const brand = document.createElement('strong');
    brand.className = 'empty-brand';
    brand.textContent = 'Code-Y';
    const byline = document.createElement('span');
    byline.className = 'empty-byline';
    byline.textContent = appByline;
    titleRow.append(brand, ' ', byline);

    const hintLine = document.createElement('div');
    hintLine.className = 'empty-copy';
    hintLine.textContent = 'Local-first edits, explanations, and guarded agent runs.';

    const starters = document.createElement('div');
    starters.className = 'empty-starters';
    for (const label of ['Explain active file', 'Find bugs & fix', 'Summarize project']) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'starter-chip';
      chip.textContent = label;
      chip.onclick = () => {
        promptInput.value = label;
        autoResizeTextarea();
        promptInput.focus();
      };
      starters.appendChild(chip);
    }

    const shortcutLine = document.createElement('div');
    shortcutLine.className = 'empty-shortcuts';
    shortcutLine.textContent = '@ mention files · ⌘K inline edit · ↑ edit last prompt';

    el.append(titleRow, hintLine, starters, shortcutLine);
    messagesEl.appendChild(el);
  }
}

function clearEmptyState(): void {
  document.getElementById('emptyState')?.remove();
}

function scrollToBottom(): void {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function updateApiKeyButton(hasKey: boolean): void {
  apiKeyBtn.className = hasKey ? 'pill-btn active-green' : 'pill-btn';
  apiKeyBtn.textContent = hasKey ? 'Key Set' : 'Add Key';
}

function updateOllamaControl(online: boolean, modelCount: number): void {
  isOllamaOnline = online;
  if (!online) {
    ollamaCtrlBtn.className = 'pill-btn active-green';
    ollamaCtrlBtn.textContent = 'Start Ollama';
    ollamaCtrlBtn.title = 'Start local Ollama server';
    pullModelBtn.classList.add('hidden');
  } else {
    ollamaCtrlBtn.className = 'pill-btn warn-stop';
    ollamaCtrlBtn.textContent = 'Stop Ollama';
    ollamaCtrlBtn.title = 'Stop running Ollama server';
    if (modelCount === 0) {
      pullModelBtn.classList.remove('hidden');
    } else {
      pullModelBtn.classList.add('hidden');
    }
  }
  updateTargetSummary();
}

function updatePrivacyBadge(level: PrivacyLevel): void {
  if (level === 'local-only') {
    privacyBadge.className = 'pill-btn active-green';
    privacyBadge.textContent = 'Local';
  } else if (level === 'ask-before-cloud') {
    privacyBadge.className = 'pill-btn';
    privacyBadge.textContent = 'Ask';
  } else {
    privacyBadge.className = 'pill-btn active-blue';
    privacyBadge.textContent = 'Cloud';
  }
}

function updateSelectorVisibility(): void {
  const mode = routeSelect.value;
  if (mode === 'local') {
    modelSelect.classList.remove('hidden');
    cloudPresetSelect.classList.add('hidden');
  } else if (mode === 'cloud') {
    modelSelect.classList.add('hidden');
    cloudPresetSelect.classList.remove('hidden');
  } else {
    modelSelect.classList.remove('hidden');
    cloudPresetSelect.classList.remove('hidden');
  }
  updateTargetSummary();
}

function renderContextChips(): void {
  contextChipsEl.innerHTML = '';

  if (currentContextState.activeFilePath) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip${includeActiveFile ? '' : ' inactive'}`;
    chip.title = 'Toggle active file context';
    chip.textContent = `file: ${currentContextState.activeFilePath.split('/').pop()}`;
    chip.onclick = () => {
      includeActiveFile = !includeActiveFile;
      renderContextChips();
    };
    contextChipsEl.appendChild(chip);
  }

  if (currentContextState.selectionLines && currentContextState.selectionLines > 0) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip${includeSelection ? '' : ' inactive'}`;
    chip.title = 'Toggle selected lines';
    chip.textContent = `sel: ${currentContextState.selectionLines} ln`;
    chip.onclick = () => {
      includeSelection = !includeSelection;
      renderContextChips();
    };
    contextChipsEl.appendChild(chip);
  }

  if (currentContextState.openTabCount > 0) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip${includeOpenTabs ? '' : ' inactive'}`;
    chip.title = 'Toggle open tabs';
    chip.textContent = `tabs: ${currentContextState.openTabCount}`;
    chip.onclick = () => {
      includeOpenTabs = !includeOpenTabs;
      renderContextChips();
    };
    contextChipsEl.appendChild(chip);
  }

  for (const mf of mentionedFiles) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.title = mf;
    chip.textContent = `@${mf.split('/').pop()} ×`;
    chip.onclick = () => {
      mentionedFiles.delete(mf);
      renderContextChips();
    };
    contextChipsEl.appendChild(chip);
  }

  if (attachedTerminalPreview) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.title = attachedTerminalPreview;
    chip.textContent = '>_ terminal ×';
    chip.onclick = () => {
      attachedTerminalPreview = undefined;
      vscode.postMessage({ type: 'clearAttachedTerminal' });
      renderContextChips();
    };
    contextChipsEl.appendChild(chip);
  }
}

function appendUndoWrap(
  card: HTMLDivElement,
  messageId: string,
  msg: { hasCheckpoint?: boolean; undoDisclaimer?: string; externalWarnings?: string[] },
): void {
  if (!msg.hasCheckpoint) {
    return;
  }
  const undoWrap = document.createElement('div');
  undoWrap.className = 'agent-undo-wrap';
  undoWrap.dataset.undoMessageId = messageId;

  const undoBtn = document.createElement('button');
  undoBtn.className = 'danger';
  undoBtn.textContent = 'Undo everything this run did';
  undoBtn.onclick = () => {
    undoBtn.disabled = true;
    undoBtn.textContent = 'Restoring...';
    vscode.postMessage({ type: 'undoAgentRun', messageId });
  };
  undoWrap.appendChild(undoBtn);

  const note = document.createElement('div');
  note.className = 'agent-undo-note';
  note.textContent =
    msg.undoDisclaimer ??
    'Undo restores workspace files only and cannot reverse side effects of commands (installs, network calls, or files outside the workspace).';
  undoWrap.appendChild(note);

  if (msg.externalWarnings && msg.externalWarnings.length > 0) {
    const warn = document.createElement('div');
    warn.className = 'agent-undo-warn';
    warn.textContent = `Warning: ${msg.externalWarnings.join('; ')}`;
    undoWrap.appendChild(warn);
  }
  card.appendChild(undoWrap);
}

function appendUserMessage(text: string, messageId?: string): void {
  clearEmptyState();
  lastUserPrompt = text;
  const resolvedId = messageId || `usr_${Date.now()}_${renderedCards.length}`;
  const card = document.createElement('div');
  card.className = 'message user';
  card.dataset.messageId = resolvedId;

  const body = document.createElement('div');
  body.className = 'message-body';
  body.textContent = text;
  card.appendChild(body);

  const editBtn = document.createElement('button');
  editBtn.type = 'button';
  editBtn.className = 'msg-edit-btn';
  editBtn.textContent = 'Edit';
  editBtn.title = 'Edit prompt and re-run from here';
  editBtn.onclick = () => {
    if (card.querySelector('.prompt-inline-edit')) {
      return;
    }
    const editorWrap = document.createElement('div');
    editorWrap.className = 'prompt-inline-edit';
    const editor = document.createElement('textarea');
    editor.className = 'prompt-inline-textarea';
    editor.rows = 2;
    editor.value = text;

    const actions = document.createElement('div');
    actions.className = 'prompt-inline-actions';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.textContent = 'Save & Run';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'secondary';
    cancelBtn.textContent = 'Cancel';

    const submitInline = () => {
      const updated = editor.value.trim();
      if (!updated) {
        return;
      }
      vscode.postMessage({
        type: 'editPrompt',
        messageId: resolvedId,
        text: updated,
        chatMode: chatModeSelect.value as ChatMode,
        routeMode: routeSelect.value as 'auto' | 'local' | 'cloud',
        hard: false,
        includeActiveFile,
        includeSelection,
        includeOpenTabs,
        mentionedFiles: Array.from(mentionedFiles),
      });
    };

    saveBtn.onclick = submitInline;
    cancelBtn.onclick = () => {
      editorWrap.remove();
      body.classList.remove('hidden');
      editBtn.classList.remove('hidden');
    };
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        submitInline();
      } else if (e.key === 'Escape') {
        cancelBtn.click();
      }
    });

    actions.append(cancelBtn, saveBtn);
    editorWrap.append(editor, actions);
    body.classList.add('hidden');
    editBtn.classList.add('hidden');
    card.appendChild(editorWrap);
    editor.focus();
  };
  card.appendChild(editBtn);

  renderedCards.push({ id: resolvedId, card });
  messagesEl.appendChild(card);
  scrollToBottom();
}

function appendStatusFooter(card: HTMLDivElement, text?: string): void {
  if (!text) return;
  const pill = document.createElement('div');
  pill.className = 'assistant-status-pill';
  pill.textContent = text;
  card.appendChild(pill);
}

function startAssistantMessage(
  messageId: string,
  route: 'local' | 'cloud',
  model: string,
  escalatedFrom?: string,
  initialText = '',
  chatMode?: ChatMode,
): void {
  clearEmptyState();
  const card = document.createElement('div');
  card.className = 'message assistant';

  const header = document.createElement('div');
  header.className = 'message-header';
  const tag = document.createElement('span');
  tag.className = 'model-tag';
  const modeTag = chatMode === 'agent' ? 'AGENT (BETA) · ' : '';
  const escText = escalatedFrom ? ` (from ${escalatedFrom})` : '';
  tag.textContent = `${modeTag}${route.toUpperCase()} · ${model}${escText}`;
  header.appendChild(tag);

  const body = document.createElement('div');
  body.className = 'message-body';
  if (initialText) {
    renderMarkdownInto(body, initialText);
  }

  card.append(header, body);
  if (chatMode === 'agent') {
    const agentRoot = document.createElement('div');
    agentRoot.className = 'agent-card';

    const meter = document.createElement('div');
    meter.className = 'agent-meter';
    meter.textContent = 'Agent (Beta) · initializing...';

    const planDetails = document.createElement('details');
    planDetails.className = 'agent-section hidden';
    planDetails.open = true;
    const planSummary = document.createElement('summary');
    planSummary.textContent = 'Plan';
    const planBox = document.createElement('ul');
    planBox.className = 'agent-plan-list';
    planDetails.append(planSummary, planBox);

    const logDetails = document.createElement('details');
    logDetails.className = 'agent-section hidden';
    const logSummary = document.createElement('summary');
    logSummary.textContent = 'Step log';
    const logBox = document.createElement('div');
    logBox.className = 'agent-step-log';
    logDetails.append(logSummary, logBox);

    agentRoot.append(meter, planDetails, logDetails);
    card.insertBefore(agentRoot, body);
    messageAgentCards.set(messageId, { root: agentRoot, meter, planBox, logBox });
  }
  renderedCards.push({ id: messageId, card });
  messagesEl.appendChild(card);
  messageBodies.set(messageId, body);
  messageRawText.set(messageId, initialText);
  messageContainers.set(messageId, card);
  scrollToBottom();
}

function ensureThoughtBox(messageId: string) {
  let entry = messageThoughtBoxes.get(messageId);
  if (entry) {
    return entry;
  }
  const card = messageContainers.get(messageId);
  const body = messageBodies.get(messageId);
  if (!card || !body) {
    return undefined;
  }
  const box = document.createElement('details');
  box.className = 'thought-box thinking';
  box.open = true;

  const summary = document.createElement('summary');
  const dot = document.createElement('span');
  dot.className = 'thought-dot';
  const summaryLabel = document.createElement('span');
  summaryLabel.textContent = 'Thinking...';
  summary.append(dot, summaryLabel);

  const content = document.createElement('div');
  content.className = 'thought-content';

  box.append(summary, content);
  card.insertBefore(box, body);
  entry = { box, summaryLabel, content, startedAt: Date.now() };
  messageThoughtBoxes.set(messageId, entry);
  return entry;
}

function finalizeThoughtBox(messageId: string): void {
  const entry = messageThoughtBoxes.get(messageId);
  if (!entry) {
    return;
  }
  entry.box.classList.remove('thinking');
  const secs = Math.max(0.1, (Date.now() - entry.startedAt) / 1000).toFixed(1);
  entry.summaryLabel.textContent = `Thought for ${secs}s`;
  entry.box.open = false;
}

function upsertActivityItem(messageId: string, act: ActivityPayload): void {
  const card = messageContainers.get(messageId);
  const body = messageBodies.get(messageId);
  if (!card || !body) {
    return;
  }

  let group = messageActivities.get(messageId);
  if (!group) {
    const list = document.createElement('div');
    list.className = 'activity-list';
    card.insertBefore(list, body);
    group = { list, items: new Map() };
    messageActivities.set(messageId, group);
  }

  let row = group.items.get(act.id);
  if (!row) {
    row = document.createElement('div');
    row.className = `activity-item ${act.status}`;
    const left = document.createElement('div');
    left.className = 'activity-left';
    const dot = document.createElement('span');
    dot.className = 'activity-dot';
    const label = document.createElement('span');
    label.className = 'activity-label';
    const target = document.createElement('span');
    target.className = 'activity-target';
    left.append(dot, label, target);
    const detail = document.createElement('span');
    detail.className = 'activity-detail';
    row.append(left, detail);
    group.list.appendChild(row);
    group.items.set(act.id, row);
  }

  row.className = `activity-item ${act.status}`;
  const labelEl = row.querySelector('.activity-label') as HTMLSpanElement;
  const targetEl = row.querySelector('.activity-target') as HTMLSpanElement;
  const detailEl = row.querySelector('.activity-detail') as HTMLSpanElement;
  labelEl.textContent = act.label;
  targetEl.textContent = act.target;
  detailEl.textContent = act.status === 'running' ? '...' : act.detail ?? '';
  scrollToBottom();
}

function getAtQuery(): { start: number; query: string } | null {
  const pos = promptInput.selectionStart ?? promptInput.value.length;
  const before = promptInput.value.slice(0, pos);
  const match = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) {
    return null;
  }
  return {
    start: before.length - match[1].length - 1,
    query: match[1],
  };
}

function updateMentionPopup(): void {
  const at = getAtQuery();
  if (!at) {
    mentionPopup.classList.add('hidden');
    mentionMatches = [];
    return;
  }

  const q = at.query.toLowerCase();
  mentionMatches = workspaceFiles.filter((f) => f.toLowerCase().includes(q)).slice(0, 8);
  if (mentionMatches.length === 0) {
    mentionPopup.classList.add('hidden');
    return;
  }

  mentionSelectedIdx = Math.min(mentionSelectedIdx, mentionMatches.length - 1);
  mentionPopup.innerHTML = '';
  mentionMatches.forEach((filePath, idx) => {
    const item = document.createElement('div');
    item.className = `mention-item${idx === mentionSelectedIdx ? ' selected' : ''}`;
    item.textContent = filePath;
    item.onmousedown = (e) => {
      e.preventDefault();
      applyMentionSelection(filePath);
    };
    mentionPopup.appendChild(item);
  });
  mentionPopup.classList.remove('hidden');
}

function applyMentionSelection(filePath: string): void {
  const at = getAtQuery();
  if (!at) {
    return;
  }
  const pos = promptInput.selectionStart ?? promptInput.value.length;
  const prefix = promptInput.value.slice(0, at.start);
  const suffix = promptInput.value.slice(pos);
  const inserted = `@${filePath} `;
  promptInput.value = prefix + inserted + suffix;
  const newPos = prefix.length + inserted.length;
  promptInput.setSelectionRange(newPos, newPos);
  mentionedFiles.add(filePath);
  mentionPopup.classList.add('hidden');
  renderContextChips();
  promptInput.focus();
}

function autoResizeTextarea(): void {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(150, Math.max(44, promptInput.scrollHeight))}px`;
}

function sendPrompt(): void {
  if (isStreaming) {
    return;
  }
  const text = promptInput.value.trim();
  if (!text) {
    return;
  }

  const inlineMatches = text.matchAll(/@([^\s]+)/g);
  for (const m of inlineMatches) {
    if (workspaceFiles.includes(m[1])) {
      mentionedFiles.add(m[1]);
    }
  }

  promptInput.value = '';
  autoResizeTextarea();
  mentionPopup.classList.add('hidden');
  const chatMode = chatModeSelect.value as ChatMode;
  const routeMode = routeSelect.value as 'auto' | 'local' | 'cloud';

  vscode.postMessage({
    type: 'send',
    text,
    chatMode,
    routeMode,
    hard: false,
    includeActiveFile,
    includeSelection,
    includeOpenTabs,
    mentionedFiles: Array.from(mentionedFiles),
  });
}

sendBtn.addEventListener('click', sendPrompt);
stopBtn.addEventListener('click', () => vscode.postMessage({ type: 'stop' }));
refreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'refreshModels' }));
clearBtn.addEventListener('click', () => {
  setSettingsOpen(false);
  contextHintBanner?.classList.add('hidden');
  vscode.postMessage({ type: 'clearHistory' });
});
newChatSummaryBtn?.addEventListener('click', () => {
  contextHintBanner?.classList.add('hidden');
  vscode.postMessage({ type: 'newChatWithSummary' });
});
dismissContextHintBtn?.addEventListener('click', () => {
  contextHintBanner?.classList.add('hidden');
});
dockRightBtn.addEventListener('click', () => {
  setSettingsOpen(false);
  vscode.postMessage({ type: 'moveChatRight' });
});
apiKeyBtn.addEventListener('click', () => {
  setSettingsOpen(false);
  vscode.postMessage({ type: 'setApiKey' });
});
pullModelBtn.addEventListener('click', () => {
  setSettingsOpen(false);
  vscode.postMessage({ type: 'pullModel' });
});
ollamaCtrlBtn.addEventListener('click', () => {
  setSettingsOpen(false);
  vscode.postMessage({ type: isOllamaOnline ? 'stopOllama' : 'startOllama' });
});
if (ollamaStatusPill) {
  ollamaStatusPill.addEventListener('click', () => {
    if (routeSelect.value !== 'cloud' && !isOllamaOnline) {
      vscode.postMessage({ type: 'startOllama' });
    } else if (settingsPopover) {
      setSettingsOpen(settingsPopover.classList.contains('hidden'));
    }
  });
}
if (settingsBtn) {
  settingsBtn.addEventListener('click', () => {
    if (settingsPopover) {
      setSettingsOpen(settingsPopover.classList.contains('hidden'));
    }
  });
}
if (targetSummaryBtn) {
  targetSummaryBtn.addEventListener('click', () => {
    if (settingsPopover) {
      setSettingsOpen(settingsPopover.classList.contains('hidden'));
    }
  });
}
for (const [btn, mode] of [
  [modeAskBtn, 'ask'],
  [modeEditBtn, 'edit'],
  [modeAgentBtn, 'agent'],
] as Array<[HTMLButtonElement, ChatMode]>) {
  if (btn) {
    btn.addEventListener('click', () => {
      chatModeSelect.value = mode;
      syncModeTabs(mode);
      vscode.postMessage({ type: 'selectChatMode', chatMode: mode });
    });
  }
}
window.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && settingsPopover && !settingsPopover.classList.contains('hidden')) {
    setSettingsOpen(false);
  }
});
window.addEventListener('click', (ev) => {
  if (!settingsPopover || settingsPopover.classList.contains('hidden')) {
    return;
  }
  const t = ev.target as Node | null;
  if (
    t &&
    typeof settingsPopover.contains === 'function' &&
    !settingsPopover.contains(t) &&
    !settingsBtn?.contains?.(t) &&
    !targetSummaryBtn?.contains?.(t) &&
    !ollamaStatusPill?.contains?.(t)
  ) {
    setSettingsOpen(false);
  }
});
attachTerminalBtn.addEventListener('click', () => vscode.postMessage({ type: 'attachTerminal' }));
privacyBadge.addEventListener('click', () => vscode.postMessage({ type: 'cyclePrivacy' }));

modelSelect.addEventListener('focus', () => vscode.postMessage({ type: 'refreshModels' }));
modelSelect.addEventListener('change', () => {
  updateTargetSummary();
  vscode.postMessage({ type: 'selectModel', model: modelSelect.value });
});
chatModeSelect.addEventListener('change', () => {
  syncModeTabs(chatModeSelect.value);
  vscode.postMessage({ type: 'selectChatMode', chatMode: chatModeSelect.value });
});
routeSelect.addEventListener('change', () => {
  updateSelectorVisibility();
  vscode.postMessage({ type: 'selectRoute', routeMode: routeSelect.value });
});
permissionSelect.addEventListener('change', () =>
  vscode.postMessage({ type: 'selectPermission', permissionMode: permissionSelect.value }),
);
cloudPresetSelect.addEventListener('change', () => {
  updateTargetSummary();
  vscode.postMessage({ type: 'selectCloudPreset', preset: cloudPresetSelect.value });
});

function insertTextIntoPrompt(text: string): void {
  if (!text) {
    return;
  }
  const start = promptInput.selectionStart ?? promptInput.value.length;
  const end = promptInput.selectionEnd ?? start;
  promptInput.setRangeText(text, start, end, 'end');
  autoResizeTextarea();
  updateMentionPopup();
  promptInput.focus();
}

function getSelectedCopyText(): string {
  if (document.activeElement === promptInput) {
    const start = promptInput.selectionStart ?? 0;
    const end = promptInput.selectionEnd ?? 0;
    if (end > start) {
      return promptInput.value.slice(start, end);
    }
  }
  return window.getSelection()?.toString() ?? '';
}

let lastNativePasteAt = 0;
promptInput.addEventListener('paste', () => {
  lastNativePasteAt = Date.now();
  setTimeout(() => {
    autoResizeTextarea();
    updateMentionPopup();
  }, 0);
});

// Ensure both Ctrl+C/V/X/A and Cmd+C/V work reliably inside the VS Code webview on macOS
window.addEventListener(
  'keydown',
  (e) => {
    if (e.altKey) {
      return;
    }
    const key = e.key.toLowerCase();
    const isCtrlOnly = e.ctrlKey && !e.metaKey;
    const isCmdOnly = e.metaKey && !e.ctrlKey;

    if ((isCtrlOnly || isCmdOnly) && key === 'c' && !e.shiftKey) {
      const sel = getSelectedCopyText();
      if (sel) {
        void navigator.clipboard?.writeText(sel).catch(() => {});
        vscode.postMessage({ type: 'clipboardCopy', text: sel });
        if (isCtrlOnly) {
          e.preventDefault();
        }
      }
      return;
    }

    if (isCtrlOnly && key === 'x' && !e.shiftKey && document.activeElement === promptInput) {
      const start = promptInput.selectionStart ?? 0;
      const end = promptInput.selectionEnd ?? 0;
      if (end > start) {
        e.preventDefault();
        const sel = promptInput.value.slice(start, end);
        void navigator.clipboard?.writeText(sel).catch(() => {});
        vscode.postMessage({ type: 'clipboardCopy', text: sel });
        promptInput.setRangeText('', start, end, 'end');
        autoResizeTextarea();
      }
      return;
    }

    if (isCtrlOnly && key === 'a' && !e.shiftKey && document.activeElement === promptInput) {
      e.preventDefault();
      promptInput.select();
      return;
    }

    if ((isCtrlOnly || isCmdOnly) && key === 'v') {
      if (isCtrlOnly) {
        e.preventDefault();
        promptInput.focus();
        vscode.postMessage({ type: 'clipboardPasteRequest' });
      } else if (isCmdOnly) {
        const beforePaste = lastNativePasteAt;
        setTimeout(() => {
          if (lastNativePasteAt === beforePaste) {
            promptInput.focus();
            vscode.postMessage({ type: 'clipboardPasteRequest' });
          }
        }, 30);
      }
    }
  },
  true,
);

promptInput.addEventListener('focus', () => {
  if (isOllamaOnline && modelSelect.value) {
    vscode.postMessage({ type: 'warmModel', model: modelSelect.value });
  }
});

promptInput.addEventListener('input', () => {
  autoResizeTextarea();
  updateMentionPopup();
});
promptInput.addEventListener('keydown', (e) => {
  if (!mentionPopup.classList.contains('hidden') && mentionMatches.length > 0) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionSelectedIdx = (mentionSelectedIdx + 1) % mentionMatches.length;
      updateMentionPopup();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionSelectedIdx = (mentionSelectedIdx - 1 + mentionMatches.length) % mentionMatches.length;
      updateMentionPopup();
      return;
    }
    if (e.key === 'Tab' || e.key === 'Enter') {
      e.preventDefault();
      applyMentionSelection(mentionMatches[mentionSelectedIdx]);
      return;
    }
    if (e.key === 'Escape') {
      mentionPopup.classList.add('hidden');
      return;
    }
  }

  if (e.key === 'ArrowUp' && !e.shiftKey && !promptInput.value.trim() && lastUserPrompt) {
    e.preventDefault();
    promptInput.value = lastUserPrompt;
    autoResizeTextarea();
    return;
  }

  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendPrompt();
  }
});

window.addEventListener('message', (event: MessageEvent<ExtensionMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'init': {
      if (msg.byline) {
        appByline = msg.byline;
      }
      if (msg.chatMode) {
        chatModeSelect.value = msg.chatMode;
        syncModeTabs(msg.chatMode);
      } else {
        syncModeTabs(chatModeSelect.value);
      }
      routeSelect.value = msg.routeMode;
      permissionSelect.value = msg.permissionMode;
      if (msg.cloudPreset) {
        cloudPresetSelect.value = msg.cloudPreset;
      }
      updateSelectorVisibility();
      updateApiKeyButton(Boolean(msg.hasCloudKey));
      updatePrivacyBadge(msg.privacyLevel);
      workspaceFiles = msg.workspaceFiles ?? [];
      currentContextState = msg.contextState ?? { openTabCount: 0 };
      renderContextChips();

      messagesEl.innerHTML = '';
      renderedCards.length = 0;
      for (const item of msg.history ?? []) {
        if (item.role === 'user') {
          appendUserMessage(item.text, item.id);
        } else {
          startAssistantMessage(
            item.id,
            item.route ?? 'local',
            item.model ?? 'model',
            item.escalatedFrom,
            item.text,
            item.chatMode,
          );
          const restoredCard = messageContainers.get(item.id);
          if (restoredCard) {
            const summaryNote = item.outcomeNote
              ? `${item.outcomeNote}${item.statusText ? ` · ${item.statusText}` : ''}`
              : item.statusText;
            appendStatusFooter(restoredCard, summaryNote);
          }
        }
      }
      showEmptyStateIfNeeded();
      break;
    }
    case 'contextBudgetHint': {
      if (contextHintBanner) {
        if (msg.show) {
          if (contextHintText) {
            const pctPart = typeof msg.usagePct === 'number' ? ` (${msg.usagePct}% of context)` : '';
            contextHintText.textContent = `${msg.reason || 'Context is getting long: start a new chat'}${pctPart}`;
          }
          contextHintBanner.classList.remove('hidden');
        } else {
          contextHintBanner.classList.add('hidden');
        }
      }
      break;
    }
    case 'historyCleared': {
      contextHintBanner?.classList.add('hidden');
      messagesEl.innerHTML = '';
      renderedCards.length = 0;
      lastUserPrompt = '';
      messageBodies.clear();
      messageRawText.clear();
      messageContainers.clear();
      messageThoughtBoxes.clear();
      messageActivities.clear();
      messageAgentCards.clear();
      showEmptyStateIfNeeded();
      setStatus('idle', 'New chat ready');
      break;
    }
    case 'rewindTo': {
      const idx = renderedCards.findIndex((r) => r.id === msg.messageId);
      if (idx >= 0) {
        const removed = renderedCards.splice(idx);
        for (const item of removed) {
          item.card.remove();
          messageBodies.delete(item.id);
          messageRawText.delete(item.id);
          messageContainers.delete(item.id);
          messageThoughtBoxes.delete(item.id);
          messageActivities.delete(item.id);
          messageAgentCards.delete(item.id);
        }
      }
      showEmptyStateIfNeeded();
      break;
    }
    case 'contextState': {
      currentContextState = msg.contextState;
      if (msg.workspaceFiles) {
        workspaceFiles = msg.workspaceFiles;
      }
      renderContextChips();
      break;
    }
    case 'terminalAttached': {
      attachedTerminalPreview = msg.preview;
      renderContextChips();
      break;
    }
    case 'clipboardPasteText': {
      insertTextIntoPrompt(msg.text ?? '');
      break;
    }
    case 'cloudKeyStatus': {
      updateApiKeyButton(msg.hasCloudKey);
      break;
    }
    case 'models': {
      modelSelect.innerHTML = '';
      if (msg.models.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = msg.ollamaOnline ? 'No models' : 'Ollama off';
        modelSelect.appendChild(opt);
      } else {
        for (const m of msg.models) {
          const opt = document.createElement('option');
          opt.value = m.id;
          opt.textContent = m.name;
          if (m.id === msg.selectedModel) {
            opt.selected = true;
          }
          modelSelect.appendChild(opt);
        }
      }
      updateOllamaControl(msg.ollamaOnline, msg.models.length);

      if (statusLine.classList.contains('loading') && statusLine.textContent?.includes('Ollama')) {
        setStreaming(false);
      }
      if (msg.error) {
        setStreaming(false);
        setStatus('error', msg.error);
      } else if (!msg.ollamaOnline) {
        if (!isStreaming) {
          setStatus('idle', 'Ollama stopped · start local or select Cloud');
        }
      } else if (msg.models.length === 0) {
        if (!isStreaming) {
          setStatus('idle', 'Ollama running · pull a model to start');
        }
      } else if (statusLine.classList.contains('idle') || statusLine.classList.contains('loading')) {
        setStatus('idle', `Ready · ${msg.selectedModel || msg.models[0].id}`);
      }
      break;
    }
    case 'routeMode': {
      routeSelect.value = msg.routeMode;
      updateSelectorVisibility();
      break;
    }
    case 'permissionMode': {
      permissionSelect.value = msg.permissionMode;
      break;
    }
    case 'privacyLevel': {
      updatePrivacyBadge(msg.privacyLevel);
      break;
    }
    case 'status': {
      setStatus(msg.state, msg.text);
      setStreaming(msg.state === 'loading' || msg.state === 'running');
      break;
    }
    case 'userMessage': {
      appendUserMessage(msg.text, msg.messageId);
      break;
    }
    case 'assistantStart': {
      startAssistantMessage(msg.messageId, msg.route, msg.model, msg.escalatedFrom, '', msg.chatMode);
      setStreaming(true);
      break;
    }
    case 'agentMeter': {
      const ac = messageAgentCards.get(msg.messageId);
      if (ac) {
        ac.meter.textContent = msg.meterText;
      }
      break;
    }
    case 'agentPlan': {
      const ac = messageAgentCards.get(msg.messageId);
      if (ac) {
        ac.planBox.parentElement?.classList.remove('hidden');
        ac.planBox.innerHTML = '';
        const iconMap: Record<string, string> = {
          done: '[x]',
          in_progress: '[~]',
          failed: '[!]',
          skipped: '[-]',
          pending: '[ ]',
        };
        for (const s of msg.steps) {
          const li = document.createElement('li');
          li.className = `plan-step ${s.status}`;
          li.textContent = `${iconMap[s.status] ?? '[ ]'} ${s.title}`;
          ac.planBox.appendChild(li);
        }
        scrollToBottom();
      }
      break;
    }
    case 'agentQuestion': {
      const card = messageContainers.get(msg.messageId);
      if (card) {
        const box = document.createElement('div');
        box.className = 'approval-card';
        box.id = `question_${msg.requestId}`;
        const qTitle = document.createElement('div');
        qTitle.textContent = `Agent question: ${msg.question}`;
        box.appendChild(qTitle);

        const row = document.createElement('div');
        row.className = 'row';
        if (msg.options && msg.options.length > 0) {
          for (const opt of msg.options) {
            const btn = document.createElement('button');
            btn.className = 'secondary';
            btn.textContent = opt;
            btn.onclick = () => {
              box.remove();
              vscode.postMessage({
                type: 'agentQuestionResponse',
                requestId: msg.requestId,
                answer: opt,
              });
            };
            row.appendChild(btn);
          }
        }
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'agent-reply-input';
        input.placeholder = 'Type reply...';
        const sendReply = document.createElement('button');
        sendReply.textContent = 'Reply';
        sendReply.onclick = () => {
          const val = input.value.trim();
          if (!val) return;
          box.remove();
          vscode.postMessage({
            type: 'agentQuestionResponse',
            requestId: msg.requestId,
            answer: val,
          });
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendReply.click();
          }
        });
        row.append(input, sendReply);
        box.appendChild(row);
        card.appendChild(box);
        scrollToBottom();
      }
      break;
    }
    case 'thinkingDelta': {
      const box = ensureThoughtBox(msg.messageId);
      if (box) {
        box.content.textContent = (box.content.textContent ?? '') + msg.text;
        box.content.scrollTop = box.content.scrollHeight;
        scrollToBottom();
      }
      break;
    }
    case 'assistantDelta': {
      const body = messageBodies.get(msg.messageId);
      if (body) {
        const next = (messageRawText.get(msg.messageId) ?? '') + msg.text;
        messageRawText.set(msg.messageId, next);
        const visibleText = next.replace(/```tool\s*\n[\s\S]*?(?:```|$)/gi, '').trim();
        if (visibleText.startsWith('{') && (/^\{\s*"tool"\s*:/.test(visibleText) || visibleText.length < 24)) {
          renderMarkdownInto(body, '_Working..._');
        } else if (visibleText.startsWith('{') && /^\{\s*"edits"\s*:/.test(visibleText)) {
          renderMarkdownInto(body, '_Drafting edits..._');
        } else {
          renderMarkdownInto(body, visibleText);
        }

        // Live visual cue when model begins streaming an edit block
        if (next.includes('<<<<<<< SEARCH') && !next.includes('>>>>>>> REPLACE')) {
          upsertActivityItem(msg.messageId, {
            id: 'stream_patch',
            tool: 'edit_file',
            label: 'Drafting edit',
            target: currentContextState.activeFilePath ?? 'active file',
            status: 'running',
          });
        } else if (next.includes('>>>>>>> REPLACE')) {
          upsertActivityItem(msg.messageId, {
            id: 'stream_patch',
            tool: 'edit_file',
            label: 'Prepared edit',
            target: currentContextState.activeFilePath ?? 'active file',
            status: 'done',
          });
        }
        scrollToBottom();
      }
      break;
    }
    case 'assistantReplace': {
      const body = messageBodies.get(msg.messageId);
      if (body) {
        messageRawText.set(msg.messageId, msg.text);
        const visibleText = msg.text.replace(/```tool\s*\n[\s\S]*?(?:```|$)/gi, '').trim();
        renderMarkdownInto(body, visibleText);
        scrollToBottom();
      }
      break;
    }
    case 'activity': {
      upsertActivityItem(msg.messageId, msg.activity);
      break;
    }
    case 'stepLog': {
      const ac = messageAgentCards.get(msg.messageId);
      if (ac) {
        ac.logBox.parentElement?.classList.remove('hidden');
        const entry = document.createElement('div');
        entry.className = 'agent-log-line';
        entry.textContent = msg.text;
        ac.logBox.appendChild(entry);
        scrollToBottom();
      }
      break;
    }
    case 'approvalRequest': {
      const card = messageContainers.get(msg.messageId);
      if (card) {
        const box = document.createElement('div');
        box.className = 'approval-card';
        box.id = `approval_${msg.requestId}`;

        const title = document.createElement('div');
        title.textContent = `Approve ${msg.toolName}: ${msg.summary}`;
        box.appendChild(title);

        if (msg.detail) {
          const pre = document.createElement('div');
          pre.className = 'approval-cmd';
          pre.textContent = msg.detail;
          box.appendChild(pre);
        }

        const btnRow = document.createElement('div');
        btnRow.className = 'row';

        const approveBtn = document.createElement('button');
        approveBtn.textContent = 'Approve';
        approveBtn.onclick = () => {
          box.remove();
          vscode.postMessage({
            type: 'approvalResponse',
            requestId: msg.requestId,
            decision: 'approve',
          });
        };
        btnRow.appendChild(approveBtn);

        if (msg.allowAlwaysWorkspace) {
          const alwaysBtn = document.createElement('button');
          alwaysBtn.className = 'secondary';
          alwaysBtn.textContent = 'Always allow (workspace)';
          alwaysBtn.onclick = () => {
            box.remove();
            vscode.postMessage({
              type: 'approvalResponse',
              requestId: msg.requestId,
              decision: 'always_workspace',
            });
          };
          btnRow.appendChild(alwaysBtn);
        }

        const rejectBtn = document.createElement('button');
        rejectBtn.className = 'danger';
        rejectBtn.textContent = 'Reject';
        rejectBtn.onclick = () => {
          box.remove();
          vscode.postMessage({
            type: 'approvalResponse',
            requestId: msg.requestId,
            decision: 'reject',
          });
        };
        btnRow.appendChild(rejectBtn);

        box.appendChild(btnRow);
        card.appendChild(box);
        scrollToBottom();
      }
      break;
    }
    case 'assistantDone': {
      setStreaming(false);
      setStatus('done', msg.statusText);
      finalizeThoughtBox(msg.messageId);

      const card = messageContainers.get(msg.messageId);
      const rawFinal = (messageRawText.get(msg.messageId) ?? '').trim();
      const bodyEl = messageBodies.get(msg.messageId);
      if (bodyEl && rawFinal.startsWith('{') && /"edits"\s*:/.test(rawFinal)) {
        try {
          const parsedJson = JSON.parse(rawFinal) as { edits?: unknown[]; noChangeReason?: string };
          if (msg.fileEdits && msg.fileEdits.length > 0) {
            const totalEdits = msg.fileEdits.reduce((sum, fe) => sum + fe.blockCount, 0);
            renderMarkdownInto(
              bodyEl,
              `Prepared **${totalEdits} edit${totalEdits === 1 ? '' : 's'}** across ${msg.fileEdits.length} file${msg.fileEdits.length === 1 ? '' : 's'}. Review diff or apply below.`,
            );
          } else if (parsedJson.noChangeReason) {
            renderMarkdownInto(bodyEl, String(parsedJson.noChangeReason));
          }
        } catch {
          // Leave raw text rendered if incomplete JSON
        }
      } else if (bodyEl && rawFinal.includes('<<<<<<< SEARCH') && rawFinal.includes('>>>>>>> REPLACE')) {
        const pretty = rawFinal.replace(
          /<<<<<<< SEARCH\r?\n([\s\S]*?)\r?\n=======\r?\n([\s\S]*?)\r?\n>>>>>>> REPLACE/g,
          (_m, searchPart: string, replacePart: string) => {
            const minus = searchPart
              .split(/\r?\n/)
              .map((l) => `- ${l}`)
              .join('\n');
            const plus = replacePart
              .split(/\r?\n/)
              .map((l) => `+ ${l}`)
              .join('\n');
            return `\`\`\`diff\n${minus}\n${plus}\n\`\`\``;
          },
        );
        renderMarkdownInto(bodyEl, pretty);
      } else if (bodyEl && !rawFinal && (!msg.fileEdits || msg.fileEdits.length === 0)) {
        renderMarkdownInto(bodyEl, msg.statusText ? `_${msg.statusText}_` : '_Done._');
      }
      if (card) {
        if (msg.fileEdits && msg.fileEdits.length > 0) {
          const editList = document.createElement('div');
          editList.className = 'file-edit-list';

          for (const fe of msg.fileEdits) {
            const row = document.createElement('div');
            row.className = 'file-edit-row';
            row.dataset.filePath = fe.filePath;

            const name = document.createElement('span');
            name.className = 'file-edit-name';
            name.textContent = `${fe.filePath} (${fe.blockCount} edit${fe.blockCount > 1 ? 's' : ''})`;

            const btns = document.createElement('div');
            btns.className = 'file-edit-btns';

            const applyBtn = document.createElement('button');
            applyBtn.textContent = 'Apply';
            applyBtn.onclick = () =>
              vscode.postMessage({
                type: 'applyFileEdit',
                messageId: msg.messageId,
                filePath: fe.filePath,
              });

            const diffBtn = document.createElement('button');
            diffBtn.className = 'secondary';
            diffBtn.textContent = 'View diff';
            diffBtn.onclick = () =>
              vscode.postMessage({
                type: 'viewFileDiff',
                messageId: msg.messageId,
                filePath: fe.filePath,
              });

            const rejectBtn = document.createElement('button');
            rejectBtn.className = 'danger';
            rejectBtn.textContent = 'Reject';
            rejectBtn.onclick = () =>
              vscode.postMessage({
                type: 'rejectFileEdit',
                messageId: msg.messageId,
                filePath: fe.filePath,
              });

            btns.append(applyBtn, diffBtn, rejectBtn);
            row.append(name, btns);
            editList.appendChild(row);
          }

          card.appendChild(editList);
        }

        const actions = document.createElement('div');
        actions.className = 'message-actions';

        if ((!msg.fileEdits || msg.fileEdits.length === 0) && msg.codeBlocks && msg.codeBlocks.length > 0) {
          const insertBtn = document.createElement('button');
          insertBtn.className = 'secondary';
          insertBtn.textContent = 'Insert at cursor';
          const firstCode = msg.codeBlocks[0].code;
          insertBtn.onclick = () => {
            vscode.postMessage({
              type: 'insertAtCursor',
              messageId: msg.messageId,
              code: firstCode,
            });
          };
          actions.appendChild(insertBtn);
        }

        if (msg.proposedFiles) {
          for (const file of msg.proposedFiles) {
            const createBtn = document.createElement('button');
            createBtn.className = 'secondary';
            createBtn.textContent = `Create ${file.path}`;
            createBtn.onclick = () => {
              vscode.postMessage({
                type: 'createNewFile',
                messageId: msg.messageId,
                path: file.path,
                content: file.content,
              });
            };
            actions.appendChild(createBtn);
          }
        }

        if (msg.proposedCommitMessage) {
          const commitBtn = document.createElement('button');
          commitBtn.className = 'secondary';
          commitBtn.textContent = 'Commit';
          const commitMsg = msg.proposedCommitMessage;
          commitBtn.onclick = () => {
            vscode.postMessage({ type: 'commitGit', message: commitMsg });
          };
          actions.appendChild(commitBtn);
        }

        if (msg.saveNoteCandidate) {
          const noteBtn = document.createElement('button');
          noteBtn.className = 'secondary';
          noteBtn.textContent = 'Save as Project Note';
          const noteText = msg.saveNoteCandidate;
          noteBtn.onclick = () => {
            noteBtn.remove();
            vscode.postMessage({ type: 'saveProjectNote', note: noteText });
          };
          actions.appendChild(noteBtn);
        }

        appendUndoWrap(card, msg.messageId, msg);

        if (actions.childElementCount > 0) {
          card.appendChild(actions);
        }
        appendStatusFooter(card, msg.statusText);
        scrollToBottom();
      }
      break;
    }
    case 'dismissPrompt': {
      document.getElementById(`approval_${msg.requestId}`)?.remove();
      document.getElementById(`question_${msg.requestId}`)?.remove();
      break;
    }
    case 'agentUndoDone': {
      const card = messageContainers.get(msg.messageId);
      const wrap = card?.querySelector<HTMLDivElement>(`.agent-undo-wrap[data-undo-message-id="${msg.messageId}"]`);
      if (wrap) {
        wrap.textContent = `Restored ${msg.restoredCount} file(s), deleted ${msg.deletedCount} created file(s).`;
      }
      break;
    }
    case 'editOutcome': {
      const card = messageContainers.get(msg.messageId);
      if (card) {
        const rows = card.querySelectorAll<HTMLDivElement>('.file-edit-row');
        rows.forEach((r) => {
          if (r.dataset.filePath === msg.filePath) {
            const btns = r.querySelector('.file-edit-btns');
            if (btns) {
              btns.textContent = msg.outcome === 'applied' ? 'Applied' : 'Rejected';
            }
          }
        });
      }
      break;
    }
    case 'assistantError': {
      setStreaming(false);
      finalizeThoughtBox(msg.messageId);
      setStatus('error', msg.text);
      const card = messageContainers.get(msg.messageId);
      const body = messageBodies.get(msg.messageId);
      if (body && !messageRawText.get(msg.messageId)) {
        body.textContent = msg.text;
      } else if (card) {
        const errBanner = document.createElement('div');
        errBanner.className = 'error-banner';
        errBanner.textContent = msg.text;
        card.appendChild(errBanner);
      }
      if (card) {
        appendUndoWrap(card, msg.messageId, msg);
        if (msg.canRetry && msg.promptText) {
          const actions = document.createElement('div');
          actions.className = 'message-actions';
          const retryBtn = document.createElement('button');
          retryBtn.className = 'secondary';
          retryBtn.textContent = 'Retry';
          const retryPrompt = msg.promptText;
          retryBtn.onclick = () => {
            if (isStreaming) return;
            retryBtn.disabled = true;
            vscode.postMessage({
              type: 'send',
              text: retryPrompt,
              chatMode: chatModeSelect.value as ChatMode,
              routeMode: routeSelect.value as 'auto' | 'local' | 'cloud',
              hard: false,
              includeActiveFile,
              includeSelection,
              includeOpenTabs,
              mentionedFiles: Array.from(mentionedFiles),
            });
          };
          actions.appendChild(retryBtn);
          card.appendChild(actions);
        }
        scrollToBottom();
      }
      break;
    }
  }
});

vscode.postMessage({ type: 'ready' });
