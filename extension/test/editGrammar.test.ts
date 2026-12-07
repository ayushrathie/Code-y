import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEditResponseGrammar,
  findNewDiagnosticErrors,
  inspectEditCompletion,
  isEditIntentRequest,
  parseStructuredJsonEditResponse,
  SEARCH_REPLACE_JSON_SCHEMA,
} from '../src/edits/editGrammar';
import {
  findSymbolPositionsInDocument,
  parseRenameRequest,
} from '../src/edits/renameHelper';
import { validateLocalReply } from '../src/router/validator';

test('editGrammar enables only for edit-intent requests and detects NO_CHANGE and truncation', () => {
  assert.equal(isEditIntentRequest('edit', 'add a guard clause'), true);
  assert.equal(isEditIntentRequest('new_file', 'create a helper file'), true);
  assert.equal(isEditIntentRequest('debug', 'fix failing test'), true);
  assert.equal(isEditIntentRequest('explain', 'explain this function'), false);
  assert.equal(isEditIntentRequest('commit', 'write commit message'), false);
  assert.equal(isEditIntentRequest('edit', 'Explain why this fails'), false);

  const g = buildEditResponseGrammar();
  assert.ok(g.includes('<<<<<<< SEARCH'));
  assert.ok(g.includes('<<<NEW_FILE'));
  assert.ok(g.includes('NO_CHANGE: '));

  assert.deepEqual(inspectEditCompletion('NO_CHANGE: already safe\n', 'stop'), {
    noChangeReason: 'already safe',
    truncated: false,
  });
  assert.equal(inspectEditCompletion('<<<<<<< SEARCH\nfoo\n', 'length').truncated, true);
});

test('structured JSON schema parser extracts edits and diagnosticsGuard detects newly added errors', () => {
  assert.equal(SEARCH_REPLACE_JSON_SCHEMA.type, 'object');
  const parsed = parseStructuredJsonEditResponse(
    JSON.stringify({
      edits: [{ search: 'return a;', replace: 'return a + 1;' }],
    }),
  );
  assert.equal(parsed.parseError, undefined);
  assert.equal(parsed.editBlocks.length, 1);
  assert.equal(parsed.editBlocks[0].replace, 'return a + 1;');

  assert.deepEqual(findNewDiagnosticErrors(['existing err'], ['existing err']), []);
  assert.deepEqual(
    findNewDiagnosticErrors(['existing err'], ['existing err', "Cannot find name 'x'."]),
    ["Cannot find name 'x'."],
  );

  const jsonValidation = validateLocalReply({
    replyText: JSON.stringify({
      edits: [{ search: 'return a;', replace: 'return a + 1;' }],
    }),
    taskKind: 'edit',
    documentText: 'function f(a: number) {\n  return a;\n}\n',
    structuredJson: true,
  });
  assert.equal(jsonValidation.valid, true);
  assert.equal(jsonValidation.parsed.editBlocks.length, 1);

  const noChangeValidation = validateLocalReply({
    replyText: JSON.stringify({ edits: [], noChangeReason: 'Already handles null' }),
    taskKind: 'edit',
    documentText: 'function f(a: number) { return a; }\n',
    structuredJson: true,
  });
  assert.equal(noChangeValidation.valid, true);
});

test('renameHelper parses rename prompts and finds nearest whole-word symbol positions', () => {
  assert.deepEqual(parseRenameRequest('rename variable x to numbers'), {
    fromName: 'x',
    toName: 'numbers',
  });
  assert.deepEqual(parseRenameRequest('Rename function `getUser` to `fetchUser` in this file.'), {
    fromName: 'getUser',
    toName: 'fetchUser',
  });
  assert.equal(parseRenameRequest('add error handling to getUser'), undefined);
  assert.equal(parseRenameRequest('rename x to x'), undefined);

  const docText = ['const xMax = 10;', 'const x = 1;', 'return x + 2;'].join('\n');
  const nearLine2 = findSymbolPositionsInDocument(docText, 'x', 2);
  assert.equal(nearLine2.length, 2);
  assert.deepEqual(nearLine2[0], { line: 2, character: 7 });
  assert.deepEqual(nearLine2[1], { line: 1, character: 6 });
});
