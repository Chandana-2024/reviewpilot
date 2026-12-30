export interface SourceRedactionResult {
  redactedSource: string;
  redactedCount: number;
}

const PEM_BLOCK_REGEX =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const TOKEN_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  replacement: string;
}> = [
  { pattern: /\bgsk_[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED_SECRET]" },
  {
    pattern: /\b(?:ghs|ghp|gho|ghu|ghr)_[A-Za-z0-9_]{8,}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_SECRET]" },
  {
    pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replacement: "[REDACTED_SECRET]"
  },
  {
    pattern: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
    replacement: "Bearer [REDACTED_SECRET]"
  }
];

const CONNECTION_URI_SECRET_REGEX =
  /\b(postgresql|postgres|mysql|mongodb(?:\+srv)?|redis|rediss|amqp):\/\/([^:\s/@"']+):([^@\s"']+)@/gi;

const CREDENTIAL_ASSIGNMENT_REGEX =
  /(\b(?:api[_-]?key|secret|password|passwd|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret)\b\s*[:=]\s*)(['"`])((?:(?!\2)[^\\\r\n]|\\.){8,})\2/gi;

/**
 * Redact likely secrets, private keys, tokens, and embedded URL credentials before
 * sending source code to external LLM providers while preserving line structure
 * and never mutating the caller's original source string.
 */
export function redactSourceSecretsForAi(
  sourceCode: string
): SourceRedactionResult {
  let redactedCount = 0;

  // 1. Redact PEM private key blocks while preserving newline count so line numbers stay aligned.
  let redacted = sourceCode.replace(PEM_BLOCK_REGEX, (block) => {
    redactedCount += 1;
    const blockLines = block.split(/\r?\n/);
    if (blockLines.length <= 1) {
      return "[REDACTED_PRIVATE_KEY]";
    }
    return blockLines
      .map((_, idx) => {
        if (idx === 0) return "-----BEGIN PRIVATE KEY-----[REDACTED]";
        if (idx === blockLines.length - 1) return "-----END PRIVATE KEY-----";
        return "[REDACTED_PRIVATE_KEY_LINE]";
      })
      .join("\n");
  });

  // 2. Redact known provider token prefixes.
  for (const { pattern, replacement } of TOKEN_PATTERNS) {
    pattern.lastIndex = 0;
    redacted = redacted.replace(pattern, () => {
      redactedCount += 1;
      return replacement;
    });
  }

  // 3. Redact embedded username:password credentials in connection strings.
  CONNECTION_URI_SECRET_REGEX.lastIndex = 0;
  redacted = redacted.replace(
    CONNECTION_URI_SECRET_REGEX,
    (_full, scheme: string) => {
      redactedCount += 1;
      return `${scheme}://[REDACTED]:[REDACTED]@`;
    }
  );

  // 4. Redact hardcoded credential string literals without touching variable/type identifiers.
  CREDENTIAL_ASSIGNMENT_REGEX.lastIndex = 0;
  redacted = redacted.replace(
    CREDENTIAL_ASSIGNMENT_REGEX,
    (full, prefix: string, quote: string, literalValue: string) => {
      if (
        literalValue.includes("${") ||
        literalValue.includes("[REDACTED")
      ) {
        return full;
      }
      redactedCount += 1;
      return `${prefix}${quote}[REDACTED_SECRET]${quote}`;
    }
  );

  return { redactedSource: redacted, redactedCount };
}
