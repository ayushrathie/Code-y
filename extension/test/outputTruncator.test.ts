import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages } from '../src/context/promptBuilder';
import { truncateToolOutput } from '../src/tools/outputTruncator';

function buildLogWithLines(total: number, overrides: Record<number, string>): string {
  const lines: string[] = [];
  for (let i = 0; i < total; i++) {
    lines.push(
      overrides[i] ??
        `✔ suite/case_${i}.test.ts :: verified step ${i} completed cleanly (1.1ms)`,
    );
  }
  return lines.join('\n');
}

test('outputTruncator preserves error in the middle of a 320-line log plus workspace frame & summary', () => {
  const log = buildLogWithLines(320, {
    0: '$ npm test',
    1: '> node --test dist-test/**/*.test.js',
    158: '✖ failing test: should reject invalid JWT expiry',
    159: 'AssertionError: Expected false to strictly equal true',
    160: '    at validateToken (src/auth/jwt.ts:42:11)',
    161: '    at Object.<anonymous> (node:internal/test_runner/test:104:9)',
    318: 'ℹ tests 300',
    319: 'ℹ fail 1',
  });

  const res = truncateToolOutput(log, { workspaceHints: ['src/auth/jwt.ts'] });
  assert.equal(res.wasTruncated, true);
  assert.match(res.text, /\[\.\.\. omitted \d+ lines \/ \d+ chars \.\.\.\]/);
  assert.ok(res.text.includes('should reject invalid JWT expiry'));
  assert.ok(res.text.includes('AssertionError: Expected false'));
  assert.ok(res.text.includes('src/auth/jwt.ts:42:11'));
  assert.ok(res.text.includes('ℹ fail 1'));
  assert.ok(res.text.split('\n').length < 100);
});

test('outputTruncator preserves errors at the very top and very bottom of 260-line logs', () => {
  const topErrLog = buildLogWithLines(260, {
    0: 'FAIL src/parser.test.ts',
    1: 'SyntaxError: Unexpected token } at src/parser.ts:12:4',
    259: 'Summary: 1 failing suite',
  });
  const topRes = truncateToolOutput(topErrLog);
  assert.equal(topRes.wasTruncated, true);
  assert.ok(topRes.text.includes('FAIL src/parser.test.ts'));
  assert.ok(topRes.text.includes('SyntaxError: Unexpected token'));
  assert.ok(topRes.text.includes('Summary: 1 failing suite'));

  const bottomErrLog = buildLogWithLines(260, {
    0: '$ pytest -q',
    256: 'FAILED tests/test_billing.py::test_tax - Traceback (most recent call last):',
    257: '  File "app/billing.py", line 88, in calc_tax',
    258: 'ValueError: negative rate',
    259: '1 failed, 250 passed in 2.1s',
  });
  const bottomRes = truncateToolOutput(bottomErrLog);
  assert.equal(bottomRes.wasTruncated, true);
  assert.ok(bottomRes.text.includes('test_billing.py::test_tax'));
  assert.ok(bottomRes.text.includes('app/billing.py'));
  assert.ok(bottomRes.text.includes('1 failed, 250 passed'));
});

test('outputTruncator preserves multiple errors, non-English Unicode text, and clamps very long single lines', () => {
  const longSingleLine =
    '{"chunk":"' +
    'A'.repeat(2500) +
    '"} Error: ECONNRESET socket hang up at src/client.ts:91 {"tail":"ok' +
    'Z'.repeat(500) +
    '"}';
  const multiErrLog = buildLogWithLines(360, {
    60: '✖ 测试失败：数据库连接超时 (错误 Error: ETIMEDOUT)',
    61: '    at connectDb (src/db/pool.ts:19:5)',
    180: '✖ Oшибка: Неверный токен авторизации fatal error',
    240: longSingleLine,
    359: 'Summary: 3 failing',
  });

  const res = truncateToolOutput(multiErrLog, { maxLineChars: 240 });
  assert.equal(res.wasTruncated, true);
  assert.ok(res.text.includes('数据库连接超时'));
  assert.ok(res.text.includes('src/db/pool.ts:19:5'));
  assert.ok(res.text.includes('Oшибка: Неверный токен'));
  assert.ok(res.text.includes('ECONNRESET socket hang up'));
  assert.ok(res.text.includes('Summary: 3 failing'));
  // Every single line must stay bounded instead of emitting a 3000+ char wall
  for (const line of res.text.split('\n')) {
    assert.ok(line.length <= 360, `Expected line <= 360 chars, got ${line.length}`);
  }
});

test('truncateTerminalOutput only touches variable user content and leaves system prefix byte-identical', () => {
  const hugeLog = buildLogWithLines(300, { 150: 'TypeError: boom at src/app.ts:10:2' });
  const baseArgs = {
    userPrompt: 'Fix the failure.',
    context: { activeFilePath: 'src/app.ts', openTabs: [], workspaceFiles: ['src/app.ts'] },
    terminalOutput: hugeLog,
  };
  const untruncated = buildMessages({ ...baseArgs, truncateTerminalOutput: false });
  const truncated = buildMessages({ ...baseArgs, truncateTerminalOutput: true });

  assert.equal(untruncated[0].content, truncated[0].content);
  assert.ok(truncated[1].content.length < untruncated[1].content.length);
  assert.ok(truncated[1].content.includes('TypeError: boom'));
  assert.match(truncated[1].content, /\[\.\.\. omitted \d+ lines/);
});

test('outputTruncator handles 400-line log with middle error, multiple errors, and error on the very last line', () => {
  // 1) Error right in the middle of a 400-line log
  const log400Middle = buildLogWithLines(400, {
    0: '$ npm test',
    199: '✖ failing test: should validate billing webhook signature',
    200: 'AssertionError: Invalid HMAC digest in middle of run',
    201: '    at verifyWebhook (src/billing/webhook.ts:74:9)',
    399: 'ℹ fail 1',
  });
  const midRes = truncateToolOutput(log400Middle, { workspaceHints: ['src/billing/webhook.ts'] });
  assert.equal(midRes.wasTruncated, true);
  assert.ok(midRes.text.includes('should validate billing webhook signature'));
  assert.ok(midRes.text.includes('Invalid HMAC digest in middle of run'));
  assert.ok(midRes.text.includes('src/billing/webhook.ts:74:9'));
  assert.ok(midRes.text.includes('ℹ fail 1'));

  // 2) Multiple distinct errors spread across 340 lines
  const multiLog = buildLogWithLines(340, {
    10: 'Error: EADDRINUSE port 3000 in src/server.ts:12:3',
    120: 'TypeError: Cannot read properties of undefined in src/parser.ts:88:14',
    230: 'FATAL: database migration failed at src/db/migrate.ts:51:5',
    339: 'Tests: 3 failed, 310 passed',
  });
  const multiRes = truncateToolOutput(multiLog);
  assert.ok(multiRes.text.includes('EADDRINUSE port 3000'));
  assert.ok(multiRes.text.includes('Cannot read properties of undefined'));
  assert.ok(multiRes.text.includes('database migration failed'));
  assert.ok(multiRes.text.includes('Tests: 3 failed, 310 passed'));

  // 3) Real error on the very last line of a 320-line log
  const lastLineErrLog = buildLogWithLines(320, {
    0: '$ ./scripts/check.sh',
    319: 'fatal error: segmentation fault in src/native/worker.ts:210:1',
  });
  const lastRes = truncateToolOutput(lastLineErrLog);
  assert.equal(lastRes.wasTruncated, true);
  assert.ok(lastRes.text.includes('fatal error: segmentation fault in src/native/worker.ts:210:1'));
});
