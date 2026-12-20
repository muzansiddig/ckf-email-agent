import crypto from 'node:crypto';
import { CrmRepository, ThreadRow } from '../db/repository.js';

/**
 * Normalizes an email subject by stripping reply/forward prefixes and collapsing whitespace.
 */
export function normalizeSubject(subject: string): string {
  if (!subject) return '';
  let s = subject.trim();
  const prefixRegex = /^((re|fwd|fw|aw|sv|tr|antw)\s*(\[\d+\])?:\s*)+/i;
  while (prefixRegex.test(s)) {
    s = s.replace(prefixRegex, '').trim();
  }
  return s.replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Extracts angle-bracketed Message-IDs from In-Reply-To / References headers.
 */
export function parseMessageIdList(headerValue: string | string[] | null | undefined): string[] {
  if (!headerValue) return [];
  const raw = Array.isArray(headerValue) ? headerValue.join(' ') : headerValue;
  const matches = raw.match(/<[^>]+>/g);
  if (matches && matches.length > 0) {
    return Array.from(new Set(matches.map((m) => m.trim().toLowerCase())));
  }
  const single = raw.trim().toLowerCase();
  if (!single) return [];
  return [single.startsWith('<') ? single : `<${single}>`];
}

export function normalizeMessageId(messageId: string | null | undefined): string | null {
  if (!messageId) return null;
  const trimmed = messageId.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) return trimmed;
  return `<${trimmed.replace(/^<|>$/g, '')}>`;
}

/**
 * Generates a compliant RFC 5322 Message-ID under the sender's domain.
 */
export function generateMessageId(domain = 'canadakidsfestival.com'): string {
  const unique = `${Date.now()}.${crypto.randomBytes(8).toString('hex')}`;
  return `<ckf.${unique}@${domain}>`;
}

/**
 * Builds threading headers (In-Reply-To & References) for a reply on an existing thread.
 */
export function buildReplyHeaders(
  repo: CrmRepository,
  threadId: number
): { inReplyTo: string | null; references: string | null; replySubject: string } {
  const thread = repo.getThreadById(threadId);
  const messages = repo.getThreadMessages(threadId);
  const lastMsg = messages[messages.length - 1];

  const refIds: string[] = [];
  for (const msg of messages) {
    if (msg.references_header) {
      for (const id of parseMessageIdList(msg.references_header)) {
        if (!refIds.includes(id)) refIds.push(id);
      }
    }
    if (msg.message_id_header) {
      const norm = normalizeMessageId(msg.message_id_header);
      if (norm && !refIds.includes(norm)) refIds.push(norm);
    }
  }

  const inReplyTo = lastMsg?.message_id_header ? normalizeMessageId(lastMsg.message_id_header) : null;
  const references = refIds.length > 0 ? refIds.slice(-20).join(' ') : inReplyTo;

  const baseSubject = thread?.subject || lastMsg?.subject || 'Canada Kids Festival';
  const replySubject = /^re:/i.test(baseSubject.trim()) ? baseSubject.trim() : `Re: ${baseSubject.trim()}`;

  return { inReplyTo, references, replySubject };
}

export interface ThreadResolutionResult {
  thread: ThreadRow;
  isReplyToExisting: boolean;
  matchedBy: 'in_reply_to' | 'references' | 'subject_contact' | 'new_thread';
}

/**
 * Resolves an incoming or outgoing email to an existing conversation thread or creates a new one.
 * Follows RFC 5322 precedence: In-Reply-To -> References -> Normalized Subject + Contact -> New Thread.
 */
export function resolveOrCreateThread(
  repo: CrmRepository,
  params: {
    subject: string;
    messageId?: string | null;
    inReplyTo?: string | null;
    references?: string | string[] | null;
    contactId: number | null;
    organizationId: number | null;
    timestampIso: string;
    initialStatus?: string;
  }
): ThreadResolutionResult {
  const normSubject = normalizeSubject(params.subject);
  const inReplyToIds = parseMessageIdList(params.inReplyTo);
  const refIds = parseMessageIdList(params.references);

  // 1. Direct In-Reply-To match
  if (inReplyToIds.length > 0) {
    const found = repo.findThreadByMessageIds(inReplyToIds);
    if (found) {
      return { thread: found, isReplyToExisting: true, matchedBy: 'in_reply_to' };
    }
  }

  // 2. References chain match
  if (refIds.length > 0) {
    const found = repo.findThreadByMessageIds(refIds);
    if (found) {
      return { thread: found, isReplyToExisting: true, matchedBy: 'references' };
    }
  }

  // 3. Fallback: Normalized subject + same contact (for email clients that omit References)
  if (normSubject && params.contactId) {
    const found = repo.findThreadByNormalizedSubjectAndContact(normSubject, params.contactId);
    if (found) {
      return { thread: found, isReplyToExisting: true, matchedBy: 'subject_contact' };
    }
  }

  // 4. Create new thread
  const rootKey =
    refIds[0] ||
    inReplyToIds[0] ||
    normalizeMessageId(params.messageId) ||
    `thread-${crypto.randomUUID()}`;

  const thread = repo.createThread({
    thread_key: rootKey,
    subject: params.subject || '(No Subject)',
    normalized_subject: normSubject || '(no subject)',
    organization_id: params.organizationId,
    contact_id: params.contactId,
    status: params.initialStatus ?? 'needs_review',
    last_message_at: params.timestampIso,
  });

  return { thread, isReplyToExisting: false, matchedBy: 'new_thread' };
}
