export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  tool_calls?: Array<{
    id?: string;
    type?: 'function';
    function: {
      name: string;
      arguments: string | Record<string, unknown>;
    };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: {
      type: 'object';
      properties: Record<string, unknown>;
      required?: string[];
    };
  };
}

export interface ModelInfo {
  id: string;
  name: string;
  providerId: string;
  sizeBytes?: number;
}

export interface StreamOptions {
  model: string;
  numCtx?: number;
  numPredict?: number;
  keepAlive?: string;
  temperature?: number;
  think?: boolean;
  format?: Record<string, unknown> | 'json';
  tools?: ToolDefinition[];
  cacheKey?: string;
  signal?: AbortSignal;
  connectTimeoutMs?: number;
  firstTokenTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export type StreamErrorCode =
  | 'UNREACHABLE'
  | 'AUTH'
  | 'ABORTED'
  | 'RATE_LIMIT'
  | 'TIMEOUT'
  | 'API_ERROR';

export type StreamEvent =
  | { type: 'loading'; model: string }
  | { type: 'thinking'; text: string }
  | { type: 'delta'; text: string }
  | { type: 'tool_calls'; calls: ToolCall[] }
  | {
      type: 'done';
      doneReason?: string;
      promptTokens?: number;
      completionTokens?: number;
      cachedTokens?: number;
      tokensPerSec?: number;
      ttftMs?: number;
      latencyMs?: number;
    }
  | { type: 'error'; message: string; code: StreamErrorCode };

export interface ComputeProvider {
  readonly id: string;
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  stream(messages: ChatMessage[], opts: StreamOptions): AsyncIterable<StreamEvent>;
}
