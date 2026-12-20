import { ImapFlow } from 'imapflow';
import { simpleParser, AddressObject } from 'mailparser';
import { AppConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { AuditLogger } from '../security/logger.js';
import { redactString } from '../security/redactor.js';
import { normalizeMessageId } from './threading.js';

export interface ParsedImapEmail {
  uid: number;
  folder: string;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  fromEmail: string;
  fromName: string;
  toEmails: string[];
  ccEmails: string[];
  subject: string;
  textBody: string;
  htmlBody: string;
  headers: Record<string, string>;
  dateIso: string;
  isRead: boolean;
}

export class ImapAuthError extends Error {
  public readonly code = 'IMAP_AUTH_FAILED';
  constructor(message: string) {
    super(redactString(message));
    this.name = 'ImapAuthError';
  }
}

export interface ImapServiceOptions {
  retryBaseDelayMs?: number;
  tlsRejectUnauthorized?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isImapAuthFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { authenticationFailed?: boolean; responseStatus?: string; message?: string };
  if (e.authenticationFailed) return true;
  if (e.message && /authentication failed|invalid credentials|login failed|auth/i.test(e.message)) return true;
  return false;
}

function extractAddresses(addrObj: AddressObject | AddressObject[] | undefined): Array<{ email: string; name: string }> {
  if (!addrObj) return [];
  const list = Array.isArray(addrObj) ? addrObj : [addrObj];
  const out: Array<{ email: string; name: string }> = [];
  for (const item of list) {
    for (const v of item.value ?? []) {
      if (v.address) {
        out.push({ email: v.address.toLowerCase().trim(), name: (v.name ?? '').trim() });
      }
    }
  }
  return out;
}

export class ImapService {
  private readonly retryBaseDelayMs: number;
  private readonly tlsRejectUnauthorized: boolean;

  constructor(
    private readonly config: AppConfig,
    private readonly secrets: SecretsManager,
    private readonly logger: AuditLogger,
    options: ImapServiceOptions = {}
  ) {
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1500;
    this.tlsRejectUnauthorized = options.tlsRejectUnauthorized ?? true;
  }

  private createClient(): ImapFlow {
    const password = this.secrets.getEmailPassword();
    return new ImapFlow({
      host: this.config.IMAP_HOST,
      port: this.config.IMAP_PORT,
      secure: this.config.IMAP_SECURE,
      auth: {
        user: this.config.EMAIL_ADDRESS,
        pass: password,
      },
      logger: false, // Never let library logger dump raw auth or mailbox content to stdout
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
      tls: {
        rejectUnauthorized: this.tlsRejectUnauthorized,
        minVersion: 'TLSv1.2',
      },
    });
  }

  /**
   * Executes an IMAP operation with automatic reconnection and exponential backoff on transient failures.
   */
  public async withConnection<T>(operationName: string, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const maxAttempts = this.config.MAX_IMAP_RETRIES;
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const client = this.createClient();
      // Attach error listener so Node does not throw unhandled 'error' events on sudden socket drops
      client.on('error', (sockErr: Error) => {
        this.logger.log({
          category: 'imap',
          action: `${operationName}_socket`,
          status: 'warning',
          message: `IMAP socket error: ${redactString(sockErr.message)}`,
        });
      });

      try {
        await client.connect();
        const result = await fn(client);
        try {
          await client.logout();
        } catch {
          client.close();
        }
        return result;
      } catch (err) {
        lastErr = err;
        try {
          client.close();
        } catch {
          // ignore close errors
        }

        const safeErr = redactString(err instanceof Error ? err.message : String(err));
        if (isImapAuthFailure(err)) {
          this.logger.log({
            category: 'imap',
            action: operationName,
            status: 'failure',
            message: `IMAP authentication failed (non-retryable): ${safeErr}`,
            errorCode: 'IMAP_AUTH_FAILED',
            details: { attempt },
          });
          throw new ImapAuthError(`IMAP authentication failed: ${safeErr}`);
        }

        const isLast = attempt >= maxAttempts;
        this.logger.log({
          category: 'imap',
          action: operationName,
          status: isLast ? 'failure' : 'warning',
          message: isLast
            ? `IMAP ${operationName} failed after ${attempt} attempts: ${safeErr}`
            : `IMAP ${operationName} failed on attempt ${attempt}/${maxAttempts}; reconnecting: ${safeErr}`,
          errorCode: 'IMAP_CONNECTION_ERROR',
          details: { attempt, maxAttempts },
        });

        if (!isLast) {
          const delay = this.retryBaseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250);
          await sleep(delay);
        }
      }
    }

    const msg = redactString(lastErr instanceof Error ? lastErr.message : String(lastErr));
    throw new Error(`IMAP ${operationName} failed after ${maxAttempts} attempts: ${msg}`);
  }

  public async verifyConnection(): Promise<{
    ok: boolean;
    latencyMs: number;
    mailboxes?: string[];
    inboxMessages?: number;
    error?: string;
  }> {
    const start = Date.now();
    try {
      const result = await this.withConnection('verify_auth', async (client) => {
        const list = await client.list();
        const mailboxes = list.map((m) => m.path);
        const status = await client.status('INBOX', { messages: true, uidNext: true });
        return { mailboxes, inboxMessages: status.messages ?? 0 };
      });
      const latencyMs = Date.now() - start;
      this.logger.log({
        category: 'imap',
        action: 'verify_auth',
        status: 'success',
        message: `IMAP SSL/TLS authentication verified for ${this.config.EMAIL_ADDRESS} (${result.inboxMessages} messages in INBOX)`,
        details: { mailboxes: result.mailboxes, inboxMessages: result.inboxMessages },
        durationMs: latencyMs,
      });
      return { ok: true, latencyMs, ...result };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      return { ok: false, latencyMs, error: safeErr };
    }
  }

  public async fetchNewMessages(params: {
    folder?: string;
    sinceUid?: number;
    maxCount?: number;
  }): Promise<{ messages: ParsedImapEmail[]; highestUid: number; uidValidity: string | null }> {
    const folder = params.folder ?? 'INBOX';
    const sinceUid = params.sinceUid ?? 0;
    const maxCount = params.maxCount ?? 50;

    return this.withConnection('fetch_messages', async (client) => {
      const lock = await client.getMailboxLock(folder);
      try {
        const mailbox = client.mailbox;
        const uidValidity = mailbox && typeof mailbox !== 'boolean' && mailbox.uidValidity
          ? String(mailbox.uidValidity)
          : null;
        const totalExists = mailbox && typeof mailbox !== 'boolean' ? mailbox.exists : 0;

        if (totalExists === 0) {
          return { messages: [], highestUid: sinceUid, uidValidity };
        }

        const uidList = await client.search(
          sinceUid > 0 ? { uid: `${sinceUid + 1}:*` } : { all: true },
          { uid: true }
        );
        const candidateUids = (uidList || [])
          .filter((uid) => uid > sinceUid)
          .sort((a, b) => a - b)
          .slice(-maxCount);

        if (candidateUids.length === 0) {
          return { messages: [], highestUid: sinceUid, uidValidity };
        }

        const parsedMessages: ParsedImapEmail[] = [];
        let highestUid = sinceUid;

        const range = candidateUids.join(',');
        for await (const msg of client.fetch(range, { uid: true, flags: true, source: true, internalDate: true }, { uid: true })) {
          if (msg.uid > highestUid) highestUid = msg.uid;
          if (!msg.source) continue;

          const parsed = await simpleParser(msg.source);
          const fromList = extractAddresses(parsed.from);
          const toList = extractAddresses(parsed.to);
          const ccList = extractAddresses(parsed.cc);

          const headers: Record<string, string> = {};
          for (const [k, v] of parsed.headers.entries()) {
            // Never persist raw authentication-like headers if any strange header exists
            if (/authorization|cookie|x-api-key/i.test(k)) continue;
            headers[k] = typeof v === 'string' ? v : JSON.stringify(v);
          }

          const refs = parsed.references
            ? Array.isArray(parsed.references)
              ? parsed.references
              : [parsed.references]
            : [];

          const dateVal = parsed.date ?? (msg.internalDate instanceof Date ? msg.internalDate : new Date());

          parsedMessages.push({
            uid: msg.uid,
            folder,
            messageId: normalizeMessageId(parsed.messageId),
            inReplyTo: normalizeMessageId(parsed.inReplyTo),
            references: refs.map((r) => normalizeMessageId(r)).filter((x): x is string => Boolean(x)),
            fromEmail: fromList[0]?.email ?? 'unknown@unknown.invalid',
            fromName: fromList[0]?.name ?? '',
            toEmails: toList.map((t) => t.email),
            ccEmails: ccList.map((c) => c.email),
            subject: parsed.subject?.trim() || '(No Subject)',
            textBody: (parsed.text ?? '').trim(),
            htmlBody: typeof parsed.html === 'string' ? parsed.html : '',
            headers,
            dateIso: dateVal.toISOString(),
            isRead: msg.flags ? msg.flags.has('\\Seen') : false,
          });
        }

        return { messages: parsedMessages, highestUid, uidValidity };
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Appends a sent RFC 5322 message to cPanel's IMAP Sent folder so Webmail stays in sync.
   */
  public async appendToSentFolder(rawMime: Buffer): Promise<{ appended: boolean; folder?: string }> {
    try {
      const folderUsed = await this.withConnection('append_sent', async (client) => {
        const mailboxes = await client.list();
        const paths = mailboxes.map((m) => m.path);
        const target =
          paths.find((p) => p === this.config.IMAP_SENT_FOLDER) ||
          mailboxes.find((m) => m.specialUse === '\\Sent')?.path ||
          paths.find((p) => /^(INBOX\.)?Sent(\sItems)?$/i.test(p));

        if (!target) return null;
        await client.append(target, rawMime, ['\\Seen']);
        return target;
      });

      if (folderUsed) {
        this.logger.log({
          category: 'imap',
          action: 'append_sent',
          status: 'success',
          message: `Archived sent message to IMAP folder "${folderUsed}"`,
        });
        return { appended: true, folder: folderUsed };
      }
      return { appended: false };
    } catch (err) {
      this.logger.log({
        category: 'imap',
        action: 'append_sent',
        status: 'warning',
        message: `Could not append sent copy to IMAP Sent folder: ${redactString(err instanceof Error ? err.message : String(err))}`,
      });
      return { appended: false };
    }
  }

  /**
   * Appends a Gemini-generated draft directly to cPanel Webmail's IMAP Drafts folder
   * (e.g. INBOX.Drafts) with the \Draft flag so it is visible in both Webmail and the Dashboard.
   */
  public async appendToDraftsFolder(rawMime: Buffer): Promise<{ appended: boolean; folder?: string }> {
    try {
      const folderUsed = await this.withConnection('append_draft', async (client) => {
        const mailboxes = await client.list();
        const paths = mailboxes.map((m) => m.path);
        const target =
          mailboxes.find((m) => m.specialUse === '\\Drafts')?.path ||
          paths.find((p) => /^(INBOX\.)?Drafts$/i.test(p));

        if (!target) return null;
        await client.append(target, rawMime, ['\\Draft', '\\Seen']);
        return target;
      });

      if (folderUsed) {
        this.logger.log({
          category: 'imap',
          action: 'append_draft',
          status: 'success',
          message: `Synced draft to cPanel IMAP folder "${folderUsed}"`,
        });
        return { appended: true, folder: folderUsed };
      }
      return { appended: false };
    } catch (err) {
      this.logger.log({
        category: 'imap',
        action: 'append_draft',
        status: 'warning',
        message: `Could not sync draft to cPanel IMAP Drafts folder: ${redactString(err instanceof Error ? err.message : String(err))}`,
      });
      return { appended: false };
    }
  }

  /**
   * Appends a batch of RFC 5322 drafts to cPanel INBOX.Drafts over a SINGLE authenticated IMAP session
   * (avoids opening hundreds of separate connections and respects server connection limits).
   */
  public async appendBatchToDraftsFolder(
    rawMimes: Buffer[]
  ): Promise<{ appendedCount: number; failedCount: number; folder?: string }> {
    if (rawMimes.length === 0) return { appendedCount: 0, failedCount: 0 };
    let appendedCount = 0;
    let failedCount = 0;
    let folderUsed: string | undefined;

    try {
      await this.withConnection('append_draft_batch', async (client) => {
        const mailboxes = await client.list();
        const paths = mailboxes.map((m) => m.path);
        const target =
          mailboxes.find((m) => m.specialUse === '\\Drafts')?.path ||
          paths.find((p) => /^(INBOX\.)?Drafts$/i.test(p));

        if (!target) return;
        folderUsed = target;

        for (const raw of rawMimes) {
          try {
            await client.append(target, raw, ['\\Draft', '\\Seen']);
            appendedCount++;
          } catch {
            failedCount++;
          }
        }
      });

      this.logger.log({
        category: 'imap',
        action: 'append_draft_batch',
        status: failedCount === 0 ? 'success' : 'warning',
        message: `Batch synced ${appendedCount}/${rawMimes.length} drafts to cPanel "${folderUsed ?? 'INBOX.Drafts'}" (${failedCount} failed)`,
      });
    } catch (err) {
      this.logger.log({
        category: 'imap',
        action: 'append_draft_batch',
        status: 'warning',
        message: `Batch cPanel Drafts sync interrupted after ${appendedCount} drafts: ${redactString(err instanceof Error ? err.message : String(err))}`,
      });
    }
    return { appendedCount, failedCount, folder: folderUsed };
  }

  /**
   * Scans cPanel's IMAP Sent folder envelopes to build a set of recipient emails
   * already contacted historically (including emails sent directly from Webmail).
   */
  public async listSentRecipientEmails(): Promise<Set<string>> {
    const recipients = new Set<string>();
    try {
      await this.withConnection('scan_sent_recipients', async (client) => {
        const mailboxes = await client.list();
        const paths = mailboxes.map((m) => m.path);
        const target =
          paths.find((p) => p === this.config.IMAP_SENT_FOLDER) ||
          mailboxes.find((m) => m.specialUse === '\\Sent')?.path ||
          paths.find((p) => /^(INBOX\.)?Sent(\sItems)?$/i.test(p));

        if (!target) return;
        const lock = await client.getMailboxLock(target);
        try {
          const mailbox = client.mailbox;
          const exists = mailbox && typeof mailbox !== 'boolean' ? mailbox.exists : 0;
          if (exists === 0) return;

          for await (const msg of client.fetch('1:*', { envelope: true })) {
            const env = msg.envelope;
            if (!env) continue;
            for (const addr of [...(env.to ?? []), ...(env.cc ?? [])]) {
              if (addr.address) {
                recipients.add(addr.address.toLowerCase().trim());
              }
            }
          }
        } finally {
          lock.release();
        }
      });

      this.logger.log({
        category: 'imap',
        action: 'scan_sent_recipients',
        status: 'success',
        message: `Scanned IMAP Sent folder: found ${recipients.size} historically contacted recipient(s)`,
      });
    } catch (err) {
      this.logger.log({
        category: 'imap',
        action: 'scan_sent_recipients',
        status: 'warning',
        message: `Could not scan IMAP Sent folder history: ${redactString(err instanceof Error ? err.message : String(err))}`,
      });
    }
    return recipients;
  }
}
