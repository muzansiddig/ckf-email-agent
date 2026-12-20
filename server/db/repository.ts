import { AppDatabase } from './database.js';
import type { SQLInputValue } from 'node:sqlite';

export interface OrganizationRow {
  id: number;
  name: string;
  domain: string | null;
  category: string;
  website: string | null;
  communication_status: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface ContactRow {
  id: number;
  organization_id: number | null;
  name: string;
  email: string;
  role: string;
  phone: string;
  communication_status: string;
  last_contacted_at: string | null;
  last_replied_at: string | null;
  notes: string;
  created_at: string;
  updated_at: string;
  organization_name?: string | null;
}

export interface ThreadRow {
  id: number;
  thread_key: string;
  subject: string;
  normalized_subject: string;
  organization_id: number | null;
  contact_id: number | null;
  status: string;
  priority: string;
  intent: string;
  required_action: string;
  summary: string;
  sentiment: string;
  last_message_at: string;
  message_count: number;
  unread_count: number;
  created_at: string;
  updated_at: string;
  organization_name?: string | null;
  contact_name?: string | null;
  contact_email?: string | null;
}

export interface MessageRow {
  id: number;
  thread_id: number;
  imap_uid: number | null;
  imap_folder: string | null;
  message_id_header: string | null;
  in_reply_to: string | null;
  references_header: string | null;
  direction: 'inbound' | 'outbound';
  from_email: string;
  from_name: string;
  to_emails: string;
  cc_emails: string;
  subject: string;
  text_body: string;
  html_body: string;
  headers_json: string;
  ai_classification_json: string | null;
  delivery_status: string;
  is_read: number;
  received_at: string | null;
  sent_at: string | null;
  created_at: string;
}

export interface DraftRow {
  id: number;
  thread_id: number | null;
  contact_id: number | null;
  organization_id: number | null;
  draft_type: 'reply' | 'outbound' | 'followup';
  to_email: string;
  cc_emails: string;
  subject: string;
  text_body: string;
  html_body: string;
  in_reply_to: string | null;
  references_header: string | null;
  ai_reasoning: string;
  approval_status: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'sending' | 'sent' | 'failed';
  idempotency_key: string;
  content_hash: string;
  approved_by: string | null;
  approved_at: string | null;
  rejection_reason: string | null;
  sent_message_id: string | null;
  smtp_response: string | null;
  error_message: string | null;
  retry_count: number;
  schedule_followup_days: number | null;
  schedule_followup_date: string | null;
  created_at: string;
  updated_at: string;
  organization_name?: string | null;
  contact_name?: string | null;
}

export interface FollowUpRow {
  id: number;
  thread_id: number;
  contact_id: number | null;
  organization_id: number | null;
  due_at: string;
  status: 'scheduled' | 'due' | 'draft_ready' | 'completed' | 'cancelled' | 'snoozed';
  reason: string;
  ai_suggested_angle: string;
  draft_id: number | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  thread_subject?: string;
  contact_name?: string | null;
  contact_email?: string | null;
  organization_name?: string | null;
}

export interface AuditLogRow {
  id: number;
  timestamp: string;
  category: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  status: string;
  message: string;
  details_json: string;
  error_code: string | null;
  duration_ms: number | null;
}

export interface SyncStateRow {
  mailbox: string;
  last_uid: number;
  uid_validity: string | null;
  last_sync_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
}

export interface SheetContactRow {
  id: number;
  sheet_url: string;
  sheet_row_num: string;
  organization_name: string;
  category: string;
  contact_name: string;
  role: string;
  email: string;
  normalized_email: string;
  phone: string;
  website: string;
  contact_form_url: string;
  social_media: string;
  channel_used: string;
  sheet_date_sent: string;
  sheet_status: string;
  sheet_next_followup: string;
  interest_area: string;
  sent_to_admin: string;
  notes: string;
  verification_status: 'pending' | 'eligible' | 'needs_review' | 'blocked';
  mx_valid: number | null;
  already_sent: number;
  already_sent_source: string;
  verification_issues_json: string;
  human_verified: number;
  organization_id: number | null;
  contact_id: number | null;
  draft_id: number | null;
  campaign_status: 'synced' | 'drafted' | 'sent' | 'skipped';
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'mail.com',
]);

export function extractDomain(email: string): string | null {
  const parts = email.toLowerCase().trim().split('@');
  if (parts.length !== 2) return null;
  return parts[1] || null;
}

export class CrmRepository {
  constructor(private readonly appDb: AppDatabase) {}

  public get db() {
    return this.appDb.db;
  }

  private getOne<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...params) as unknown as T | undefined;
  }

  private getAll<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  public transaction<T>(fn: () => T): T {
    return this.appDb.transaction(fn);
  }

  // ==================== ORGANIZATIONS ====================

  public upsertOrganization(input: {
    name?: string;
    domain?: string | null;
    category?: string;
    website?: string | null;
    communication_status?: string;
    notes?: string;
  }): OrganizationRow {
    const cleanDomain = input.domain ? input.domain.toLowerCase().trim() : null;
    const usableDomain = cleanDomain && !FREE_EMAIL_DOMAINS.has(cleanDomain) ? cleanDomain : null;

    let existing: OrganizationRow | undefined;
    if (usableDomain) {
      existing = this.getOne<OrganizationRow>('SELECT * FROM organizations WHERE domain = ?', usableDomain);
    }
    if (!existing && input.name) {
      existing = this.getOne<OrganizationRow>(
        'SELECT * FROM organizations WHERE LOWER(name) = LOWER(?)',
        input.name.trim()
      );
    }

    const now = new Date().toISOString();
    if (existing) {
      const nextName =
        input.name && input.name.trim() && existing.name === usableDomain
          ? input.name.trim()
          : existing.name;
      const nextCategory = input.category && existing.category === 'general' ? input.category : existing.category;
      const nextStatus = input.communication_status ?? existing.communication_status;
      this.db
        .prepare(
          `UPDATE organizations
           SET name = ?, domain = COALESCE(?, domain), category = ?, website = COALESCE(?, website),
               communication_status = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextName, usableDomain, nextCategory, input.website ?? null, nextStatus, now, existing.id);
      return this.getOrganizationById(existing.id)!;
    }

    const derivedName =
      input.name?.trim() ||
      (usableDomain ? usableDomain.split('.')[0].replace(/[-_]/g, ' ') : 'Individual / Unaffiliated');

    const result = this.db
      .prepare(
        `INSERT INTO organizations (name, domain, category, website, communication_status, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        derivedName,
        usableDomain,
        input.category ?? 'general',
        input.website ?? (usableDomain ? `https://${usableDomain}` : null),
        input.communication_status ?? 'new',
        input.notes ?? '',
        now,
        now
      );

    return this.getOrganizationById(Number(result.lastInsertRowid))!;
  }

  public getOrganizationById(id: number): OrganizationRow | undefined {
    return this.getOne<OrganizationRow>('SELECT * FROM organizations WHERE id = ?', id);
  }

  public listOrganizations(search?: string): Array<OrganizationRow & { contact_count: number; thread_count: number }> {
    const query = search
      ? `SELECT o.*,
          (SELECT COUNT(*) FROM contacts c WHERE c.organization_id = o.id) AS contact_count,
          (SELECT COUNT(*) FROM threads t WHERE t.organization_id = o.id) AS thread_count
         FROM organizations o
         WHERE o.name LIKE ? OR o.domain LIKE ? OR o.category LIKE ?
         ORDER BY o.updated_at DESC`
      : `SELECT o.*,
          (SELECT COUNT(*) FROM contacts c WHERE c.organization_id = o.id) AS contact_count,
          (SELECT COUNT(*) FROM threads t WHERE t.organization_id = o.id) AS thread_count
         FROM organizations o
         ORDER BY o.updated_at DESC`;

    if (search) {
      const like = `%${search}%`;
      return this.getAll<OrganizationRow & { contact_count: number; thread_count: number }>(query, like, like, like);
    }
    return this.getAll<OrganizationRow & { contact_count: number; thread_count: number }>(query);
  }

  public updateOrganization(
    id: number,
    patch: Partial<Pick<OrganizationRow, 'name' | 'domain' | 'category' | 'website' | 'communication_status' | 'notes'>>
  ): OrganizationRow | undefined {
    const existing = this.getOrganizationById(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE organizations
         SET name = ?, domain = ?, category = ?, website = ?, communication_status = ?, notes = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.domain !== undefined ? patch.domain : existing.domain,
        patch.category ?? existing.category,
        patch.website !== undefined ? patch.website : existing.website,
        patch.communication_status ?? existing.communication_status,
        patch.notes ?? existing.notes,
        now,
        id
      );
    return this.getOrganizationById(id);
  }

  // ==================== CONTACTS ====================

  public upsertContact(input: {
    email: string;
    name?: string;
    organization_id?: number | null;
    role?: string;
    phone?: string;
    communication_status?: string;
    last_contacted_at?: string | null;
    last_replied_at?: string | null;
    notes?: string;
  }): ContactRow {
    const normalizedEmail = input.email.toLowerCase().trim();
    const existing = this.getOne<ContactRow>('SELECT * FROM contacts WHERE email = ?', normalizedEmail);
    const now = new Date().toISOString();

    if (existing) {
      this.db
        .prepare(
          `UPDATE contacts
           SET organization_id = COALESCE(?, organization_id),
               name = CASE WHEN ? != '' AND (name = '' OR name = email) THEN ? ELSE name END,
               role = CASE WHEN ? != '' THEN ? ELSE role END,
               phone = CASE WHEN ? != '' THEN ? ELSE phone END,
               communication_status = COALESCE(?, communication_status),
               last_contacted_at = COALESCE(?, last_contacted_at),
               last_replied_at = COALESCE(?, last_replied_at),
               notes = CASE WHEN ? IS NOT NULL THEN ? ELSE notes END,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.organization_id ?? null,
          input.name?.trim() ?? '',
          input.name?.trim() ?? '',
          input.role?.trim() ?? '',
          input.role?.trim() ?? '',
          input.phone?.trim() ?? '',
          input.phone?.trim() ?? '',
          input.communication_status ?? null,
          input.last_contacted_at ?? null,
          input.last_replied_at ?? null,
          input.notes ?? null,
          input.notes ?? null,
          now,
          existing.id
        );
      return this.getContactById(existing.id)!;
    }

    let orgId = input.organization_id ?? null;
    if (!orgId) {
      const domain = extractDomain(normalizedEmail);
      if (domain && !FREE_EMAIL_DOMAINS.has(domain)) {
        const org = this.upsertOrganization({ domain });
        orgId = org.id;
      }
    }

    const result = this.db
      .prepare(
        `INSERT INTO contacts (
          organization_id, name, email, role, phone, communication_status,
          last_contacted_at, last_replied_at, notes, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        orgId,
        input.name?.trim() || normalizedEmail.split('@')[0],
        normalizedEmail,
        input.role?.trim() ?? '',
        input.phone?.trim() ?? '',
        input.communication_status ?? 'new',
        input.last_contacted_at ?? null,
        input.last_replied_at ?? null,
        input.notes ?? '',
        now,
        now
      );
    return this.getContactById(Number(result.lastInsertRowid))!;
  }

  public getContactById(id: number): ContactRow | undefined {
    return this.getOne<ContactRow>(
      `SELECT c.*, o.name AS organization_name
       FROM contacts c
       LEFT JOIN organizations o ON o.id = c.organization_id
       WHERE c.id = ?`,
      id
    );
  }

  public getContactByEmail(email: string): ContactRow | undefined {
    return this.getOne<ContactRow>(
      `SELECT c.*, o.name AS organization_name
       FROM contacts c
       LEFT JOIN organizations o ON o.id = c.organization_id
       WHERE c.email = ?`,
      email.toLowerCase().trim()
    );
  }

  public listContacts(search?: string): ContactRow[] {
    if (search) {
      const like = `%${search}%`;
      return this.getAll<ContactRow>(
        `SELECT c.*, o.name AS organization_name
         FROM contacts c
         LEFT JOIN organizations o ON o.id = c.organization_id
         WHERE c.name LIKE ? OR c.email LIKE ? OR o.name LIKE ? OR c.role LIKE ?
         ORDER BY c.updated_at DESC`,
        like,
        like,
        like,
        like
      );
    }
    return this.getAll<ContactRow>(
      `SELECT c.*, o.name AS organization_name
       FROM contacts c
       LEFT JOIN organizations o ON o.id = c.organization_id
       ORDER BY c.updated_at DESC`
    );
  }

  // ==================== THREADS & MESSAGES ====================

  public getThreadById(id: number): ThreadRow | undefined {
    return this.getOne<ThreadRow>(
      `SELECT t.*, o.name AS organization_name, c.name AS contact_name, c.email AS contact_email
       FROM threads t
       LEFT JOIN organizations o ON o.id = t.organization_id
       LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE t.id = ?`,
      id
    );
  }

  public findThreadByMessageIds(messageIds: string[]): ThreadRow | undefined {
    if (messageIds.length === 0) return undefined;
    const placeholders = messageIds.map(() => '?').join(',');
    const row = this.getOne<{ thread_id: number }>(
      `SELECT thread_id FROM messages WHERE message_id_header IN (${placeholders}) ORDER BY id ASC LIMIT 1`,
      ...messageIds
    );
    if (!row) return undefined;
    return this.getThreadById(row.thread_id);
  }

  public findThreadByNormalizedSubjectAndContact(
    normalizedSubject: string,
    contactId: number | null
  ): ThreadRow | undefined {
    if (!normalizedSubject || !contactId) return undefined;
    const row = this.getOne<{ id: number }>(
      `SELECT id FROM threads
       WHERE normalized_subject = ? AND contact_id = ?
       ORDER BY last_message_at DESC LIMIT 1`,
      normalizedSubject,
      contactId
    );
    return row ? this.getThreadById(row.id) : undefined;
  }

  public createThread(input: {
    thread_key: string;
    subject: string;
    normalized_subject: string;
    organization_id?: number | null;
    contact_id?: number | null;
    status?: string;
    priority?: string;
    intent?: string;
    required_action?: string;
    summary?: string;
    sentiment?: string;
    last_message_at?: string;
  }): ThreadRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO threads (
          thread_key, subject, normalized_subject, organization_id, contact_id,
          status, priority, intent, required_action, summary, sentiment,
          last_message_at, message_count, unread_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`
      )
      .run(
        input.thread_key,
        input.subject,
        input.normalized_subject,
        input.organization_id ?? null,
        input.contact_id ?? null,
        input.status ?? 'needs_review',
        input.priority ?? 'medium',
        input.intent ?? 'general_inquiry',
        input.required_action ?? '',
        input.summary ?? '',
        input.sentiment ?? 'neutral',
        input.last_message_at ?? now,
        now,
        now
      );
    return this.getThreadById(Number(res.lastInsertRowid))!;
  }

  public updateThread(
    id: number,
    patch: Partial<{
      organization_id: number | null;
      contact_id: number | null;
      status: string;
      priority: string;
      intent: string;
      required_action: string;
      summary: string;
      sentiment: string;
      last_message_at: string;
    }>
  ): ThreadRow | undefined {
    const existing = this.getThreadById(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE threads
         SET organization_id = ?, contact_id = ?, status = ?, priority = ?, intent = ?,
             required_action = ?, summary = ?, sentiment = ?, last_message_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.organization_id !== undefined ? patch.organization_id : existing.organization_id,
        patch.contact_id !== undefined ? patch.contact_id : existing.contact_id,
        patch.status ?? existing.status,
        patch.priority ?? existing.priority,
        patch.intent ?? existing.intent,
        patch.required_action ?? existing.required_action,
        patch.summary ?? existing.summary,
        patch.sentiment ?? existing.sentiment,
        patch.last_message_at ?? existing.last_message_at,
        now,
        id
      );
    return this.getThreadById(id);
  }

  public refreshThreadCounters(threadId: number): void {
    const stats = this.getOne<{ cnt: number; unread: number | null; last_at: string | null }>(
      `SELECT COUNT(*) AS cnt,
              SUM(CASE WHEN direction = 'inbound' AND is_read = 0 THEN 1 ELSE 0 END) AS unread,
              MAX(COALESCE(received_at, sent_at, created_at)) AS last_at
       FROM messages WHERE thread_id = ?`,
      threadId
    );

    this.db
      .prepare(
        `UPDATE threads
         SET message_count = ?, unread_count = ?, last_message_at = COALESCE(?, last_message_at), updated_at = ?
         WHERE id = ?`
      )
      .run(stats?.cnt ?? 0, stats?.unread ?? 0, stats?.last_at ?? null, new Date().toISOString(), threadId);
  }

  public findMessageByMessageIdHeader(messageIdHeader: string): MessageRow | undefined {
    return this.getOne<MessageRow>('SELECT * FROM messages WHERE message_id_header = ?', messageIdHeader);
  }

  public findMessageByImapUid(folder: string, uid: number): MessageRow | undefined {
    return this.getOne<MessageRow>('SELECT * FROM messages WHERE imap_folder = ? AND imap_uid = ?', folder, uid);
  }

  public insertMessage(input: {
    thread_id: number;
    imap_uid?: number | null;
    imap_folder?: string | null;
    message_id_header?: string | null;
    in_reply_to?: string | null;
    references_header?: string | null;
    direction: 'inbound' | 'outbound';
    from_email: string;
    from_name?: string;
    to_emails: string[];
    cc_emails?: string[];
    subject: string;
    text_body: string;
    html_body?: string;
    headers_json?: Record<string, unknown>;
    ai_classification_json?: Record<string, unknown> | null;
    delivery_status?: string;
    is_read?: boolean;
    received_at?: string | null;
    sent_at?: string | null;
  }): MessageRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO messages (
          thread_id, imap_uid, imap_folder, message_id_header, in_reply_to, references_header,
          direction, from_email, from_name, to_emails, cc_emails, subject, text_body, html_body,
          headers_json, ai_classification_json, delivery_status, is_read, received_at, sent_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.thread_id,
        input.imap_uid ?? null,
        input.imap_folder ?? null,
        input.message_id_header ?? null,
        input.in_reply_to ?? null,
        input.references_header ?? null,
        input.direction,
        input.from_email.toLowerCase().trim(),
        input.from_name ?? '',
        JSON.stringify(input.to_emails),
        JSON.stringify(input.cc_emails ?? []),
        input.subject,
        input.text_body,
        input.html_body ?? '',
        JSON.stringify(input.headers_json ?? {}),
        input.ai_classification_json ? JSON.stringify(input.ai_classification_json) : null,
        input.delivery_status ?? (input.direction === 'inbound' ? 'received' : 'sent'),
        input.is_read ? 1 : 0,
        input.received_at ?? null,
        input.sent_at ?? null,
        now
      );
    this.refreshThreadCounters(input.thread_id);
    return this.getOne<MessageRow>('SELECT * FROM messages WHERE id = ?', Number(res.lastInsertRowid))!;
  }

  public updateMessageClassification(messageId: number, classification: Record<string, unknown>): void {
    this.db
      .prepare('UPDATE messages SET ai_classification_json = ? WHERE id = ?')
      .run(JSON.stringify(classification), messageId);
  }

  public markThreadRead(threadId: number): void {
    this.db.prepare("UPDATE messages SET is_read = 1 WHERE thread_id = ? AND direction = 'inbound'").run(threadId);
    this.refreshThreadCounters(threadId);
  }

  public getThreadMessages(threadId: number): MessageRow[] {
    return this.getAll<MessageRow>(
      'SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(received_at, sent_at, created_at) ASC, id ASC',
      threadId
    );
  }

  public listInboxMessages(filters?: { priority?: string; intent?: string; search?: string }): Array<
    MessageRow & {
      thread_status: string;
      thread_priority: string;
      thread_intent: string;
      thread_required_action: string;
      organization_name: string | null;
      contact_name: string | null;
    }
  > {
    const clauses: string[] = ["m.direction = 'inbound'"];
    const params: SQLInputValue[] = [];

    if (filters?.priority) {
      clauses.push('t.priority = ?');
      params.push(filters.priority);
    }
    if (filters?.intent) {
      clauses.push('t.intent = ?');
      params.push(filters.intent);
    }
    if (filters?.search) {
      clauses.push('(m.subject LIKE ? OR m.from_email LIKE ? OR m.from_name LIKE ? OR m.text_body LIKE ?)');
      const like = `%${filters.search}%`;
      params.push(like, like, like, like);
    }

    return this.getAll(
      `SELECT m.*,
              t.status AS thread_status,
              t.priority AS thread_priority,
              t.intent AS thread_intent,
              t.required_action AS thread_required_action,
              o.name AS organization_name,
              c.name AS contact_name
       FROM messages m
       JOIN threads t ON t.id = m.thread_id
       LEFT JOIN organizations o ON o.id = t.organization_id
       LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY COALESCE(m.received_at, m.created_at) DESC, m.id DESC
       LIMIT 200`,
      ...params
    );
  }

  public listSentMessages(): Array<
    MessageRow & {
      thread_status: string;
      organization_name: string | null;
      contact_name: string | null;
    }
  > {
    return this.getAll(
      `SELECT m.*,
              t.status AS thread_status,
              o.name AS organization_name,
              c.name AS contact_name
       FROM messages m
       JOIN threads t ON t.id = m.thread_id
       LEFT JOIN organizations o ON o.id = t.organization_id
       LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE m.direction = 'outbound'
       ORDER BY COALESCE(m.sent_at, m.created_at) DESC, m.id DESC
       LIMIT 200`
    );
  }

  public listThreads(filters?: { status?: string; onlyReplies?: boolean }): ThreadRow[] {
    const clauses: string[] = ['1=1'];
    const params: SQLInputValue[] = [];

    if (filters?.status) {
      clauses.push('t.status = ?');
      params.push(filters.status);
    }
    if (filters?.onlyReplies) {
      clauses.push(`(t.message_count >= 2 OR t.status IN ('replied', 'awaiting_reply'))`);
    }

    return this.getAll<ThreadRow>(
      `SELECT t.*, o.name AS organization_name, c.name AS contact_name, c.email AS contact_email
       FROM threads t
       LEFT JOIN organizations o ON o.id = t.organization_id
       LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY t.last_message_at DESC
       LIMIT 200`,
      ...params
    );
  }

  // ==================== DRAFTS & APPROVALS ====================

  public createDraft(input: {
    thread_id?: number | null;
    contact_id?: number | null;
    organization_id?: number | null;
    draft_type: 'reply' | 'outbound' | 'followup';
    to_email: string;
    cc_emails?: string[];
    subject: string;
    text_body: string;
    html_body?: string;
    in_reply_to?: string | null;
    references_header?: string | null;
    ai_reasoning?: string;
    approval_status?: DraftRow['approval_status'];
    idempotency_key: string;
    content_hash: string;
    schedule_followup_days?: number | null;
    schedule_followup_date?: string | null;
  }): DraftRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO drafts (
          thread_id, contact_id, organization_id, draft_type, to_email, cc_emails,
          subject, text_body, html_body, in_reply_to, references_header, ai_reasoning,
          approval_status, idempotency_key, content_hash, schedule_followup_days, schedule_followup_date, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.thread_id ?? null,
        input.contact_id ?? null,
        input.organization_id ?? null,
        input.draft_type,
        input.to_email.toLowerCase().trim(),
        JSON.stringify(input.cc_emails ?? []),
        input.subject,
        input.text_body,
        input.html_body ?? '',
        input.in_reply_to ?? null,
        input.references_header ?? null,
        input.ai_reasoning ?? '',
        input.approval_status ?? 'pending_approval',
        input.idempotency_key,
        input.content_hash,
        input.schedule_followup_days ?? null,
        input.schedule_followup_date ?? null,
        now,
        now
      );
    return this.getDraftById(Number(res.lastInsertRowid))!;
  }

  public getDraftById(id: number): DraftRow | undefined {
    return this.getOne<DraftRow>(
      `SELECT d.*, o.name AS organization_name, c.name AS contact_name
       FROM drafts d
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN contacts c ON c.id = d.contact_id
       WHERE d.id = ?`,
      id
    );
  }

  public listDrafts(statuses?: DraftRow['approval_status'][]): DraftRow[] {
    if (statuses && statuses.length > 0) {
      const placeholders = statuses.map(() => '?').join(',');
      return this.getAll<DraftRow>(
        `SELECT d.*, o.name AS organization_name, c.name AS contact_name
         FROM drafts d
         LEFT JOIN organizations o ON o.id = d.organization_id
         LEFT JOIN contacts c ON c.id = d.contact_id
         WHERE d.approval_status IN (${placeholders})
         ORDER BY d.updated_at DESC`,
        ...statuses
      );
    }
    return this.getAll<DraftRow>(
      `SELECT d.*, o.name AS organization_name, c.name AS contact_name
       FROM drafts d
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN contacts c ON c.id = d.contact_id
       ORDER BY d.updated_at DESC
       LIMIT 1000`
    );
  }

  public updateDraftContent(
    id: number,
    patch: {
      to_email?: string;
      cc_emails?: string[];
      subject?: string;
      text_body?: string;
      html_body?: string;
      content_hash?: string;
      approval_status?: DraftRow['approval_status'];
      schedule_followup_days?: number | null;
      schedule_followup_date?: string | null;
    }
  ): DraftRow | undefined {
    const existing = this.getDraftById(id);
    if (!existing) return undefined;
    if (existing.approval_status === 'sent' || existing.approval_status === 'sending') {
      throw new Error('Cannot modify a draft that is already sending or sent.');
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE drafts
         SET to_email = ?, cc_emails = ?, subject = ?, text_body = ?, html_body = ?,
             content_hash = ?, approval_status = ?, schedule_followup_days = ?, schedule_followup_date = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.to_email ? patch.to_email.toLowerCase().trim() : existing.to_email,
        patch.cc_emails ? JSON.stringify(patch.cc_emails) : existing.cc_emails,
        patch.subject ?? existing.subject,
        patch.text_body ?? existing.text_body,
        patch.html_body !== undefined ? patch.html_body : existing.html_body,
        patch.content_hash ?? existing.content_hash,
        patch.approval_status ?? existing.approval_status,
        patch.schedule_followup_days !== undefined ? patch.schedule_followup_days : existing.schedule_followup_days,
        patch.schedule_followup_date !== undefined ? patch.schedule_followup_date : existing.schedule_followup_date,
        now,
        id
      );
    return this.getDraftById(id);
  }

  public markDraftApproved(id: number, approvedBy: string): DraftRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE drafts
         SET approval_status = 'approved', approved_by = ?, approved_at = ?, rejection_reason = NULL, updated_at = ?
         WHERE id = ? AND approval_status IN ('draft', 'pending_approval', 'failed')`
      )
      .run(approvedBy, now, now, id);
    if (res.changes === 0) {
      throw new Error(`Draft #${id} cannot be approved from its current state.`);
    }
    return this.getDraftById(id)!;
  }

  public markDraftRejected(id: number, reason: string): DraftRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE drafts
         SET approval_status = 'rejected', rejection_reason = ?, updated_at = ?
         WHERE id = ? AND approval_status IN ('draft', 'pending_approval', 'approved')`
      )
      .run(reason, now, id);
    if (res.changes === 0) {
      throw new Error(`Draft #${id} cannot be rejected from its current state.`);
    }
    return this.getDraftById(id)!;
  }

  public claimApprovedDraftForSending(id: number): DraftRow | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE drafts
         SET approval_status = 'sending', updated_at = ?
         WHERE id = ? AND approval_status = 'approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL`
      )
      .run(now, id);
    if (res.changes !== 1) return null;
    return this.getDraftById(id) ?? null;
  }

  public markDraftSent(id: number, sentMessageId: string, smtpResponse: string): DraftRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE drafts
         SET approval_status = 'sent', sent_message_id = ?, smtp_response = ?, error_message = NULL, updated_at = ?
         WHERE id = ?`
      )
      .run(sentMessageId, smtpResponse, now, id);
    return this.getDraftById(id)!;
  }

  public markDraftFailed(id: number, errorMessage: string, retryCount: number): DraftRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE drafts
         SET approval_status = 'failed', error_message = ?, retry_count = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(errorMessage, retryCount, now, id);
    return this.getDraftById(id)!;
  }

  public deleteDraft(id: number): boolean {
    const res = this.db
      .prepare("DELETE FROM drafts WHERE id = ? AND approval_status IN ('draft', 'pending_approval', 'rejected', 'failed')")
      .run(id);
    return res.changes > 0;
  }

  // ==================== DUPLICATE PREVENTION REGISTRY ====================

  public findRecentDuplicateSend(
    recipientNormalized: string,
    contentHash: string,
    windowHours: number
  ): { id: number; smtp_message_id: string; sent_at: string } | undefined {
    const cutoff = new Date(Date.now() - windowHours * 3600 * 1000).toISOString();
    return this.getOne<{ id: number; smtp_message_id: string; sent_at: string }>(
      `SELECT id, smtp_message_id, sent_at FROM sent_dedup_registry
       WHERE recipient_normalized = ? AND content_hash = ? AND sent_at >= ?
       ORDER BY sent_at DESC LIMIT 1`,
      recipientNormalized,
      contentHash,
      cutoff
    );
  }

  public findSendByIdempotencyKey(
    idempotencyKey: string
  ): { id: number; smtp_message_id: string; sent_at: string } | undefined {
    return this.getOne<{ id: number; smtp_message_id: string; sent_at: string }>(
      'SELECT id, smtp_message_id, sent_at FROM sent_dedup_registry WHERE idempotency_key = ?',
      idempotencyKey
    );
  }

  public recordSentDedup(input: {
    idempotency_key: string;
    recipient_normalized: string;
    content_hash: string;
    thread_id?: number | null;
    draft_id?: number | null;
    smtp_message_id: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO sent_dedup_registry (
          idempotency_key, recipient_normalized, content_hash, thread_id, draft_id, smtp_message_id, sent_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.idempotency_key,
        input.recipient_normalized,
        input.content_hash,
        input.thread_id ?? null,
        input.draft_id ?? null,
        input.smtp_message_id,
        new Date().toISOString()
      );
  }

  // ==================== FOLLOW-UPS ====================

  public createFollowUp(input: {
    thread_id: number;
    contact_id?: number | null;
    organization_id?: number | null;
    due_at: string;
    reason: string;
    ai_suggested_angle?: string;
  }): FollowUpRow {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO follow_ups (
          thread_id, contact_id, organization_id, due_at, status, reason, ai_suggested_angle, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'scheduled', ?, ?, ?, ?)`
      )
      .run(
        input.thread_id,
        input.contact_id ?? null,
        input.organization_id ?? null,
        input.due_at,
        input.reason,
        input.ai_suggested_angle ?? '',
        now,
        now
      );
    return this.getFollowUpById(Number(res.lastInsertRowid))!;
  }

  public getFollowUpById(id: number): FollowUpRow | undefined {
    return this.getOne<FollowUpRow>(
      `SELECT f.*, t.subject AS thread_subject, c.name AS contact_name, c.email AS contact_email, o.name AS organization_name
       FROM follow_ups f
       JOIN threads t ON t.id = f.thread_id
       LEFT JOIN contacts c ON c.id = f.contact_id
       LEFT JOIN organizations o ON o.id = f.organization_id
       WHERE f.id = ?`,
      id
    );
  }

  public listFollowUps(status?: string): FollowUpRow[] {
    if (status) {
      return this.getAll<FollowUpRow>(
        `SELECT f.*, t.subject AS thread_subject, c.name AS contact_name, c.email AS contact_email, o.name AS organization_name
         FROM follow_ups f
         JOIN threads t ON t.id = f.thread_id
         LEFT JOIN contacts c ON c.id = f.contact_id
         LEFT JOIN organizations o ON o.id = f.organization_id
         WHERE f.status = ?
         ORDER BY f.due_at ASC`,
        status
      );
    }
    return this.getAll<FollowUpRow>(
      `SELECT f.*, t.subject AS thread_subject, c.name AS contact_name, c.email AS contact_email, o.name AS organization_name
       FROM follow_ups f
       JOIN threads t ON t.id = f.thread_id
       LEFT JOIN contacts c ON c.id = f.contact_id
       LEFT JOIN organizations o ON o.id = f.organization_id
       ORDER BY CASE f.status WHEN 'due' THEN 0 WHEN 'draft_ready' THEN 1 WHEN 'scheduled' THEN 2 ELSE 3 END, f.due_at ASC`
    );
  }

  public findDueFollowUps(nowIso = new Date().toISOString()): FollowUpRow[] {
    return this.getAll<FollowUpRow>(
      `SELECT f.*, t.subject AS thread_subject, c.name AS contact_name, c.email AS contact_email, o.name AS organization_name
       FROM follow_ups f
       JOIN threads t ON t.id = f.thread_id
       LEFT JOIN contacts c ON c.id = f.contact_id
       LEFT JOIN organizations o ON o.id = f.organization_id
       WHERE f.status IN ('scheduled', 'snoozed') AND f.due_at <= ?
       ORDER BY f.due_at ASC`,
      nowIso
    );
  }

  public updateFollowUp(
    id: number,
    patch: Partial<{
      due_at: string;
      status: FollowUpRow['status'];
      reason: string;
      ai_suggested_angle: string;
      draft_id: number | null;
      completed_at: string | null;
    }>
  ): FollowUpRow | undefined {
    const existing = this.getFollowUpById(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE follow_ups
         SET due_at = ?, status = ?, reason = ?, ai_suggested_angle = ?, draft_id = ?, completed_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.due_at ?? existing.due_at,
        patch.status ?? existing.status,
        patch.reason ?? existing.reason,
        patch.ai_suggested_angle ?? existing.ai_suggested_angle,
        patch.draft_id !== undefined ? patch.draft_id : existing.draft_id,
        patch.completed_at !== undefined ? patch.completed_at : existing.completed_at,
        now,
        id
      );
    return this.getFollowUpById(id);
  }

  public cancelOpenFollowUpsForThread(threadId: number, reasonNote: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE follow_ups
         SET status = 'cancelled', reason = reason || ' [' || ? || ']', completed_at = ?, updated_at = ?
         WHERE thread_id = ? AND status IN ('scheduled', 'due', 'draft_ready', 'snoozed')`
      )
      .run(reasonNote, now, now, threadId);
    return Number(res.changes);
  }

  public hasOpenFollowUpForThread(threadId: number): boolean {
    const row = this.getOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM follow_ups
       WHERE thread_id = ? AND status IN ('scheduled', 'due', 'draft_ready', 'snoozed')`,
      threadId
    );
    return (row?.c ?? 0) > 0;
  }

  /**
   * Finds all non-automated threads where the latest message is an INBOUND received email
   * with no outbound reply yet (used for 14-day / two-week unanswered follow-up alerts).
   */
  public findUnansweredReceivedThreads(): Array<{
    thread_id: number;
    subject: string;
    contact_id: number | null;
    organization_id: number | null;
    organization_name: string | null;
    contact_name: string | null;
    contact_email: string | null;
    last_inbound_at: string;
    days_unanswered: number;
  }> {
    const rows = this.getAll<{
      thread_id: number;
      subject: string;
      contact_id: number | null;
      organization_id: number | null;
      organization_name: string | null;
      contact_name: string | null;
      contact_email: string | null;
      last_inbound_at: string;
    }>(
      `SELECT t.id AS thread_id,
              t.subject,
              t.contact_id,
              t.organization_id,
              o.name AS organization_name,
              c.name AS contact_name,
              c.email AS contact_email,
              COALESCE(m.received_at, m.created_at) AS last_inbound_at
       FROM threads t
       JOIN messages m ON m.id = (
         SELECT m2.id FROM messages m2
         WHERE m2.thread_id = t.id
         ORDER BY COALESCE(m2.received_at, m2.sent_at, m2.created_at) DESC, m2.id DESC
         LIMIT 1
       )
       LEFT JOIN organizations o ON o.id = t.organization_id
       LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE m.direction = 'inbound'
         AND t.status != 'closed'
         AND t.intent NOT IN ('automated_notification', 'spam_irrelevant')
       ORDER BY last_inbound_at ASC`
    );

    const nowMs = Date.now();
    return rows.map((r) => {
      const ts = new Date(r.last_inbound_at).getTime();
      const days = Number.isNaN(ts) ? 0 : Math.floor((nowMs - ts) / (86400 * 1000));
      return { ...r, days_unanswered: Math.max(0, days) };
    });
  }

  // ==================== SYNC STATE & AUDIT LOGS & DASHBOARD STATS ====================

  public getSyncState(mailbox: string): SyncStateRow {
    const row = this.getOne<SyncStateRow>('SELECT * FROM sync_state WHERE mailbox = ?', mailbox);
    if (row) return row;
    this.db
      .prepare('INSERT INTO sync_state (mailbox, last_uid, consecutive_failures) VALUES (?, 0, 0)')
      .run(mailbox);
    return {
      mailbox,
      last_uid: 0,
      uid_validity: null,
      last_sync_at: null,
      last_error: null,
      consecutive_failures: 0,
    };
  }

  public updateSyncState(
    mailbox: string,
    patch: Partial<Omit<SyncStateRow, 'mailbox'>>
  ): void {
    const current = this.getSyncState(mailbox);
    this.db
      .prepare(
        `UPDATE sync_state
         SET last_uid = ?, uid_validity = ?, last_sync_at = ?, last_error = ?, consecutive_failures = ?
         WHERE mailbox = ?`
      )
      .run(
        patch.last_uid ?? current.last_uid,
        patch.uid_validity !== undefined ? patch.uid_validity : current.uid_validity,
        patch.last_sync_at !== undefined ? patch.last_sync_at : current.last_sync_at,
        patch.last_error !== undefined ? patch.last_error : current.last_error,
        patch.consecutive_failures ?? current.consecutive_failures,
        mailbox
      );
  }

  public listAuditLogs(limit = 100, category?: string): AuditLogRow[] {
    if (category) {
      return this.getAll<AuditLogRow>(
        'SELECT * FROM audit_logs WHERE category = ? ORDER BY id DESC LIMIT ?',
        category,
        limit
      );
    }
    return this.getAll<AuditLogRow>('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?', limit);
  }

  private countQuery(sql: string): number {
    return this.getOne<{ c: number }>(sql)?.c ?? 0;
  }

  public getDashboardMetrics() {
    return {
      inboxCount: this.countQuery("SELECT COUNT(*) AS c FROM messages WHERE direction = 'inbound'"),
      unreadCount: this.countQuery("SELECT COUNT(*) AS c FROM messages WHERE direction = 'inbound' AND is_read = 0"),
      pendingApprovalCount: this.countQuery("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'pending_approval'"),
      draftCount: this.countQuery("SELECT COUNT(*) AS c FROM drafts WHERE approval_status IN ('draft', 'pending_approval')"),
      sentCount: this.countQuery("SELECT COUNT(*) AS c FROM messages WHERE direction = 'outbound'"),
      replyThreadsCount: this.countQuery("SELECT COUNT(*) AS c FROM threads WHERE status = 'replied' OR message_count >= 2"),
      dueFollowupsCount: this.countQuery("SELECT COUNT(*) AS c FROM follow_ups WHERE status IN ('due', 'draft_ready')"),
      scheduledFollowupsCount: this.countQuery(
        "SELECT COUNT(*) AS c FROM follow_ups WHERE status IN ('scheduled', 'due', 'draft_ready', 'snoozed')"
      ),
      organizationsCount: this.countQuery('SELECT COUNT(*) AS c FROM organizations'),
      contactsCount: this.countQuery('SELECT COUNT(*) AS c FROM contacts'),
      urgentThreadsCount: this.countQuery(
        "SELECT COUNT(*) AS c FROM threads WHERE priority IN ('urgent', 'high') AND status != 'closed'"
      ),
      sheetTotalCount: this.countQuery('SELECT COUNT(*) AS c FROM sheet_contacts'),
      sheetEligibleCount: this.countQuery(
        "SELECT COUNT(*) AS c FROM sheet_contacts WHERE verification_status = 'eligible' AND campaign_status = 'synced'"
      ),
    };
  }

  // ==================== GOOGLE SHEET CONTACTS & PRIOR-SEND CHECKS ====================

  public findPriorOutboundToEmail(normalizedEmail: string): { source: string; sentAt: string } | null {
    const clean = normalizedEmail.toLowerCase().trim();
    if (!clean) return null;

    const dedup = this.getOne<{ sent_at: string; smtp_message_id: string }>(
      'SELECT sent_at, smtp_message_id FROM sent_dedup_registry WHERE recipient_normalized = ? ORDER BY sent_at DESC LIMIT 1',
      clean
    );
    if (dedup) {
      return { source: `sent_dedup_registry (${dedup.smtp_message_id})`, sentAt: dedup.sent_at };
    }

    const msg = this.getOne<{ sent_at: string | null; created_at: string; message_id_header: string | null }>(
      `SELECT sent_at, created_at, message_id_header FROM messages
       WHERE direction = 'outbound' AND LOWER(to_emails) LIKE ?
       ORDER BY id DESC LIMIT 1`,
      `%"${clean}"%`
    );
    if (msg) {
      return { source: `crm_outbound_message (${msg.message_id_header ?? 'sent'})`, sentAt: msg.sent_at ?? msg.created_at };
    }

    const sentDraft = this.getOne<{ updated_at: string; approval_status: string; id: number }>(
      `SELECT updated_at, approval_status, id FROM drafts
       WHERE LOWER(to_email) = ? AND approval_status IN ('sent', 'sending')
       ORDER BY id DESC LIMIT 1`,
      clean
    );
    if (sentDraft) {
      return { source: `draft#${sentDraft.id} (${sentDraft.approval_status})`, sentAt: sentDraft.updated_at };
    }

    return null;
  }

  public hasActiveDraftForEmail(normalizedEmail: string): { id: number; approval_status: string } | undefined {
    return this.getOne<{ id: number; approval_status: string }>(
      `SELECT id, approval_status FROM drafts
       WHERE LOWER(to_email) = ? AND approval_status IN ('draft', 'pending_approval', 'approved', 'sending')
       ORDER BY id DESC LIMIT 1`,
      normalizedEmail.toLowerCase().trim()
    );
  }

  public upsertSheetContact(input: {
    sheet_url: string;
    sheet_row_num: string;
    organization_name: string;
    category: string;
    contact_name: string;
    role: string;
    email: string;
    normalized_email: string;
    phone: string;
    website: string;
    contact_form_url: string;
    social_media: string;
    channel_used: string;
    sheet_date_sent: string;
    sheet_status: string;
    sheet_next_followup: string;
    interest_area: string;
    sent_to_admin: string;
    notes: string;
    organization_id?: number | null;
    contact_id?: number | null;
  }): SheetContactRow {
    const now = new Date().toISOString();
    const existing = this.getOne<SheetContactRow>(
      'SELECT * FROM sheet_contacts WHERE sheet_url = ? AND sheet_row_num = ?',
      input.sheet_url,
      input.sheet_row_num
    );

    if (existing) {
      this.db
        .prepare(
          `UPDATE sheet_contacts
           SET organization_name = ?, category = ?, contact_name = ?, role = ?, email = ?, normalized_email = ?,
               phone = ?, website = ?, contact_form_url = ?, social_media = ?, channel_used = ?,
               sheet_date_sent = ?, sheet_status = ?, sheet_next_followup = ?, interest_area = ?,
               sent_to_admin = ?, notes = ?, organization_id = COALESCE(?, organization_id),
               contact_id = COALESCE(?, contact_id), updated_at = ?
           WHERE id = ?`
        )
        .run(
          input.organization_name,
          input.category,
          input.contact_name,
          input.role,
          input.email,
          input.normalized_email,
          input.phone,
          input.website,
          input.contact_form_url,
          input.social_media,
          input.channel_used,
          input.sheet_date_sent,
          input.sheet_status,
          input.sheet_next_followup,
          input.interest_area,
          input.sent_to_admin,
          input.notes,
          input.organization_id ?? null,
          input.contact_id ?? null,
          now,
          existing.id
        );
      return this.getSheetContactById(existing.id)!;
    }

    const res = this.db
      .prepare(
        `INSERT INTO sheet_contacts (
          sheet_url, sheet_row_num, organization_name, category, contact_name, role, email, normalized_email,
          phone, website, contact_form_url, social_media, channel_used, sheet_date_sent, sheet_status,
          sheet_next_followup, interest_area, sent_to_admin, notes, organization_id, contact_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.sheet_url,
        input.sheet_row_num,
        input.organization_name,
        input.category,
        input.contact_name,
        input.role,
        input.email,
        input.normalized_email,
        input.phone,
        input.website,
        input.contact_form_url,
        input.social_media,
        input.channel_used,
        input.sheet_date_sent,
        input.sheet_status,
        input.sheet_next_followup,
        input.interest_area,
        input.sent_to_admin,
        input.notes,
        input.organization_id ?? null,
        input.contact_id ?? null,
        now,
        now
      );
    return this.getSheetContactById(Number(res.lastInsertRowid))!;
  }

  public getSheetContactById(id: number): SheetContactRow | undefined {
    return this.getOne<SheetContactRow>('SELECT * FROM sheet_contacts WHERE id = ?', id);
  }

  public updateSheetContactVerification(
    id: number,
    patch: Partial<{
      verification_status: SheetContactRow['verification_status'];
      mx_valid: number | null;
      already_sent: number;
      already_sent_source: string;
      verification_issues_json: string;
      human_verified: number;
      draft_id: number | null;
      campaign_status: SheetContactRow['campaign_status'];
      verified_at: string;
    }>
  ): SheetContactRow | undefined {
    const existing = this.getSheetContactById(id);
    if (!existing) return undefined;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE sheet_contacts
         SET verification_status = ?, mx_valid = ?, already_sent = ?, already_sent_source = ?,
             verification_issues_json = ?, human_verified = ?, draft_id = ?, campaign_status = ?,
             verified_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.verification_status ?? existing.verification_status,
        patch.mx_valid !== undefined ? patch.mx_valid : existing.mx_valid,
        patch.already_sent !== undefined ? patch.already_sent : existing.already_sent,
        patch.already_sent_source !== undefined ? patch.already_sent_source : existing.already_sent_source,
        patch.verification_issues_json !== undefined ? patch.verification_issues_json : existing.verification_issues_json,
        patch.human_verified !== undefined ? patch.human_verified : existing.human_verified,
        patch.draft_id !== undefined ? patch.draft_id : existing.draft_id,
        patch.campaign_status ?? existing.campaign_status,
        patch.verified_at ?? existing.verified_at,
        now,
        id
      );
    return this.getSheetContactById(id);
  }

  public markSheetContactSentByDraftId(draftId: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE sheet_contacts
         SET campaign_status = 'sent', already_sent = 1, already_sent_source = 'sent_via_ckf_agent',
             verification_status = 'blocked', updated_at = ?
         WHERE draft_id = ?`
      )
      .run(now, draftId);
  }

  public listSheetContacts(filters?: {
    verificationStatus?: string;
    campaignStatus?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }): { rows: SheetContactRow[]; total: number } {
    const clauses: string[] = ['1=1'];
    const params: SQLInputValue[] = [];

    if (filters?.verificationStatus) {
      clauses.push('verification_status = ?');
      params.push(filters.verificationStatus);
    }
    if (filters?.campaignStatus) {
      clauses.push('campaign_status = ?');
      params.push(filters.campaignStatus);
    }
    if (filters?.search) {
      clauses.push(
        '(organization_name LIKE ? OR email LIKE ? OR contact_name LIKE ? OR category LIKE ? OR interest_area LIKE ?)'
      );
      const like = `%${filters.search}%`;
      params.push(like, like, like, like, like);
    }

    const whereSql = clauses.join(' AND ');
    const total = this.getOne<{ c: number }>(`SELECT COUNT(*) AS c FROM sheet_contacts WHERE ${whereSql}`, ...params)?.c ?? 0;
    const limit = Math.min(filters?.limit ?? 100, 1000);
    const offset = Math.max(filters?.offset ?? 0, 0);

    const rows = this.getAll<SheetContactRow>(
      `SELECT * FROM sheet_contacts
       WHERE ${whereSql}
       ORDER BY CAST(sheet_row_num AS INTEGER) ASC, id ASC
       LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset
    );

    return { rows, total };
  }

  public getSheetCampaignSummary() {
    return {
      total: this.countQuery('SELECT COUNT(*) AS c FROM sheet_contacts'),
      eligible: this.countQuery("SELECT COUNT(*) AS c FROM sheet_contacts WHERE verification_status = 'eligible'"),
      needsReview: this.countQuery("SELECT COUNT(*) AS c FROM sheet_contacts WHERE verification_status = 'needs_review'"),
      blocked: this.countQuery("SELECT COUNT(*) AS c FROM sheet_contacts WHERE verification_status = 'blocked'"),
      alreadySent: this.countQuery('SELECT COUNT(*) AS c FROM sheet_contacts WHERE already_sent = 1'),
      drafted: this.countQuery("SELECT COUNT(*) AS c FROM sheet_contacts WHERE campaign_status = 'drafted'"),
      sent: this.countQuery("SELECT COUNT(*) AS c FROM sheet_contacts WHERE campaign_status = 'sent'"),
      sheetUrl:
        this.getOne<{ sheet_url: string }>('SELECT sheet_url FROM sheet_contacts ORDER BY updated_at DESC LIMIT 1')
          ?.sheet_url ?? null,
    };
  }
}
