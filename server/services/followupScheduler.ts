import { AppConfig } from '../config/env.js';
import { CrmRepository, DraftRow, FollowUpRow } from '../db/repository.js';
import { GeminiService } from '../ai/geminiService.js';
import { AuditLogger } from '../security/logger.js';
import { redactString } from '../security/redactor.js';
import { buildReplyHeaders } from '../email/threading.js';
import { computeContentHash, createIdempotencyKey } from '../email/dedup.js';

export class FollowUpScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly config: AppConfig,
    private readonly repo: CrmRepository,
    private readonly gemini: GeminiService,
    private readonly logger: AuditLogger
  ) {}

  public start(): void {
    if (this.timer) return;
    const ms = this.config.FOLLOWUP_CHECK_INTERVAL_SECONDS * 1000;
    this.timer = setInterval(() => {
      void this.processDueFollowUps();
    }, ms);
    this.timer.unref?.();
    this.logger.log({
      category: 'followup',
      action: 'scheduler_start',
      status: 'info',
      message: `Follow-up scheduler started (interval ${this.config.FOLLOWUP_CHECK_INTERVAL_SECONDS}s)`,
    });
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Scans all received emails that have not been replied to yet and ensures
   * a 14-day (two-week) follow-up alert exists (marked `due` immediately once 14 days pass).
   */
  public scanUnansweredTwoWeekEmails(): { alertsCreated: number; overdueCount: number } {
    const unanswered = this.repo.findUnansweredReceivedThreads();
    let alertsCreated = 0;
    let overdueCount = 0;
    const nowMs = Date.now();
    const FOURTEEN_DAYS_MS = 14 * 86400 * 1000;

    for (const item of unanswered) {
      const receivedMs = new Date(item.last_inbound_at).getTime();
      const baseMs = Number.isNaN(receivedMs) ? nowMs : receivedMs;
      const dueMs = baseMs + FOURTEEN_DAYS_MS;
      const isOverdue = dueMs <= nowMs;
      if (isOverdue) overdueCount++;

      if (!this.repo.hasOpenFollowUpForThread(item.thread_id)) {
        const fu = this.repo.createFollowUp({
          thread_id: item.thread_id,
          contact_id: item.contact_id,
          organization_id: item.organization_id,
          due_at: new Date(dueMs).toISOString(),
          reason: isOverdue
            ? `14-Day Alert (${item.days_unanswered}d overdue): Received email with no reply yet`
            : '14-Day Alert: Received email with no reply yet',
        });
        if (isOverdue) {
          this.repo.updateFollowUp(fu.id, { status: 'due' });
        }
        alertsCreated++;
      }
    }

    if (alertsCreated > 0 || overdueCount > 0) {
      this.logger.log({
        category: 'followup',
        action: 'scan_14d_unanswered',
        status: overdueCount > 0 ? 'warning' : 'info',
        message: `14-day unanswered scan: ${alertsCreated} new reminder(s) scheduled, ${overdueCount} received email(s) overdue >= 14 days without reply`,
      });
    }

    return { alertsCreated, overdueCount };
  }

  /**
   * Finds due follow-ups and prepares AI follow-up drafts in `pending_approval`.
   * NEVER auto-sends without human approval.
   */
  public async processDueFollowUps(): Promise<{ processed: number; draftsPrepared: number; overdueUnanswered: number }> {
    if (this.running) return { processed: 0, draftsPrepared: 0, overdueUnanswered: 0 };
    this.running = true;
    let processed = 0;
    let draftsPrepared = 0;
    let overdueUnanswered = 0;

    try {
      const scan = this.scanUnansweredTwoWeekEmails();
      overdueUnanswered = scan.overdueCount;
      const dueList = this.repo.findDueFollowUps();
      for (const fu of dueList) {
        processed++;
        try {
          await this.prepareDraftForFollowUp(fu);
          draftsPrepared++;
        } catch (err) {
          this.repo.updateFollowUp(fu.id, { status: 'due' });
          this.logger.log({
            category: 'followup',
            action: 'prepare_draft',
            entityType: 'follow_up',
            entityId: fu.id,
            status: 'warning',
            message: `Follow-up #${fu.id} is due; could not auto-generate AI draft: ${redactString(err instanceof Error ? err.message : String(err))}`,
          });
        }
      }
    } finally {
      this.running = false;
    }

    return { processed, draftsPrepared, overdueUnanswered };
  }

  public async prepareDraftForFollowUp(fu: FollowUpRow): Promise<DraftRow> {
    const thread = this.repo.getThreadById(fu.thread_id);
    if (!thread) throw new Error(`Thread #${fu.thread_id} not found for follow-up #${fu.id}`);
    const messages = this.repo.getThreadMessages(fu.thread_id);
    const contact = fu.contact_id ? this.repo.getContactById(fu.contact_id) : null;
    const organization = fu.organization_id ? this.repo.getOrganizationById(fu.organization_id) : null;

    const toEmail = contact?.email ?? thread.contact_email;
    if (!toEmail) throw new Error(`No recipient email for follow-up #${fu.id}`);

    const generated = await this.gemini.generateFollowUpDraft({
      thread,
      messages,
      reason: fu.reason,
      organization,
      contact,
    });

    const { inReplyTo, references } = buildReplyHeaders(this.repo, thread.id);
    const contentHash = computeContentHash({
      toEmail,
      subject: generated.subject,
      textBody: generated.textBody,
    });

    const draft = this.repo.createDraft({
      thread_id: thread.id,
      contact_id: contact?.id ?? null,
      organization_id: organization?.id ?? null,
      draft_type: 'followup',
      to_email: toEmail,
      subject: generated.subject,
      text_body: generated.textBody,
      html_body: generated.htmlBody,
      in_reply_to: inReplyTo,
      references_header: references,
      ai_reasoning: generated.reasoning,
      approval_status: 'pending_approval',
      idempotency_key: createIdempotencyKey(`followup_${fu.id}`),
      content_hash: contentHash,
      schedule_followup_days: generated.suggestedFollowupDays,
    });

    this.repo.updateFollowUp(fu.id, {
      status: 'draft_ready',
      draft_id: draft.id,
      ai_suggested_angle: generated.reasoning,
    });

    this.logger.log({
      category: 'followup',
      action: 'draft_ready',
      entityType: 'follow_up',
      entityId: fu.id,
      status: 'success',
      message: `Prepared AI follow-up draft #${draft.id} for follow-up #${fu.id} (pending human approval)`,
    });

    return draft;
  }
}
