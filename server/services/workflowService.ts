import { AppConfig } from '../config/env.js';
import { CrmRepository, DraftRow, MessageRow } from '../db/repository.js';
import { AuditLogger } from '../security/logger.js';
import { redactString } from '../security/redactor.js';
import { GeminiService } from '../ai/geminiService.js';
import { SmtpService, SmtpSendResult } from '../email/smtpService.js';
import { ImapService } from '../email/imapService.js';
import { buildReplyHeaders, resolveOrCreateThread } from '../email/threading.js';
import { computeContentHash, createIdempotencyKey, DuplicateGuard } from '../email/dedup.js';

export class ApprovalRequiredError extends Error {
  public readonly code = 'HUMAN_APPROVAL_REQUIRED';
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalRequiredError';
  }
}

export class WorkflowService {
  constructor(
    private readonly config: AppConfig,
    private readonly repo: CrmRepository,
    private readonly smtp: SmtpService,
    private readonly imap: ImapService,
    private readonly gemini: GeminiService,
    private readonly dedup: DuplicateGuard,
    private readonly logger: AuditLogger
  ) {}

  /**
   * Generates a personalized AI reply draft for a thread and queues it in `pending_approval`.
   */
  public async generateAiReplyDraft(
    threadId: number,
    humanInstructions?: string
  ): Promise<DraftRow> {
    const thread = this.repo.getThreadById(threadId);
    if (!thread) throw new Error(`Thread #${threadId} not found.`);
    const messages = this.repo.getThreadMessages(threadId);
    if (messages.length === 0) throw new Error(`Thread #${threadId} has no messages.`);

    const contact = thread.contact_id ? this.repo.getContactById(thread.contact_id) : null;
    const organization = thread.organization_id ? this.repo.getOrganizationById(thread.organization_id) : null;

    const latestInbound = [...messages].reverse().find((m) => m.direction === 'inbound');
    const toEmail = latestInbound?.from_email ?? contact?.email;
    if (!toEmail) throw new Error(`Could not determine recipient email for thread #${threadId}.`);

    const generated = await this.gemini.generateReplyDraft({
      thread,
      messages,
      organization,
      contact,
      humanInstructions,
    });

    const { inReplyTo, references } = buildReplyHeaders(this.repo, threadId);
    const contentHash = computeContentHash({
      toEmail,
      subject: generated.subject,
      textBody: generated.textBody,
    });

    const draft = this.repo.createDraft({
      thread_id: threadId,
      contact_id: contact?.id ?? null,
      organization_id: organization?.id ?? null,
      draft_type: 'reply',
      to_email: toEmail,
      subject: generated.subject,
      text_body: generated.textBody,
      html_body: generated.htmlBody,
      in_reply_to: inReplyTo,
      references_header: references,
      ai_reasoning: generated.reasoning,
      approval_status: 'pending_approval',
      idempotency_key: createIdempotencyKey(`reply_t${threadId}`),
      content_hash: contentHash,
      schedule_followup_days: generated.suggestedFollowupDays,
    });

    this.logger.log({
      category: 'workflow',
      action: 'create_ai_reply_draft',
      entityType: 'draft',
      entityId: draft.id,
      status: 'success',
      message: `Created AI reply draft #${draft.id} for thread #${threadId} (pending human approval)`,
    });

    return draft;
  }

  /**
   * Creates a manual or AI-assisted outbound email draft and queues it for human approval.
   */
  public async createOutboundDraft(input: {
    toEmail: string;
    ccEmails?: string[];
    contactName?: string;
    organizationName?: string;
    organizationCategory?: string;
    subject?: string;
    textBody?: string;
    htmlBody?: string;
    useAi?: boolean;
    aiGoal?: string;
    aiTone?: string;
    threadId?: number | null;
    draftType?: 'reply' | 'outbound' | 'followup';
    scheduleFollowupDays?: number | null;
    scheduleFollowupDate?: string | null;
    submitForApproval?: boolean;
    syncToImapDrafts?: boolean;
  }): Promise<DraftRow> {
    const cleanEmail = input.toEmail.toLowerCase().trim();
    let org = input.organizationName
      ? this.repo.upsertOrganization({
          name: input.organizationName,
          category: input.organizationCategory,
        })
      : undefined;

    const contact = this.repo.upsertContact({
      email: cleanEmail,
      name: input.contactName,
      organization_id: org?.id ?? null,
    });
    if (!org && contact.organization_id) {
      org = this.repo.getOrganizationById(contact.organization_id);
    }

    let subject = input.subject?.trim() ?? '';
    let textBody = input.textBody?.trim() ?? '';
    let htmlBody = input.htmlBody ?? '';
    let aiReasoning = '';
    let followupDays = input.scheduleFollowupDays ?? null;

    if (input.useAi) {
      if (!input.aiGoal?.trim()) {
        throw new Error('aiGoal is required when useAi is true.');
      }
      const generated = await this.gemini.generateOutboundDraft({
        toEmail: cleanEmail,
        contactName: contact.name,
        organizationName: org?.name,
        organizationCategory: org?.category,
        organizationNotes: org?.notes,
        goal: input.aiGoal,
        tone: input.aiTone,
      });
      subject = subject || generated.subject;
      textBody = generated.textBody;
      htmlBody = generated.htmlBody;
      aiReasoning = generated.reasoning;
      if (followupDays === null) followupDays = generated.suggestedFollowupDays;
    }

    if (!subject || !textBody) {
      throw new Error('Subject and message body are required.');
    }

    let inReplyTo: string | null = null;
    let references: string | null = null;
    if (input.threadId) {
      const replyHeaders = buildReplyHeaders(this.repo, input.threadId);
      inReplyTo = replyHeaders.inReplyTo;
      references = replyHeaders.references;
    }

    const contentHash = computeContentHash({ toEmail: cleanEmail, subject, textBody });
    const draft = this.repo.createDraft({
      thread_id: input.threadId ?? null,
      contact_id: contact.id,
      organization_id: org?.id ?? contact.organization_id ?? null,
      draft_type: input.draftType ?? (input.threadId ? 'reply' : 'outbound'),
      to_email: cleanEmail,
      cc_emails: input.ccEmails ?? [],
      subject,
      text_body: textBody,
      html_body: htmlBody,
      in_reply_to: inReplyTo,
      references_header: references,
      ai_reasoning: aiReasoning,
      approval_status: input.submitForApproval === false ? 'draft' : 'pending_approval',
      idempotency_key: createIdempotencyKey(input.draftType ?? 'outbound'),
      content_hash: contentHash,
      schedule_followup_days: followupDays,
      schedule_followup_date: input.scheduleFollowupDate ?? null,
    });

    this.logger.log({
      category: 'workflow',
      action: 'create_draft',
      entityType: 'draft',
      entityId: draft.id,
      status: 'success',
      message: `Created ${draft.draft_type} draft #${draft.id} to ${cleanEmail} (${draft.approval_status})`,
    });

    // Optionally save a synchronized copy into cPanel Webmail INBOX.Drafts
    if (input.syncToImapDrafts) {
      try {
        const compiled = await this.smtp.compileRawMime({
          to: cleanEmail,
          cc: input.ccEmails ?? [],
          subject,
          text: textBody,
          html: htmlBody || undefined,
          inReplyTo,
          references,
        });
        await this.imap.appendToDraftsFolder(compiled.rawMime);
      } catch (err) {
        this.logger.log({
          category: 'imap',
          action: 'sync_draft_failed',
          entityType: 'draft',
          entityId: draft.id,
          status: 'warning',
          message: `Draft #${draft.id} saved in dashboard, but cPanel INBOX.Drafts sync skipped: ${redactString(err instanceof Error ? err.message : String(err))}`,
        });
      }
    }

    return draft;
  }

  public updateDraft(
    draftId: number,
    patch: {
      toEmail?: string;
      ccEmails?: string[];
      subject?: string;
      textBody?: string;
      htmlBody?: string;
      approvalStatus?: 'draft' | 'pending_approval';
      scheduleFollowupDays?: number | null;
    }
  ): DraftRow {
    const existing = this.repo.getDraftById(draftId);
    if (!existing) throw new Error(`Draft #${draftId} not found.`);

    const nextTo = patch.toEmail ?? existing.to_email;
    const nextSubject = patch.subject ?? existing.subject;
    const nextText = patch.textBody ?? existing.text_body;
    const nextHash = computeContentHash({ toEmail: nextTo, subject: nextSubject, textBody: nextText });

    const updated = this.repo.updateDraftContent(draftId, {
      to_email: nextTo,
      cc_emails: patch.ccEmails,
      subject: nextSubject,
      text_body: nextText,
      html_body: patch.htmlBody,
      content_hash: nextHash,
      approval_status: patch.approvalStatus,
      schedule_followup_days: patch.scheduleFollowupDays,
    });
    if (!updated) throw new Error(`Draft #${draftId} not found.`);
    return updated;
  }

  public approveDraft(draftId: number, approverName: string): DraftRow {
    const cleanApprover = approverName.trim();
    if (!cleanApprover) throw new Error('Approver identity is required for human approval.');
    const approved = this.repo.markDraftApproved(draftId, cleanApprover);
    this.logger.log({
      category: 'workflow',
      action: 'approve_draft',
      entityType: 'draft',
      entityId: draftId,
      status: 'success',
      message: `Draft #${draftId} approved by ${cleanApprover}`,
    });
    return approved;
  }

  public rejectDraft(draftId: number, reason: string): DraftRow {
    const rejected = this.repo.markDraftRejected(draftId, reason || 'Rejected by reviewer');
    this.logger.log({
      category: 'workflow',
      action: 'reject_draft',
      entityType: 'draft',
      entityId: draftId,
      status: 'info',
      message: `Draft #${draftId} rejected: ${reason || 'Rejected by reviewer'}`,
    });
    return rejected;
  }

  /**
   * Sends an EXPLICITLY HUMAN-APPROVED draft via authenticated SMTP.
   * Enforces:
   *  1. Human approval gate (draft MUST be `approved` with `approved_by` and `approved_at`).
   *  2. Atomic DB state lock (`approved -> sending`) to stop double-clicks / race conditions.
   *  3. Multi-layer duplicate guard (idempotency key + recipient/content cooldown window).
   *  4. SMTP delivery with retry/backoff, IMAP Sent archive, CRM update, and optional follow-up scheduling.
   */
  public async sendApprovedDraft(
    draftId: number,
    options: { allowDuplicateOverride?: boolean; appendToSent?: boolean } = {}
  ): Promise<{ draft: DraftRow; message: MessageRow; smtp: SmtpSendResult }> {
    const current = this.repo.getDraftById(draftId);
    if (!current) {
      throw new Error(`Draft #${draftId} not found.`);
    }
    if (current.approval_status !== 'approved' || !current.approved_by || !current.approved_at) {
      this.logger.log({
        category: 'security',
        action: 'block_unapproved_send',
        entityType: 'draft',
        entityId: draftId,
        status: 'warning',
        message: `Blocked send attempt for draft #${draftId}: current status is "${current.approval_status}" (human approval required)`,
      });
      throw new ApprovalRequiredError(
        `Human approval is required before sending draft #${draftId} (current status: ${current.approval_status}).`
      );
    }

    // Duplicate check BEFORE claiming/sending
    this.dedup.assertNotDuplicate({
      idempotencyKey: current.idempotency_key,
      toEmail: current.to_email,
      contentHash: current.content_hash,
      allowOverride: options.allowDuplicateOverride,
    });

    // Atomic state transition to prevent concurrent double-sending
    const claimed = this.repo.transaction(() => this.repo.claimApprovedDraftForSending(draftId));
    if (!claimed) {
      throw new Error(`Draft #${draftId} could not be claimed for sending (already sending or sent).`);
    }

    let ccList: string[] = [];
    try {
      ccList = JSON.parse(claimed.cc_emails || '[]') as string[];
    } catch {
      ccList = [];
    }

    try {
      const smtpResult = await this.smtp.sendMailWithRetry({
        to: claimed.to_email,
        cc: ccList,
        subject: claimed.subject,
        text: claimed.text_body,
        html: claimed.html_body || undefined,
        inReplyTo: claimed.in_reply_to,
        references: claimed.references_header,
      });

      const nowIso = new Date().toISOString();

      // Persist dedup record, outbound message, CRM state, and mark draft sent atomically
      const { sentDraft, outboundMessage, threadId } = this.repo.transaction(() => {
        const contact = this.repo.upsertContact({
          email: claimed.to_email,
          organization_id: claimed.organization_id,
          communication_status: 'contacted',
          last_contacted_at: nowIso,
        });

        let resolvedThreadId = claimed.thread_id;
        if (!resolvedThreadId) {
          const resolved = resolveOrCreateThread(this.repo, {
            subject: claimed.subject,
            messageId: smtpResult.messageId,
            inReplyTo: claimed.in_reply_to,
            references: claimed.references_header,
            contactId: contact.id,
            organizationId: contact.organization_id,
            timestampIso: nowIso,
            initialStatus: 'awaiting_reply',
          });
          resolvedThreadId = resolved.thread.id;
        } else {
          this.repo.updateThread(resolvedThreadId, {
            status: 'awaiting_reply',
            last_message_at: nowIso,
          });
        }

        if (contact.organization_id) {
          this.repo.updateOrganization(contact.organization_id, { communication_status: 'contacted' });
        }

        const msg = this.repo.insertMessage({
          thread_id: resolvedThreadId,
          message_id_header: smtpResult.messageId,
          in_reply_to: claimed.in_reply_to,
          references_header: claimed.references_header,
          direction: 'outbound',
          from_email: this.config.EMAIL_ADDRESS,
          from_name: this.config.EMAIL_DISPLAY_NAME,
          to_emails: [claimed.to_email],
          cc_emails: ccList,
          subject: claimed.subject,
          text_body: claimed.text_body,
          html_body: claimed.html_body,
          headers_json: smtpResult.headers,
          delivery_status: 'delivered_smtp',
          is_read: true,
          sent_at: nowIso,
        });

        this.dedup.recordSent({
          idempotencyKey: claimed.idempotency_key,
          toEmail: claimed.to_email,
          contentHash: claimed.content_hash,
          threadId: resolvedThreadId,
          draftId: claimed.id,
          smtpMessageId: smtpResult.messageId,
        });

        const updatedDraft = this.repo.markDraftSent(claimed.id, smtpResult.messageId, smtpResult.response);

        // If we are sending an outbound reply on an existing thread, resolve any open unanswered-inbound 14-day alert
        if (claimed.thread_id) {
          this.repo.cancelOpenFollowUpsForThread(
            claimed.thread_id,
            `Resolved: reply sent (${smtpResult.messageId})`
          );
        }

        // If this draft was generated for a follow-up, mark that follow-up completed
        const relatedFollowups = this.repo
          .listFollowUps()
          .filter((f) => f.draft_id === claimed.id && f.status !== 'completed');
        for (const fu of relatedFollowups) {
          this.repo.updateFollowUp(fu.id, { status: 'completed', completed_at: nowIso });
        }

        // Mark linked Google Sheet campaign contact as sent (and prevent future re-sends)
        this.repo.markSheetContactSentByDraftId(claimed.id);

        // Schedule next follow-up if an exact date or relative days were requested on the draft
        let dueAt: string | null = null;
        if (claimed.schedule_followup_date) {
          const parsedDate = new Date(claimed.schedule_followup_date);
          if (!Number.isNaN(parsedDate.getTime())) {
            dueAt = parsedDate.toISOString();
          }
        } else if (claimed.schedule_followup_days && claimed.schedule_followup_days > 0) {
          dueAt = new Date(Date.now() + claimed.schedule_followup_days * 86400 * 1000).toISOString();
        }
        if (dueAt) {
          this.repo.createFollowUp({
            thread_id: resolvedThreadId,
            contact_id: contact.id,
            organization_id: contact.organization_id,
            due_at: dueAt,
            reason: `Follow up if no response to "${claimed.subject}"`,
          });
        }

        return { sentDraft: updatedDraft, outboundMessage: msg, threadId: resolvedThreadId };
      });

      // Best-effort archive into cPanel IMAP Sent folder so Webmail reflects sent messages
      if (options.appendToSent !== false) {
        void this.imap.appendToSentFolder(smtpResult.rawMime);
      }

      this.logger.log({
        category: 'workflow',
        action: 'draft_sent',
        entityType: 'draft',
        entityId: sentDraft.id,
        status: 'success',
        message: `Approved draft #${sentDraft.id} sent to ${sentDraft.to_email} on thread #${threadId}`,
        details: { messageId: smtpResult.messageId, approvedBy: claimed.approved_by, threadId },
      });

      return { draft: sentDraft, message: outboundMessage, smtp: smtpResult };
    } catch (err) {
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      this.repo.markDraftFailed(claimed.id, safeErr, claimed.retry_count + 1);
      throw err;
    }
  }

  /**
   * Convenience operation for dashboard: approve AND send in one explicit human action.
   */
  public async approveAndSendDraft(
    draftId: number,
    approverName: string,
    options: { allowDuplicateOverride?: boolean; appendToSent?: boolean } = {}
  ): Promise<{ draft: DraftRow; message: MessageRow; smtp: SmtpSendResult }> {
    this.approveDraft(draftId, approverName);
    return this.sendApprovedDraft(draftId, options);
  }
}
