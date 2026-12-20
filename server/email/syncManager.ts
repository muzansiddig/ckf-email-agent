import { AppConfig } from '../config/env.js';
import { CrmRepository, extractDomain, MessageRow, ThreadRow } from '../db/repository.js';
import { AuditLogger } from '../security/logger.js';
import { redactString } from '../security/redactor.js';
import { ImapService, ParsedImapEmail } from './imapService.js';
import { resolveOrCreateThread } from './threading.js';
import { EmailClassification, GeminiService } from '../ai/geminiService.js';
import { WorkflowService } from '../services/workflowService.js';

export interface SyncRunSummary {
  fetched: number;
  ingested: number;
  skippedDuplicates: number;
  repliesDetected: number;
  classified: number;
  draftsGenerated: number;
  errors: string[];
}

export class EmailSyncManager {
  private syncInProgress = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly repo: CrmRepository,
    private readonly imap: ImapService,
    private readonly gemini: GeminiService,
    private readonly workflow: WorkflowService,
    private readonly logger: AuditLogger
  ) {}

  public startPolling(): void {
    if (this.timer) return;
    const intervalMs = this.config.SYNC_INTERVAL_SECONDS * 1000;
    this.timer = setInterval(() => {
      void this.syncInbox({ autoClassify: true, autoDraftReplies: true });
    }, intervalMs);
    this.timer.unref?.();
    this.logger.log({
      category: 'imap',
      action: 'start_polling',
      status: 'info',
      message: `IMAP inbox sync polling started (every ${this.config.SYNC_INTERVAL_SECONDS}s)`,
    });
  }

  public stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public isSyncing(): boolean {
    return this.syncInProgress;
  }

  /**
   * Synchronizes new messages from cPanel IMAP INBOX into CRM + Threading + Gemini pipeline.
   */
  public async syncInbox(options: {
    autoClassify?: boolean;
    autoDraftReplies?: boolean;
    maxCount?: number;
  } = {}): Promise<SyncRunSummary> {
    const summary: SyncRunSummary = {
      fetched: 0,
      ingested: 0,
      skippedDuplicates: 0,
      repliesDetected: 0,
      classified: 0,
      draftsGenerated: 0,
      errors: [],
    };

    if (this.syncInProgress) {
      return summary;
    }
    this.syncInProgress = true;
    const start = Date.now();

    try {
      const state = this.repo.getSyncState('INBOX');
      const fetchRes = await this.imap.fetchNewMessages({
        folder: 'INBOX',
        sinceUid: state.last_uid,
        maxCount: options.maxCount ?? 50,
      });

      // Handle UIDVALIDITY reset if cPanel mailbox was recreated
      let messages = fetchRes.messages;
      let highestUid = fetchRes.highestUid;
      if (state.uid_validity && fetchRes.uidValidity && state.uid_validity !== fetchRes.uidValidity) {
        this.logger.log({
          category: 'imap',
          action: 'uid_validity_reset',
          status: 'warning',
          message: 'IMAP UIDVALIDITY changed; resetting incremental UID cursor safely',
        });
        const fullFetch = await this.imap.fetchNewMessages({
          folder: 'INBOX',
          sinceUid: 0,
          maxCount: options.maxCount ?? 50,
        });
        messages = fullFetch.messages;
        highestUid = fullFetch.highestUid;
      }

      summary.fetched = messages.length;

      for (const email of messages) {
        try {
          const ingested = await this.ingestParsedEmail(email, {
            autoClassify: options.autoClassify ?? true,
            autoDraftReplies: options.autoDraftReplies ?? false,
          });
          if (ingested.duplicate) {
            summary.skippedDuplicates++;
          } else {
            summary.ingested++;
            if (ingested.isReply) summary.repliesDetected++;
            if (ingested.classified) summary.classified++;
            if (ingested.draftCreated) summary.draftsGenerated++;
          }
        } catch (err) {
          const safeMsg = redactString(err instanceof Error ? err.message : String(err));
          summary.errors.push(`UID ${email.uid}: ${safeMsg}`);
          this.logger.log({
            category: 'imap',
            action: 'ingest_message',
            status: 'failure',
            message: `Failed ingesting UID ${email.uid}: ${safeMsg}`,
          });
        }
      }

      this.repo.updateSyncState('INBOX', {
        last_uid: Math.max(state.last_uid, highestUid),
        uid_validity: fetchRes.uidValidity,
        last_sync_at: new Date().toISOString(),
        last_error: null,
        consecutive_failures: 0,
      });

      this.logger.log({
        category: 'imap',
        action: 'sync_inbox',
        status: 'success',
        message: `IMAP sync complete: ${summary.ingested} new, ${summary.repliesDetected} replies, ${summary.skippedDuplicates} duplicates skipped`,
        details: summary as unknown as Record<string, unknown>,
        durationMs: Date.now() - start,
      });
    } catch (err) {
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      summary.errors.push(safeErr);
      const state = this.repo.getSyncState('INBOX');
      this.repo.updateSyncState('INBOX', {
        last_error: safeErr,
        consecutive_failures: state.consecutive_failures + 1,
      });
      this.logger.log({
        category: 'imap',
        action: 'sync_inbox',
        status: 'failure',
        message: `IMAP sync failed: ${safeErr}`,
        errorCode: 'IMAP_SYNC_FAILED',
        durationMs: Date.now() - start,
      });
    } finally {
      this.syncInProgress = false;
    }

    return summary;
  }

  /**
   * Ingests a single parsed email (used by both live IMAP sync and unit/integration tests).
   */
  public async ingestParsedEmail(
    email: ParsedImapEmail,
    options: { autoClassify?: boolean; autoDraftReplies?: boolean } = {}
  ): Promise<{
    duplicate: boolean;
    message?: MessageRow;
    thread?: ThreadRow;
    isReply: boolean;
    classified: boolean;
    draftCreated: boolean;
  }> {
    // 1. Deduplicate inbound messages by Message-ID and (folder, UID)
    if (email.messageId && this.repo.findMessageByMessageIdHeader(email.messageId)) {
      return { duplicate: true, isReply: false, classified: false, draftCreated: false };
    }
    if (email.uid > 0 && this.repo.findMessageByImapUid(email.folder, email.uid)) {
      return { duplicate: true, isReply: false, classified: false, draftCreated: false };
    }

    const isSelfSender = email.fromEmail.toLowerCase() === this.config.EMAIL_ADDRESS.toLowerCase();
    const direction: 'inbound' | 'outbound' = isSelfSender ? 'outbound' : 'inbound';

    // 2. CRM upsert contact & organization
    const counterpartyEmail = isSelfSender ? email.toEmails[0] ?? email.fromEmail : email.fromEmail;
    const counterpartyName = isSelfSender ? '' : email.fromName;

    const contact = this.repo.upsertContact({
      email: counterpartyEmail,
      name: counterpartyName,
      communication_status: direction === 'inbound' ? 'replied' : 'contacted',
      last_replied_at: direction === 'inbound' ? email.dateIso : null,
      last_contacted_at: direction === 'outbound' ? email.dateIso : null,
    });

    // 3. Thread resolution & reply detection
    const resolution = resolveOrCreateThread(this.repo, {
      subject: email.subject,
      messageId: email.messageId,
      inReplyTo: email.inReplyTo,
      references: email.references,
      contactId: contact.id,
      organizationId: contact.organization_id,
      timestampIso: email.dateIso,
      initialStatus: direction === 'inbound' ? 'needs_review' : 'awaiting_reply',
    });

    const thread = resolution.thread;
    const isReply = resolution.isReplyToExisting && direction === 'inbound';

    // 4. Insert message
    const message = this.repo.insertMessage({
      thread_id: thread.id,
      imap_uid: email.uid > 0 ? email.uid : null,
      imap_folder: email.folder,
      message_id_header: email.messageId,
      in_reply_to: email.inReplyTo,
      references_header: email.references.length > 0 ? email.references.join(' ') : null,
      direction,
      from_email: email.fromEmail,
      from_name: email.fromName,
      to_emails: email.toEmails,
      cc_emails: email.ccEmails,
      subject: email.subject,
      text_body: email.textBody,
      html_body: email.htmlBody,
      headers_json: email.headers,
      delivery_status: direction === 'inbound' ? 'received' : 'sent',
      is_read: email.isRead,
      received_at: direction === 'inbound' ? email.dateIso : null,
      sent_at: direction === 'outbound' ? email.dateIso : null,
    });

    // 5. If this is an inbound reply on an existing thread, update status & cancel pending follow-ups
    if (isReply) {
      this.repo.updateThread(thread.id, {
        status: 'replied',
        last_message_at: email.dateIso,
      });
      const cancelled = this.repo.cancelOpenFollowUpsForThread(
        thread.id,
        `Auto-cancelled: reply received (${email.messageId ?? `msg#${message.id}`})`
      );
      if (contact.organization_id) {
        this.repo.updateOrganization(contact.organization_id, { communication_status: 'active_conversation' });
      }
      this.logger.log({
        category: 'workflow',
        action: 'reply_detected',
        entityType: 'thread',
        entityId: thread.id,
        status: 'info',
        message: `Reply detected on thread #${thread.id} via ${resolution.matchedBy}; cancelled ${cancelled} pending follow-up(s)`,
        details: { matchedBy: resolution.matchedBy, cancelledFollowUps: cancelled },
      });
    }

    // 6. Gemini Intelligence Classification for inbound emails
    let classified = false;
    let classification: EmailClassification | null = null;
    if (direction === 'inbound' && (options.autoClassify ?? true)) {
      try {
        const priorMessages = this.repo.getThreadMessages(thread.id).filter((m) => m.id !== message.id);
        classification = await this.gemini.classifyEmail({
          fromEmail: email.fromEmail,
          fromName: email.fromName,
          subject: email.subject,
          textBody: email.textBody,
          threadHistory: priorMessages,
        });
        classified = true;
        this.repo.updateMessageClassification(message.id, classification as unknown as Record<string, unknown>);

        // Enrich CRM organization & contact from Gemini extraction
        let orgId = contact.organization_id;
        if (classification.organizationName) {
          const org = this.repo.upsertOrganization({
            name: classification.organizationName,
            domain: extractDomain(email.fromEmail),
            category: classification.organizationCategory,
            communication_status: isReply ? 'active_conversation' : 'inbound_inquiry',
          });
          orgId = org.id;
        }
        this.repo.upsertContact({
          email: email.fromEmail,
          name: classification.contactName || email.fromName,
          organization_id: orgId,
          role: classification.contactRole,
          phone: classification.phone,
        });

        this.repo.updateThread(thread.id, {
          organization_id: orgId,
          priority: classification.priority,
          intent: classification.intent,
          required_action: classification.requiredAction,
          summary: classification.summary,
          sentiment: classification.sentiment,
        });
      } catch {
        // Already logged by GeminiService; keep email ingested safely without crashing sync
      }
    }

    // 7. Automatically schedule a 14-day (two-week) follow-up alert for every received email awaiting a reply
    if (
      direction === 'inbound' &&
      classification?.intent !== 'spam_irrelevant' &&
      classification?.intent !== 'automated_notification' &&
      !this.repo.hasOpenFollowUpForThread(thread.id)
    ) {
      const receivedMs = new Date(email.dateIso).getTime();
      const baseMs = Number.isNaN(receivedMs) ? Date.now() : receivedMs;
      const dueIso = new Date(baseMs + 14 * 86400 * 1000).toISOString();
      const fu = this.repo.createFollowUp({
        thread_id: thread.id,
        contact_id: contact.id,
        organization_id: contact.organization_id,
        due_at: dueIso,
        reason: '14-Day Alert: Received email with no reply yet',
      });
      if (baseMs + 14 * 86400 * 1000 <= Date.now()) {
        this.repo.updateFollowUp(fu.id, { status: 'due' });
      }
    }

    // 8. Optionally generate an AI reply draft into Pending Approval (NEVER auto-sent!)
    let draftCreated = false;
    if (
      direction === 'inbound' &&
      options.autoDraftReplies &&
      classification?.requiresReply &&
      classification.intent !== 'spam_irrelevant' &&
      classification.intent !== 'automated_notification'
    ) {
      try {
        await this.workflow.generateAiReplyDraft(thread.id);
        draftCreated = true;
      } catch (err) {
        this.logger.log({
          category: 'gemini',
          action: 'auto_draft_reply',
          entityType: 'thread',
          entityId: thread.id,
          status: 'warning',
          message: `Skipped auto-drafting reply for thread #${thread.id}: ${redactString(err instanceof Error ? err.message : String(err))}`,
        });
      }
    }

    return {
      duplicate: false,
      message,
      thread: this.repo.getThreadById(thread.id) ?? thread,
      isReply,
      classified,
      draftCreated,
    };
  }
}
