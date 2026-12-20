import crypto from 'node:crypto';
import { CrmRepository } from '../db/repository.js';
import { normalizeSubject } from './threading.js';

export class DuplicateEmailError extends Error {
  public readonly code: 'DUPLICATE_IDEMPOTENCY_KEY' | 'DUPLICATE_CONTENT_WINDOW';
  public readonly existingMessageId: string;
  public readonly existingSentAt: string;

  constructor(
    code: 'DUPLICATE_IDEMPOTENCY_KEY' | 'DUPLICATE_CONTENT_WINDOW',
    message: string,
    existingMessageId: string,
    existingSentAt: string
  ) {
    super(message);
    this.name = 'DuplicateEmailError';
    this.code = code;
    this.existingMessageId = existingMessageId;
    this.existingSentAt = existingSentAt;
  }
}

export function normalizeRecipient(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Computes a deterministic SHA-256 content fingerprint for duplicate prevention.
 */
export function computeContentHash(params: {
  toEmail: string;
  subject: string;
  textBody: string;
}): string {
  const canonical = [
    normalizeRecipient(params.toEmail),
    normalizeSubject(params.subject),
    params.textBody.replace(/\s+/g, ' ').trim().toLowerCase(),
  ].join('\n---\n');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function createIdempotencyKey(prefix = 'draft'): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(10).toString('hex')}`;
}

export class DuplicateGuard {
  constructor(
    private readonly repo: CrmRepository,
    private readonly dedupWindowHours: number
  ) {}

  /**
   * Verifies that neither the idempotency key nor an identical recipient+subject+body
   * email was already transmitted within the protection window.
   */
  public assertNotDuplicate(params: {
    idempotencyKey: string;
    toEmail: string;
    contentHash: string;
    allowOverride?: boolean;
  }): void {
    // 1. Hard idempotency check (never bypassed)
    const byKey = this.repo.findSendByIdempotencyKey(params.idempotencyKey);
    if (byKey) {
      throw new DuplicateEmailError(
        'DUPLICATE_IDEMPOTENCY_KEY',
        `Duplicate send prevented: idempotency key already transmitted (${byKey.smtp_message_id} at ${byKey.sent_at}).`,
        byKey.smtp_message_id,
        byKey.sent_at
      );
    }

    // 2. Content + Recipient cooldown check
    if (!params.allowOverride) {
      const byContent = this.repo.findRecentDuplicateSend(
        normalizeRecipient(params.toEmail),
        params.contentHash,
        this.dedupWindowHours
      );
      if (byContent) {
        throw new DuplicateEmailError(
          'DUPLICATE_CONTENT_WINDOW',
          `Duplicate email prevented: identical email to ${normalizeRecipient(params.toEmail)} was already sent within the last ${this.dedupWindowHours}h (${byContent.smtp_message_id} at ${byContent.sent_at}).`,
          byContent.smtp_message_id,
          byContent.sent_at
        );
      }
    }
  }

  public recordSent(params: {
    idempotencyKey: string;
    toEmail: string;
    contentHash: string;
    threadId?: number | null;
    draftId?: number | null;
    smtpMessageId: string;
  }): void {
    this.repo.recordSentDedup({
      idempotency_key: params.idempotencyKey,
      recipient_normalized: normalizeRecipient(params.toEmail),
      content_hash: params.contentHash,
      thread_id: params.threadId ?? null,
      draft_id: params.draftId ?? null,
      smtp_message_id: params.smtpMessageId,
    });
  }
}
