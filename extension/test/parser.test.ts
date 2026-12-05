import test from 'node:test';
import assert from 'node:assert/strict';
import { parseModelResponse } from '../src/edits/parser';
import { buildMessages, extractCursorWindow } from '../src/context/promptBuilder';
import { resolveSafeWorkspacePath } from '../src/actions/pathSafety';

test('parses SEARCH/REPLACE block with optional file header', () => {
  const reply = [
    'Here is the edit:',
    'File: src/app.ts',
    '<<<<<<< SEARCH',
    'const x = 1;',
    '=======',
    '// increment later',
    'const x = 2;',
    '>>>>>>> REPLACE',
  ].join('\n');

  const parsed = parseModelResponse(reply);
  assert.equal(parsed.editBlocks.length, 1);
  assert.equal(parsed.editBlocks[0].filePath, 'src/app.ts');
  assert.equal(parsed.editBlocks[0].search, 'const x = 1;');
  assert.equal(parsed.editBlocks[0].replace, '// increment later\nconst x = 2;');
  assert.equal(parsed.codeBlocks.length, 0);
});

test('falls back to fenced code blocks when no SEARCH/REPLACE blocks exist', () => {
  const reply = [
    'Try inserting this helper:',
    '```ts',
    'export function sumToTen() {',
    '  let total = 0;',
    '  for (let i = 1; i <= 10; i++) total += i;',
    '  console.log(total);',
    '}',
    '```',
  ].join('\n');

  const parsed = parseModelResponse(reply);
  assert.equal(parsed.editBlocks.length, 0);
  assert.equal(parsed.codeBlocks.length, 1);
  assert.equal(parsed.codeBlocks[0].lang, 'ts');
  assert.match(parsed.codeBlocks[0].code, /sumToTen/);
});

test('extractCursorWindow returns ~120 lines around cursor and buildMessages puts format rules at the end', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n');
  const win = extractCursorWindow(lines, 150);
  assert.equal(win.startLine, 91);
  assert.equal(win.endLine, 211);
  assert.equal(win.totalLines, 300);

  const messages = buildMessages({
    userPrompt: 'add a comment above the first line',
    context: {
      activeFilePath: 'demo.ts',
      activeLanguageId: 'typescript',
      cursorLine: 151,
      totalLines: 300,
      windowStartLine: win.startLine,
      windowEndLine: win.endLine,
      windowedCode: win.text,
      openTabs: ['demo.ts'],
      workspaceFiles: ['demo.ts'],
    },
  });

  const lastMessage = messages[messages.length - 1];
  assert.equal(lastMessage.role, 'user');
  const taskIdx = lastMessage.content.indexOf('Task:\nadd a comment above the first line');
  const rulesIdx = lastMessage.content.indexOf('<<<<<<< SEARCH');
  assert.ok(taskIdx !== -1 && rulesIdx > taskIdx, 'edit format rules must appear at the end of the prompt');
});

test('parses <<<NEW_FILE>>> proposals and blocks unsafe paths', () => {
  const reply = [
    '<<<NEW_FILE path="src/hello.ts">>>',
    'export const hello = "world";',
    '<<<END_NEW_FILE>>>',
  ].join('\n');

  const parsed = parseModelResponse(reply);
  assert.equal(parsed.proposedFiles.length, 1);
  assert.equal(parsed.proposedFiles[0].path, 'src/hello.ts');
  assert.equal(parsed.proposedFiles[0].content, 'export const hello = "world";\n');

  assert.equal(
    resolveSafeWorkspacePath('/Users/dev/project', 'src/hello.ts'),
    '/Users/dev/project/src/hello.ts',
  );
  assert.equal(resolveSafeWorkspacePath('/Users/dev/project', '../escape.ts'), null);
  assert.equal(resolveSafeWorkspacePath('/Users/dev/project', '/etc/passwd'), null);
});
