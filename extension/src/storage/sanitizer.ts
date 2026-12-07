const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-(?:ant-|or-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:gsk|xai|ghp|gho|ghu|ghs|glpat)_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|auth)[A-Za-z0-9_]*)\s*[:=]\s*["']?([^\s"']{6,})["']?/gi,
];

/**
 * Strips API keys, tokens, passwords, and private key blocks before persisting or injecting text.
 */
export function stripSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (full, keyName) => {
      if (typeof keyName === 'string' && /^[A-Za-z0-9_]+$/.test(keyName)) {
        return `${keyName}=[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

/**
 * Normalizes a journal line into a single sanitized line of at most maxWords words.
 */
export function sanitizeJournalLine(input: string, maxWords = 25): string {
  const cleaned = stripSecrets(input)
    .replace(/[\r\n]+/g, ' ')
    .replace(/^["'`\-\s*]+|["'`\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return 'Completed coding task.';
  }

  const words = cleaned.split(' ');
  if (words.length <= maxWords) {
    return words.join(' ');
  }
  return words.slice(0, maxWords).join(' ');
}

export interface RedactionResult {
  redacted: string;
  table: Map<string, string>;
  redactedCount: number;
}

const KEYED_SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|password|passwd|auth)[A-Za-z0-9_]*\s*[:=]\s*["']?)([^\s"'`,;)}\]]{6,})(["']?)/gi;

const TOKEN_ONLY_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-(?:ant-|or-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:gsk|xai|ghp|gho|ghu|ghs|glpat)_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
];

/**
 * Redacts secrets into deterministic reversible placeholders (`[REDACTED_SECRET_N]`)
 * while keeping line structure/quotes intact so surrounding edits can still apply safely.
 */
export function stripSecretsWithMap(
  input: string,
  sharedTable: Map<string, string> = new Map<string, string>(),
): RedactionResult {
  const reverse = new Map<string, string>();
  let nextIndex = sharedTable.size + 1;
  for (const [placeholder, secret] of sharedTable.entries()) {
    reverse.set(secret, placeholder);
  }

  const tokenFor = (secret: string): string => {
    const existing = reverse.get(secret);
    if (existing) {
      return existing;
    }
    let placeholder = `[REDACTED_SECRET_${nextIndex++}]`;
    while (sharedTable.has(placeholder)) {
      placeholder = `[REDACTED_SECRET_${nextIndex++}]`;
    }
    sharedTable.set(placeholder, secret);
    reverse.set(secret, placeholder);
    return placeholder;
  };

  let out = input;
  let redactedCount = 0;

  for (const pattern of TOKEN_ONLY_PATTERNS) {
    out = out.replace(pattern, (full) => {
      if (/^\[REDACTED_SECRET_\d+\]$/.test(full)) {
        return full;
      }
      redactedCount++;
      if (/^Bearer\s+/i.test(full)) {
        const prefix = full.slice(0, full.length - full.replace(/^Bearer\s+/i, '').length);
        const secret = full.slice(prefix.length);
        return `${prefix}${tokenFor(secret)}`;
      }
      return tokenFor(full);
    });
  }

  out = out.replace(KEYED_SECRET_ASSIGN_RE, (full, lhs: string, secret: string, rhs: string) => {
    if (secret.startsWith('[REDACTED')) {
      return full;
    }
    redactedCount++;
    return `${lhs}${tokenFor(secret)}${rhs}`;
  });

  return {
    redacted: out,
    table: sharedTable,
    redactedCount,
  };
}

/**
 * Maps reversible secret placeholders back onto an edit block ONLY if every
 * line containing a secret or placeholder stays completely intact; refuses edits
 * that alter, delete, or forge secret lines.
 */
export function restoreRedactedInEditBlock(
  block: { search: string; replace: string },
  secretTable: Map<string, string>,
  originalDocumentText: string,
): { ok: true; search: string; replace: string } | { ok: false; reason: string } {
  const unmappedPlaceholderRe = /\[REDACTED(?:_SECRET_(\d+))?\]/g;

  const inspectUnmapped = (text: string): string | undefined => {
    unmappedPlaceholderRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = unmappedPlaceholderRe.exec(text)) !== null) {
      if (!secretTable.has(m[0])) {
        return m[0];
      }
    }
    return undefined;
  };

  const badInSearch = inspectUnmapped(block.search);
  const badInReplace = inspectUnmapped(block.replace);
  if (badInSearch || badInReplace) {
    return {
      ok: false,
      reason: `Refused edit referencing unmapped redacted token ${badInSearch ?? badInReplace}. Edit secret lines manually.`,
    };
  }

  const replaceTokens = (text: string): string => {
    let resolved = text;
    for (const [placeholder, secret] of secretTable.entries()) {
      if (resolved.includes(placeholder)) {
        resolved = resolved.split(placeholder).join(secret);
      }
    }
    return resolved;
  };

  const resolvedSearch = replaceTokens(block.search);
  const resolvedReplace = replaceTokens(block.replace);

  // Extract all known secrets plus any secret-bearing lines in the original document
  const knownSecrets = Array.from(secretTable.values()).filter((s) => s.length >= 6);
  const docRedacted = stripSecretsWithMap(originalDocumentText);
  for (const val of docRedacted.table.values()) {
    if (!knownSecrets.includes(val)) {
      knownSecrets.push(val);
    }
  }

  if (knownSecrets.length === 0) {
    return { ok: true, search: resolvedSearch, replace: resolvedReplace };
  }

  const secretLinesIn = (text: string): string[] =>
    text
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => knownSecrets.some((sec) => line.includes(sec)));

  const beforeSecretLines = secretLinesIn(resolvedSearch);
  const afterSecretLines = secretLinesIn(resolvedReplace);

  // Also check if the raw original lines matched in the document hold secrets not even in search
  if (beforeSecretLines.length !== afterSecretLines.length) {
    return {
      ok: false,
      reason:
        'Refused edit because it adds or removes a redacted secret line. Edit secret lines manually.',
    };
  }

  for (let i = 0; i < beforeSecretLines.length; i++) {
    if (beforeSecretLines[i] !== afterSecretLines[i]) {
      return {
        ok: false,
        reason:
          'Refused edit because it modifies a redacted secret line. Edit secret lines manually.',
      };
    }
  }

  return {
    ok: true,
    search: resolvedSearch,
    replace: resolvedReplace,
  };
}
