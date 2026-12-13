import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  checkWorkspacePathSafety,
  evaluateToolPermission,
} from '../src/tools/permissions';
import {
  normalizeNativeToolCall,
  parseStructuredAgentToolResponse,
  parseTextToolCalls,
} from '../src/tools/toolProtocol';
import { PermissionAuditLog } from '../src/tools/auditLog';

test('permission checks block path escape, symlinks outside workspace, and protect .env/keys/.git/node_modules', async () => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-y-perm-'));
  const workspaceRoot = path.join(baseDir, 'proj');
  const outsideFile = path.join(baseDir, 'secret.txt');
  await fs.mkdir(path.join(workspaceRoot, 'src'), { recursive: true });
  await fs.writeFile(path.join(workspaceRoot, 'src', 'app.ts'), 'export const a = 1;\n');
  await fs.writeFile(path.join(workspaceRoot, '.env'), 'SECRET=123\n');
  await fs.writeFile(outsideFile, 'outside\n');

  const symlinkPath = path.join(workspaceRoot, 'src', 'escape-link.txt');
  await fs.symlink(outsideFile, symlinkPath);

  try {
    // Traversal outside workspace
    const traversal = evaluateToolPermission({
      mode: 'auto-edit',
      tool: 'read_file',
      workspaceRoot,
      targetPath: '../secret.txt',
    });
    assert.equal(traversal.verdict, 'deny');

    // Symlink pointing outside workspace
    const symlinkRes = checkWorkspacePathSafety(workspaceRoot, 'src/escape-link.txt');
    assert.equal(symlinkRes.safe, false);
    const symlinkPerm = evaluateToolPermission({
      mode: 'auto-edit',
      tool: 'read_file',
      workspaceRoot,
      targetPath: 'src/escape-link.txt',
    });
    assert.equal(symlinkPerm.verdict, 'deny');

    // .env requires explicit approval even in auto-edit mode
    const envPerm = evaluateToolPermission({
      mode: 'auto-edit',
      tool: 'read_file',
      workspaceRoot,
      targetPath: '.env',
    });
    assert.equal(envPerm.verdict, 'ask');

    // node_modules & .git require explicit approval
    const nmPerm = evaluateToolPermission({
      mode: 'auto-edit',
      tool: 'read_file',
      workspaceRoot,
      targetPath: 'node_modules/pkg/index.js',
    });
    assert.equal(nmPerm.verdict, 'ask');

    // Read-only denies edits & commands, allows normal reads
    assert.equal(
      evaluateToolPermission({
        mode: 'read-only',
        tool: 'read_file',
        workspaceRoot,
        targetPath: 'src/app.ts',
      }).verdict,
      'allow',
    );
    assert.equal(
      evaluateToolPermission({
        mode: 'read-only',
        tool: 'edit_file',
        workspaceRoot,
        targetPath: 'src/app.ts',
      }).verdict,
      'deny',
    );
    assert.equal(
      evaluateToolPermission({
        mode: 'read-only',
        tool: 'run_command',
        workspaceRoot,
        command: 'npm test',
      }).verdict,
      'deny',
    );

    // Ask mode allows reads automatically, asks for edits and commands
    assert.equal(
      evaluateToolPermission({
        mode: 'ask',
        tool: 'read_file',
        workspaceRoot,
        targetPath: 'src/app.ts',
      }).verdict,
      'allow',
    );
    assert.equal(
      evaluateToolPermission({
        mode: 'ask',
        tool: 'edit_file',
        workspaceRoot,
        targetPath: 'src/app.ts',
      }).verdict,
      'ask',
    );

    // Auto-edit allows edits automatically, still asks for commands
    assert.equal(
      evaluateToolPermission({
        mode: 'auto-edit',
        tool: 'edit_file',
        workspaceRoot,
        targetPath: 'src/app.ts',
      }).verdict,
      'allow',
    );
    assert.equal(
      evaluateToolPermission({
        mode: 'auto-edit',
        tool: 'run_command',
        workspaceRoot,
        command: 'npm test',
      }).verdict,
      'ask',
    );
    assert.equal(
      evaluateToolPermission({
        mode: 'auto-edit',
        tool: 'create_folder',
        workspaceRoot,
        targetPath: 'src/utils',
      }).verdict,
      'allow',
    );
    assert.equal(
      evaluateToolPermission({
        mode: 'read-only',
        tool: 'create_folder',
        workspaceRoot,
        targetPath: 'src/utils',
      }).verdict,
      'deny',
    );
  } finally {
    await fs.rm(baseDir, { recursive: true, force: true });
  }
});

test('tool-protocol parser handles native calls, fenced tool fallback, and malformed JSON', () => {
  const native = normalizeNativeToolCall({
    id: 'tc_1',
    name: 'read_file',
    arguments: '{"path":"src/index.ts","startLine":1,"endLine":50}',
  });
  assert.ok(native);
  assert.equal(native.name, 'read_file');
  assert.equal(native.arguments.path, 'src/index.ts');

  assert.equal(
    normalizeNativeToolCall({ name: 'delete_file', arguments: {} }),
    null,
  );
  assert.equal(
    normalizeNativeToolCall({ name: 'read_file', arguments: '{bad json' }),
    null,
  );

  const textReply = [
    'Let me inspect the file first.',
    '```tool',
    '{"name": "read_file", "arguments": {"path": "package.json"}}',
    '```',
    '```tool',
    '{not valid json}',
    '```',
  ].join('\n');

  const parsed = parseTextToolCalls(textReply);
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].name, 'read_file');
  assert.equal(parsed.calls[0].arguments.path, 'package.json');
  assert.equal(parsed.malformedCount, 1);

  // Structured Ollama Agent schema parses edit_file edits array and final_answer cleanly
  const agentEdit = parseStructuredAgentToolResponse(
    JSON.stringify({
      tool: 'edit_file',
      arguments: {
        path: 'src/formatter.ts',
        edits: [
          {
            search: 'return `${title}: ${clean.join(", ")}`;',
            replace: 'return clean.length > 0 ? `${title}: ${clean.join(", ")}` : `${title}: (none)`;',
          },
        ],
      },
    }),
  );
  assert.equal(agentEdit.kind, 'tool');
  if (agentEdit.kind === 'tool') {
    assert.equal(agentEdit.call.name, 'edit_file');
    assert.equal(agentEdit.call.arguments.path, 'src/formatter.ts');
    assert.equal(Array.isArray(agentEdit.call.arguments.edits), true);
  }

  const agentAnswer = parseStructuredAgentToolResponse(
    JSON.stringify({ tool: 'final_answer', arguments: { answer: 'Updated formatter cleanly.' } }),
  );
  assert.deepEqual(agentAnswer, { kind: 'answer', answer: 'Updated formatter cleanly.' });

  const agentMalformed = parseStructuredAgentToolResponse('{"tool": "edit_file", "arguments": {bad');
  assert.equal(agentMalformed.kind, 'malformed');
});

test('PermissionAuditLog persists sanitized tool call decisions', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'code-y-audit-'));
  try {
    const log = new PermissionAuditLog(path.join(tmpDir, 'audit.json'));
    await log.record({
      tool: 'run_command',
      target: 'OPENAI_API_KEY=sk-proj-secret1234567890 npm test',
      mode: 'ask',
      decision: 'approved',
      resultSizeBytes: 512,
    });
    const entries = await log.listEntries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].target.includes('sk-proj-secret1234567890'), false);
    assert.equal(entries[0].decision, 'approved');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
