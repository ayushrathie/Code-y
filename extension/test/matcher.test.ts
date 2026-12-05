import test from 'node:test';
import assert from 'node:assert/strict';
import { applySearchReplaceBlocks, matchSearchBlock } from '../src/edits/matcher';

test('exact match succeeds with strategy "exact"', () => {
  const doc = ['function add(a, b) {', '  return a + b;', '}'].join('\n');
  const match = matchSearchBlock(doc, {
    search: '  return a + b;',
    replace: '  // add numbers\n  return a + b;',
  });

  assert.ok(match);
  assert.equal(match.strategy, 'exact');

  const applied = applySearchReplaceBlocks(doc, [
    { search: '  return a + b;', replace: '  // add numbers\n  return a + b;' },
  ]);
  assert.equal(applied.ok, true);
  assert.equal(
    applied.updatedText,
    ['function add(a, b) {', '  // add numbers', '  return a + b;', '}'].join('\n'),
  );
});

test('trimmed match ignores trailing spaces and blank edge lines in SEARCH', () => {
  const doc = ['const a = 1;   ', 'const b = 2;'].join('\n');
  const match = matchSearchBlock(doc, {
    search: '\nconst a = 1;\nconst b = 2;\n',
    replace: 'const a = 10;\nconst b = 20;',
  });

  assert.ok(match);
  assert.equal(match.strategy, 'trimmed');

  const applied = applySearchReplaceBlocks(doc, [
    { search: '\nconst a = 1;\nconst b = 2;\n', replace: 'const a = 10;\nconst b = 20;' },
  ]);
  assert.equal(applied.ok, true);
  assert.equal(applied.updatedText, ['const a = 10;', 'const b = 20;'].join('\n'));
});

test('indentation-insensitive match aligns replacement indentation', () => {
  const doc = [
    'class Calc {',
    '    compute(x: number) {',
    '        return x * 2;',
    '    }',
    '}',
  ].join('\n');

  const match = matchSearchBlock(doc, {
    search: 'compute(x: number) {\nreturn x * 2;\n}',
    replace: 'compute(x: number) {\n    return x * 3;\n}',
  });

  assert.ok(match);
  assert.equal(match.strategy, 'indent-insensitive');

  const applied = applySearchReplaceBlocks(doc, [
    {
      search: 'compute(x: number) {\nreturn x * 2;\n}',
      replace: 'compute(x: number) {\n    return x * 3;\n}',
    },
  ]);
  assert.equal(applied.ok, true);
  assert.equal(
    applied.updatedText,
    [
      'class Calc {',
      '    compute(x: number) {',
      '        return x * 3;',
      '    }',
      '}',
    ].join('\n'),
  );
});

test('non-matching search block must fail cleanly', () => {
  const doc = 'console.log("hello");\n';
  const match = matchSearchBlock(doc, {
    search: 'console.log("goodbye");',
    replace: 'console.log("world");',
  });
  assert.equal(match, null);

  const applied = applySearchReplaceBlocks(doc, [
    { search: 'console.log("goodbye");', replace: 'console.log("world");' },
  ]);
  assert.equal(applied.ok, false);
  assert.equal(applied.updatedText, doc);
  assert.match(applied.error ?? '', /did not match/i);
});
