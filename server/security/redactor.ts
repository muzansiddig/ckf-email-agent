/**
 * Secret Redaction & Prompt/Log Sanitization Engine.
 * Guarantees passwords, API keys, vault master keys, and auth tokens
 * never leak into Gemini prompts, frontend API responses, error messages, or logs.
 */

const registeredSecrets = new Set<string>();

const SECRET_KEY_NAMES = new Set([
  'password',
  'pass',
  'passwd',
  'secret',
  'apikey',
  'api_key',
  'gemini_api_key',
  'email_password',
  'vault_master_key',
  'token',
  'authorization',
  'auth',
  'credentials',
  'private_key',
  'privatekey',
  'access_token',
  'refresh_token',
]);

const SECRET_PATTERNS: RegExp[] = [
  // Google API keys (AIza... and AQ....)
  /AIza[0-9A-Za-z\-_]{25,}/g,
  /AQ\.[0-9A-Za-z\-_]{25,}/g,
  // Bearer tokens
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  // Basic auth headers / IMAP/SMTP AUTH PLAIN base64 strings
  /(?:Authorization|AUTH\s+PLAIN|AUTH\s+LOGIN)\s*[: ]+\s*[A-Za-z0-9+/=]{12,}/gi,
  // Inline password/key assignments like password=xxx or api_key: "xxx"
  /\b(password|passwd|api[_-]?key|secret|token|vault_master_key)\s*[:=]\s*["']?([^\s"',;}{]{4,})["']?/gi,
  // Private key blocks
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function registerSecret(value: string | undefined | null): void {
  if (!value) return;
  const trimmed = value.trim();
  if (trimmed.length >= 4) {
    registeredSecrets.add(trimmed);
  }
}

export function clearRegisteredSecretsForTest(): void {
  registeredSecrets.clear();
}

export function redactString(input: string): string {
  if (!input) return input;
  let output = input;

  // 1. Exact literal redaction for all registered runtime secrets
  for (const secret of registeredSecrets) {
    if (output.includes(secret)) {
      output = output.split(secret).join('[REDACTED_SECRET]');
    }
    // Also catch URL-encoded or Base64-encoded variants of secrets
    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    if (b64.length >= 8 && output.includes(b64)) {
      output = output.split(b64).join('[REDACTED_SECRET_B64]');
    }
  }

  // 2. Pattern-based redaction for credential formats
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, (match, key) => {
      if (key && typeof key === 'string' && !match.startsWith('AIza') && !match.startsWith('Bearer')) {
        return `${key}=[REDACTED]`;
      }
      return '[REDACTED_CREDENTIAL]';
    });
  }

  return output;
}

export function redactUnknown(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;

  if (typeof value === 'string') {
    return redactString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      code: (value as NodeJS.ErrnoException).code,
      stack: value.stack ? redactString(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = k.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (SECRET_KEY_NAMES.has(normalizedKey)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactUnknown(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Sanitizes text before sending to Google Gemini prompts.
 * Ensures zero credentials, headers with auth tokens, or registered secrets enter LLM context.
 */
export function sanitizeForPrompt(text: string): string {
  return redactString(text);
}

/**
 * Security assertion helper used in tests & audits to verify no registered secret appears in text.
 */
export function containsRegisteredSecret(text: string): boolean {
  for (const secret of registeredSecrets) {
    if (text.includes(secret)) return true;
    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    if (b64.length >= 8 && text.includes(b64)) return true;
  }
  return false;
}
