export class StreamTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StreamTimeoutError';
  }
}

export function isAbortLikeError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}

/**
 * Runs an async fetch factory with an independent connection timeout linked to an optional
 * external AbortSignal so user cancellation stays separate from timeout expiry.
 */
export async function fetchWithTimeout(
  fn: (combinedSignal: AbortSignal) => Promise<Response>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  if (externalSignal?.aborted) {
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;

  try {
    return await fn(controller.signal);
  } catch (err) {
    if (timedOut && !externalSignal?.aborted) {
      const secs = Math.max(1, Math.round(timeoutMs / 1000));
      const detail =
        timeoutMs >= 30_000
          ? 'waiting for model load/response.'
          : 'waiting to connect.';
      throw new StreamTimeoutError(`Request timed out after ${secs}s ${detail}`);
    }
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Reads the next chunk from a ReadableStreamDefaultReader with a per-read watchdog timeout
 * and immediate AbortSignal support.
 */
type StreamReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

export async function readChunkWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number,
  label: string,
  externalSignal?: AbortSignal,
): Promise<StreamReadResult> {
  if (externalSignal?.aborted) {
    void reader.cancel().catch(() => {});
    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  return new Promise<StreamReadResult>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      externalSignal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void reader.cancel().catch(() => {});
      const abortErr = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    externalSignal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void reader.cancel().catch(() => {});
        reject(new StreamTimeoutError(`Timed out waiting for ${label} (${Math.max(1, Math.round(timeoutMs / 1000))}s without stream data).`));
      }, timeoutMs);
    }

    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}
