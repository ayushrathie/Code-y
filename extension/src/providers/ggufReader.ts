import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface GgufTokenizerInfo {
  version: number;
  architecture?: string;
  tokenizerModel?: string;
  tokenCount?: number;
  coreTokenCount?: number;
  tokensSha256?: string;
  coreTokensSha256?: string;
}

const GGUF_MAGIC = 'GGUF';
const MAX_GGUF_HEADER_BYTES = 32 * 1024 * 1024;

/**
 * Resolves the read-only GGUF blob file for a local Ollama model tag (e.g. `qwen2.5-coder:7b`)
 * without copying or modifying `~/.ollama/models`.
 */
export async function resolveOllamaModelBlobReadOnly(
  modelTag: string,
  ollamaRoot = path.join(os.homedir(), '.ollama', 'models'),
): Promise<string | undefined> {
  const clean = modelTag.trim();
  if (!clean || !/^[A-Za-z0-9._:/-]+$/.test(clean)) {
    return undefined;
  }

  const slashParts = clean.split('/');
  const repoAndTag = slashParts[slashParts.length - 1];
  const colonIdx = repoAndTag.lastIndexOf(':');
  const modelName = colonIdx === -1 ? repoAndTag : repoAndTag.slice(0, colonIdx);
  const tag = colonIdx === -1 ? 'latest' : repoAndTag.slice(colonIdx + 1) || 'latest';

  const manifestCandidates =
    slashParts.length >= 2
      ? [path.join(ollamaRoot, 'manifests', 'registry.ollama.ai', ...slashParts.slice(0, -1), modelName, tag)]
      : [
          path.join(ollamaRoot, 'manifests', 'registry.ollama.ai', 'library', modelName, tag),
          path.join(ollamaRoot, 'manifests', 'registry.ollama.ai', modelName, tag),
        ];

  for (const manifestPath of manifestCandidates) {
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as {
        layers?: Array<{ mediaType?: string; digest?: string }>;
      };
      const modelLayer = parsed.layers?.find((l) => l.mediaType === 'application/vnd.ollama.image.model');
      const digest = modelLayer?.digest;
      if (!digest || !/^sha256:[0-9a-f]{64}$/i.test(digest)) {
        continue;
      }
      const blobName = digest.replace(':', '-');
      const blobPath = path.join(ollamaRoot, 'blobs', blobName);
      await fs.access(blobPath, fsSync.constants.R_OK);
      const isValidGguf = await hasGgufMagic(blobPath);
      if (isValidGguf) {
        return blobPath;
      }
    } catch {
      // Try next candidate
    }
  }
  return undefined;
}

async function hasGgufMagic(filePath: string): Promise<boolean> {
  const fh = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    return bytesRead === 4 && buf.toString('ascii') === GGUF_MAGIC;
  } finally {
    await fh.close();
  }
}

class BufferedFileCursor {
  private buf = Buffer.alloc(0);
  private fileOffset = 0;
  private pos = 0;
  private totalRead = 0;

  constructor(
    private readonly fh: fs.FileHandle,
    private readonly maxBytes: number,
  ) {}

  private async ensure(needed: number): Promise<void> {
    while (this.buf.length - this.pos < needed) {
      if (this.totalRead >= this.maxBytes) {
        throw new Error('GGUF header exceeded inspection limit.');
      }
      const remaining = this.buf.subarray(this.pos);
      const chunkSize = Math.min(256 * 1024, this.maxBytes - this.totalRead);
      const chunk = Buffer.allocUnsafe(chunkSize);
      const { bytesRead } = await this.fh.read(chunk, 0, chunkSize, this.fileOffset);
      if (bytesRead === 0) {
        throw new Error('Unexpected EOF while reading GGUF header.');
      }
      this.fileOffset += bytesRead;
      this.totalRead += bytesRead;
      this.buf = Buffer.concat([remaining, chunk.subarray(0, bytesRead)]);
      this.pos = 0;
    }
  }

  async readBytes(n: number): Promise<Buffer> {
    await this.ensure(n);
    const out = Buffer.from(this.buf.subarray(this.pos, this.pos + n));
    this.pos += n;
    return out;
  }

  async skip(n: number): Promise<void> {
    if (n <= 0) return;
    const avail = this.buf.length - this.pos;
    if (n <= avail) {
      this.pos += n;
      return;
    }
    const skipAhead = n - avail;
    if (this.totalRead + skipAhead > this.maxBytes) {
      throw new Error('GGUF header exceeded inspection limit.');
    }
    this.fileOffset += skipAhead;
    this.totalRead += skipAhead;
    this.buf = Buffer.alloc(0);
    this.pos = 0;
  }

  async readU32(): Promise<number> {
    await this.ensure(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  async readU64Number(): Promise<number> {
    await this.ensure(8);
    const lo = this.buf.readUInt32LE(this.pos);
    const hi = this.buf.readUInt32LE(this.pos + 4);
    this.pos += 8;
    const val = hi * 0x100000000 + lo;
    if (!Number.isSafeInteger(val)) {
      throw new Error('GGUF integer exceeds safe JS integer.');
    }
    return val;
  }

  async readString(): Promise<string> {
    const len = await this.readU64Number();
    const bytes = await this.readBytes(len);
    return bytes.toString('utf8');
  }
}

const SCALAR_SIZES: Record<number, number> = {
  0: 1, // uint8
  1: 1, // int8
  2: 2, // uint16
  3: 2, // int16
  4: 4, // uint32
  5: 4, // int32
  6: 4, // float32
  7: 1, // bool
  10: 8, // uint64
  11: 8, // int64
  12: 8, // float64
};

async function skipGgufValue(cursor: BufferedFileCursor, valueType: number): Promise<void> {
  if (valueType in SCALAR_SIZES) {
    await cursor.skip(SCALAR_SIZES[valueType]);
    return;
  }
  if (valueType === 8) {
    const len = await cursor.readU64Number();
    await cursor.skip(len);
    return;
  }
  if (valueType === 9) {
    const elemType = await cursor.readU32();
    const count = await cursor.readU64Number();
    if (elemType in SCALAR_SIZES) {
      await cursor.skip(count * SCALAR_SIZES[elemType]);
      return;
    }
    for (let i = 0; i < count; i++) {
      await skipGgufValue(cursor, elemType);
    }
    return;
  }
  throw new Error(`Unsupported GGUF metadata value type: ${valueType}`);
}

/**
 * Reads architecture and tokenizer metadata from a GGUF file in strict read-only mode.
 */
export async function readGgufHeaderInfo(filePath: string): Promise<GgufTokenizerInfo> {
  const fh = await fs.open(filePath, 'r');
  try {
    const cursor = new BufferedFileCursor(fh, MAX_GGUF_HEADER_BYTES);
    const magic = (await cursor.readBytes(4)).toString('ascii');
    if (magic !== GGUF_MAGIC) {
      throw new Error(`Not a valid GGUF file: ${filePath}`);
    }
    const version = await cursor.readU32();
    if (version < 2 || version > 3) {
      throw new Error(`Unsupported GGUF version ${version}`);
    }
    await cursor.readU64Number(); // tensor_count
    const kvCount = await cursor.readU64Number();

    const info: GgufTokenizerInfo = { version };
    for (let i = 0; i < kvCount; i++) {
      const key = await cursor.readString();
      const valType = await cursor.readU32();

      if (key === 'general.architecture' && valType === 8) {
        info.architecture = await cursor.readString();
      } else if (key === 'tokenizer.ggml.model' && valType === 8) {
        info.tokenizerModel = await cursor.readString();
      } else if (key === 'tokenizer.ggml.tokens' && valType === 9) {
        const elemType = await cursor.readU32();
        const count = await cursor.readU64Number();
        if (elemType !== 8) {
          throw new Error('Unexpected non-string type for tokenizer.ggml.tokens');
        }
        info.tokenCount = count;
        const tokenBufs: Buffer[] = [];
        const hasher = crypto.createHash('sha256');
        let lastNonPadIdx = -1;
        for (let t = 0; t < count; t++) {
          const len = await cursor.readU64Number();
          const tokBytes = await cursor.readBytes(len);
          tokenBufs.push(tokBytes);
          hasher.update(tokBytes);
          hasher.update('\0');
          const text = tokBytes.toString('utf8');
          if (text.length > 0 && !/^(?:\[PAD\d*\]|<\|dummy_\d+\|>)$/.test(text)) {
            lastNonPadIdx = t;
          }
        }
        info.tokensSha256 = hasher.digest('hex');
        info.coreTokenCount = lastNonPadIdx + 1;
        const coreHasher = crypto.createHash('sha256');
        for (let t = 0; t <= lastNonPadIdx; t++) {
          coreHasher.update(tokenBufs[t]);
          coreHasher.update('\0');
        }
        info.coreTokensSha256 = coreHasher.digest('hex');
      } else {
        await skipGgufValue(cursor, valType);
      }

      if (info.architecture && info.tokenizerModel && info.tokensSha256) {
        break;
      }
    }
    return info;
  } finally {
    await fh.close();
  }
}

/**
 * Verifies that a candidate draft GGUF shares architecture and exact vocabulary with the target GGUF.
 */
export async function verifyDraftTokenizerMatch(
  mainGgufPath: string,
  draftGgufPath: string,
): Promise<{ compatible: boolean; reason?: string; main: GgufTokenizerInfo; draft: GgufTokenizerInfo }> {
  const [main, draft] = await Promise.all([
    readGgufHeaderInfo(mainGgufPath),
    readGgufHeaderInfo(draftGgufPath),
  ]);

  if (!main.tokenizerModel || !draft.tokenizerModel) {
    return { compatible: false, reason: 'Missing tokenizer.ggml.model metadata.', main, draft };
  }
  if (main.architecture !== draft.architecture) {
    return {
      compatible: false,
      reason: `Architecture mismatch: ${main.architecture ?? 'unknown'} vs ${draft.architecture ?? 'unknown'}.`,
      main,
      draft,
    };
  }
  if (main.tokenizerModel !== draft.tokenizerModel) {
    return {
      compatible: false,
      reason: `Tokenizer model mismatch: ${main.tokenizerModel} vs ${draft.tokenizerModel}.`,
      main,
      draft,
    };
  }
  if (main.tokenCount === draft.tokenCount && main.tokensSha256 === draft.tokensSha256) {
    return { compatible: true, main, draft };
  }
  if (
    main.coreTokenCount !== undefined &&
    main.coreTokenCount === draft.coreTokenCount &&
    main.coreTokensSha256 === draft.coreTokensSha256
  ) {
    return { compatible: true, main, draft };
  }
  return {
    compatible: false,
    reason: `Vocabulary mismatch: main=${main.coreTokenCount ?? main.tokenCount ?? 0} core tokens vs draft=${draft.coreTokenCount ?? draft.tokenCount ?? 0} core tokens.`,
    main,
    draft,
  };
}
