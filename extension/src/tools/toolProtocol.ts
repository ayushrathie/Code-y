import { ToolCall, ToolDefinition } from '../providers/types';

export const MAX_AGENT_STEPS = 8;

export const AGENT_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read workspace file lines.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path.' },
          startLine: { type: 'integer', description: '1-based start line.' },
          endLine: { type: 'integer', description: '1-based end line.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List workspace files.',
      parameters: {
        type: 'object',
        properties: {
          glob: { type: 'string', description: 'Optional glob.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_text',
      description: 'Search text across workspace.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text to search.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace exact existing line(s) in a workspace file using search/replace edit blocks.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path.' },
          edits: {
            type: 'array',
            description: 'One or more search/replace blocks matching exact existing lines.',
            items: {
              type: 'object',
              properties: {
                filePath: { type: 'string' },
                search: { type: 'string', description: 'Exact existing lines to replace.' },
                replace: { type: 'string', description: 'Replacement lines.' },
              },
              required: ['search', 'replace'],
            },
          },
          search: { type: 'string', description: 'Optional single search block if edits is omitted.' },
          replace: { type: 'string', description: 'Optional single replacement block if edits is omitted.' },
        },
        required: ['path', 'edits'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_file',
      description: 'Create or overwrite a file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path.' },
          content: { type: 'string', description: 'File contents.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_folder',
      description: 'Create a workspace folder.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative folder path.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run command without shell (requires approval).',
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: 'Executable and arguments (no shell operators).' },
        },
        required: ['cmd'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: 'Update the visible Agent task checklist.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                status: { type: 'string', enum: ['pending', 'in_progress', 'done', 'failed', 'skipped'] },
              },
              required: ['title', 'status'],
            },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description: 'Pause and ask the user ONLY when requirements are genuinely ambiguous or a destructive decision needs confirmation. NEVER ask before read_file, list_files, or search_text.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Clear question for the user.' },
          options: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional short choices for the user.',
          },
        },
        required: ['question'],
      },
    },
  },
];

export const TEXT_TOOL_PROTOCOL_FOOTER = `
If calling a tool via text, emit one \`\`\`tool JSON block with real paths from Workspace files/list_files/search_text:
\`\`\`tool
{"name": "read_file", "arguments": {"path": "<relative/path>", "startLine": 1, "endLine": 160}}
\`\`\`
For edit_file use "edits": [{"search": "<exact lines>", "replace": "<new lines>"}] (same as Edit mode).
Tools: read_file, list_files, search_text, edit_file, create_file, create_folder, run_command, update_plan, ask_user. Never ask_user for read-only calls; reply clearly in Markdown when done.
`.trim();

export const AGENT_JSON_SCHEMA_TOOL_FOOTER = `
Respond ONLY with valid JSON: {"tool": "<tool_name>", "arguments": {...}}.
For edit_file, set arguments.path and arguments.edits = [{"search": "<exact lines>", "replace": "<new lines>"}].
Tools: read_file, list_files, search_text, edit_file, create_file, create_folder, run_command, update_plan, ask_user, final_answer.
Never ask_user for read-only calls. When done, respond with {"tool": "final_answer", "arguments": {"answer": "<concise Markdown reply>"}}.
`.trim();

export const AGENT_TOOL_CALL_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    tool: {
      type: 'string',
      enum: [
        'read_file',
        'list_files',
        'search_text',
        'edit_file',
        'create_file',
        'create_folder',
        'run_command',
        'update_plan',
        'ask_user',
        'final_answer',
      ],
    },
    arguments: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        startLine: { type: 'integer' },
        endLine: { type: 'integer' },
        glob: { type: 'string' },
        query: { type: 'string' },
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              filePath: { type: 'string' },
              search: { type: 'string' },
              replace: { type: 'string' },
            },
            required: ['search', 'replace'],
            additionalProperties: false,
          },
        },
        search: { type: 'string' },
        replace: { type: 'string' },
        content: { type: 'string' },
        cmd: { type: 'string' },
        question: { type: 'string' },
        options: { type: 'array', items: { type: 'string' } },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'done', 'failed', 'skipped'],
              },
            },
            required: ['title', 'status'],
            additionalProperties: false,
          },
        },
        answer: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  required: ['tool', 'arguments'],
  additionalProperties: false,
};

const KNOWN_TOOL_NAMES = new Set([
  'read_file',
  'list_files',
  'search_text',
  'edit_file',
  'create_file',
  'create_folder',
  'run_command',
  'update_plan',
  'ask_user',
]);

export function normalizeNativeToolCall(raw: {
  id?: string;
  name?: string;
  arguments?: unknown;
}): ToolCall | null {
  const name = (raw.name ?? '').trim();
  if (!KNOWN_TOOL_NAMES.has(name)) {
    return null;
  }

  let args: Record<string, unknown> = {};
  if (typeof raw.arguments === 'string') {
    try {
      const parsed = JSON.parse(raw.arguments) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      } else {
        return null;
      }
    } catch {
      return null;
    }
  } else if (raw.arguments && typeof raw.arguments === 'object' && !Array.isArray(raw.arguments)) {
    args = raw.arguments as Record<string, unknown>;
  }

  return {
    id: raw.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    arguments: args,
  };
}

/**
 * Parses explicit fenced ```tool blocks strictly (never executes plain ```json or arbitrary blocks).
 */
export function parseTextToolCalls(rawReply: string): {
  calls: ToolCall[];
  malformedCount: number;
} {
  const normalized = rawReply.replace(/\r\n/g, '\n');
  const fenceRegex = /```tool\s*\n([\s\S]*?)```/gi;
  const calls: ToolCall[] = [];
  let malformedCount = 0;

  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(normalized)) !== null) {
    const body = match[1].trim();
    if (!body) {
      continue;
    }

    try {
      const parsed = JSON.parse(body) as unknown;
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object') {
          malformedCount++;
          continue;
        }
        const obj = item as Record<string, unknown>;
        const name = typeof obj.name === 'string' ? obj.name : typeof obj.tool === 'string' ? obj.tool : '';
        const args = obj.arguments ?? obj.args ?? obj.input ?? {};
        const tc = normalizeNativeToolCall({ name, arguments: args });
        if (tc) {
          calls.push(tc);
        } else {
          malformedCount++;
        }
      }
    } catch {
      malformedCount++;
    }
  }

  return { calls, malformedCount };
}

export type StructuredAgentResponse =
  | { kind: 'tool'; call: ToolCall }
  | { kind: 'answer'; answer: string }
  | { kind: 'malformed'; error: string };

/**
 * Parses Ollama JSON-schema constrained Agent responses (`{"tool": ..., "arguments": {...}}`)
 * cleanly, supporting both `final_answer` completion and normalized tool invocations.
 */
export function parseStructuredAgentToolResponse(rawReply: string): StructuredAgentResponse {
  const trimmed = rawReply.trim();
  if (!trimmed.startsWith('{')) {
    return { kind: 'malformed', error: 'Response is not a JSON object.' };
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'malformed', error: 'Top-level JSON value must be an object.' };
    }
    const obj = parsed as Record<string, unknown>;
    const toolName = String(obj.tool ?? obj.name ?? '').trim();
    const rawArgs =
      obj.arguments && typeof obj.arguments === 'object' && !Array.isArray(obj.arguments)
        ? (obj.arguments as Record<string, unknown>)
        : obj.args && typeof obj.args === 'object' && !Array.isArray(obj.args)
          ? (obj.args as Record<string, unknown>)
          : obj;

    if (toolName === 'final_answer' || toolName === 'answer') {
      const answerText = String(
        rawArgs.answer ?? obj.answer ?? rawArgs.reply ?? obj.reply ?? rawArgs.message ?? obj.message ?? '',
      ).trim();
      return { kind: 'answer', answer: answerText || 'Done.' };
    }

    const tc = normalizeNativeToolCall({ name: toolName, arguments: rawArgs });
    if (!tc) {
      return { kind: 'malformed', error: `Unknown or invalid tool "${toolName}".` };
    }
    return { kind: 'tool', call: tc };
  } catch (err) {
    return {
      kind: 'malformed',
      error: err instanceof Error ? err.message : 'Invalid JSON in Agent response.',
    };
  }
}
