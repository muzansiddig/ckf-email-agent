import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AppConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { CrmRepository } from '../db/repository.js';
import { ImapService } from '../email/imapService.js';
import { SmtpService } from '../email/smtpService.js';
import { EmailSyncManager } from '../email/syncManager.js';
import { GeminiService } from '../ai/geminiService.js';
import { ApprovalRequiredError, WorkflowService } from '../services/workflowService.js';
import { FollowUpScheduler } from '../services/followupScheduler.js';
import { DEFAULT_CKFF_SHEET_URL, SheetCampaignService } from '../services/sheetCampaignService.js';
import { GeminiChatService } from '../ai/geminiChatService.js';
import { DuplicateEmailError } from '../email/dedup.js';
import { redactString } from '../security/redactor.js';

export interface ApiDeps {
  config: AppConfig;
  secrets: SecretsManager;
  repo: CrmRepository;
  imap: ImapService;
  smtp: SmtpService;
  gemini: GeminiService;
  syncManager: EmailSyncManager;
  workflow: WorkflowService;
  followupScheduler: FollowUpScheduler;
  sheetCampaign: SheetCampaignService;
  geminiChat: GeminiChatService;
}

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

const createDraftSchema = z.object({
  toEmail: z.string().email(),
  ccEmails: z.array(z.string().email()).optional(),
  contactName: z.string().optional(),
  organizationName: z.string().optional(),
  organizationCategory: z.string().optional(),
  subject: z.string().optional(),
  textBody: z.string().optional(),
  htmlBody: z.string().optional(),
  useAi: z.boolean().optional(),
  aiGoal: z.string().optional(),
  aiTone: z.string().optional(),
  threadId: z.number().int().positive().nullable().optional(),
  draftType: z.enum(['reply', 'outbound', 'followup']).optional(),
  scheduleFollowupDays: z.number().int().min(1).max(180).nullable().optional(),
  scheduleFollowupDate: z.string().nullable().optional(),
  submitForApproval: z.boolean().optional(),
  syncToImapDrafts: z.boolean().optional(),
});

const updateDraftSchema = z.object({
  toEmail: z.string().email().optional(),
  ccEmails: z.array(z.string().email()).optional(),
  subject: z.string().min(1).optional(),
  textBody: z.string().min(1).optional(),
  htmlBody: z.string().optional(),
  approvalStatus: z.enum(['draft', 'pending_approval']).optional(),
  scheduleFollowupDays: z.number().int().min(1).max(180).nullable().optional(),
});

const createFollowupSchema = z.object({
  threadId: z.number().int().positive(),
  dueAt: z.string().min(8),
  reason: z.string().min(1),
});

const updateFollowupSchema = z.object({
  dueAt: z.string().optional(),
  status: z.enum(['scheduled', 'due', 'draft_ready', 'completed', 'cancelled', 'snoozed']).optional(),
  reason: z.string().optional(),
});

const createOrgSchema = z.object({
  name: z.string().min(1),
  domain: z.string().nullable().optional(),
  category: z.string().optional(),
  website: z.string().nullable().optional(),
  communication_status: z.string().optional(),
  notes: z.string().optional(),
});

const createContactSchema = z.object({
  email: z.string().email(),
  name: z.string().optional(),
  organization_id: z.number().int().positive().nullable().optional(),
  role: z.string().optional(),
  phone: z.string().optional(),
  communication_status: z.string().optional(),
  notes: z.string().optional(),
});

export function createApiRouter(deps: ApiDeps): Router {
  const router = Router();

  // ==================== HEALTH & DIAGNOSTICS ====================

  router.get('/health', (_req, res) => {
    // Keep 14-day unanswered received email alerts up to date
    deps.followupScheduler.scanUnansweredTwoWeekEmails();
    const syncState = deps.repo.getSyncState('INBOX');
    const unansweredReceived = deps.repo.findUnansweredReceivedThreads();
    const overdueTwoWeekAlerts = unansweredReceived.filter((u) => u.days_unanswered >= 14);
    res.json({
      status: 'ok',
      account: {
        email: deps.config.EMAIL_ADDRESS,
        displayName: deps.config.EMAIL_DISPLAY_NAME,
        smtpHost: deps.config.SMTP_HOST,
        smtpPort: deps.config.SMTP_PORT,
        smtpSecure: deps.config.SMTP_SECURE,
        imapHost: deps.config.IMAP_HOST,
        imapPort: deps.config.IMAP_PORT,
        imapSecure: deps.config.IMAP_SECURE,
        geminiModel: deps.config.GEMINI_MODEL,
      },
      secrets: deps.secrets.getSafeStatus(),
      sync: {
        ...syncState,
        syncInProgress: deps.syncManager.isSyncing(),
      },
      metrics: deps.repo.getDashboardMetrics(),
      twoWeekAlerts: overdueTwoWeekAlerts,
      upcomingTwoWeekReminders: unansweredReceived.filter((u) => u.days_unanswered < 14),
      adminName: deps.config.DASHBOARD_ADMIN_NAME,
    });
  });

  router.post(
    '/diagnostics/test-connections',
    asyncHandler(async (_req, res) => {
      const [imapResult, smtpResult, geminiResult] = await Promise.all([
        deps.secrets.hasEmailPassword()
          ? deps.imap.verifyConnection()
          : Promise.resolve({ ok: false, latencyMs: 0, error: 'EMAIL_PASSWORD not configured' }),
        deps.secrets.hasEmailPassword()
          ? deps.smtp.verifyConnection()
          : Promise.resolve({ ok: false, latencyMs: 0, error: 'EMAIL_PASSWORD not configured' }),
        deps.secrets.hasGeminiApiKey()
          ? deps.gemini.verifyConnection()
          : Promise.resolve({ ok: false, model: deps.config.GEMINI_MODEL, latencyMs: 0, error: 'GEMINI_API_KEY not configured' }),
      ]);
      res.json({ imap: imapResult, smtp: smtpResult, gemini: geminiResult });
    })
  );

  // Write-only local encrypted vault setup (never returns secret values)
  router.post(
    '/setup/credentials',
    asyncHandler(async (req, res) => {
      const schema = z.object({
        emailPassword: z.string().min(1).optional(),
        geminiApiKey: z.string().min(1).optional(),
      });
      const body = schema.parse(req.body);
      if (!body.emailPassword && !body.geminiApiKey) {
        res.status(400).json({ error: 'Provide emailPassword and/or geminiApiKey.' });
        return;
      }
      const status = deps.secrets.saveToVault({
        emailPassword: body.emailPassword,
        geminiApiKey: body.geminiApiKey,
      });
      if (status.hasEmailPassword) {
        deps.syncManager.startPolling();
      }
      if (status.hasGeminiApiKey) {
        deps.followupScheduler.start();
      }
      res.json({ ok: true, secrets: status });
    })
  );

  // Live End-to-End Verification against mail.canadakidsfestival.com & Gemini API
  router.post(
    '/diagnostics/run-e2e',
    asyncHandler(async (req, res) => {
      const schema = z.object({
        testRecipientEmail: z.string().email(),
      });
      const { testRecipientEmail } = schema.parse(req.body);
      const steps: Array<{ step: string; ok: boolean; detail: string }> = [];

      const imapRes = await deps.imap.verifyConnection();
      steps.push({
        step: 'IMAP SSL/TLS Auth (993)',
        ok: imapRes.ok,
        detail: imapRes.ok
          ? `Connected in ${imapRes.latencyMs}ms (${imapRes.inboxMessages ?? 0} messages in INBOX)`
          : imapRes.error || 'Failed',
      });
      if (!imapRes.ok) {
        res.json({ ok: false, steps });
        return;
      }

      const smtpRes = await deps.smtp.verifyConnection();
      steps.push({
        step: 'SMTP SSL/TLS Auth (465)',
        ok: smtpRes.ok,
        detail: smtpRes.ok ? `Authenticated in ${smtpRes.latencyMs}ms` : smtpRes.error || 'Failed',
      });
      if (!smtpRes.ok) {
        res.json({ ok: false, steps });
        return;
      }

      const geminiRes = await deps.gemini.verifyConnection();
      steps.push({
        step: `Google Gemini API (${deps.config.GEMINI_MODEL})`,
        ok: geminiRes.ok,
        detail: geminiRes.ok ? `Verified in ${geminiRes.latencyMs}ms` : geminiRes.error || 'Failed',
      });
      if (!geminiRes.ok) {
        res.json({ ok: false, steps });
        return;
      }

      // Create draft -> verify unapproved send is blocked -> human approve & send -> verify dedup blocks resend
      const draft = await deps.workflow.createOutboundDraft({
        toEmail: testRecipientEmail,
        contactName: 'Authorized E2E Tester',
        organizationName: 'Canada Kids Festival QA',
        useAi: true,
        aiGoal: `Send a brief live end-to-end verification email from organizations@canadakidsfestival.com confirming SMTP/IMAP/Gemini integration. Timestamp: ${new Date().toISOString()}. Invite the recipient to reply to test conversation threading.`,
      });

      let approvalBlocked = false;
      try {
        await deps.workflow.sendApprovedDraft(draft.id);
      } catch (err) {
        if (err instanceof ApprovalRequiredError) approvalBlocked = true;
      }
      steps.push({
        step: 'Human Approval Gate',
        ok: approvalBlocked,
        detail: approvalBlocked
          ? `Blocked unapproved send of draft #${draft.id}`
          : 'Approval gate did not block unapproved draft',
      });

      const sendResult = await deps.workflow.approveAndSendDraft(draft.id, deps.config.DASHBOARD_ADMIN_NAME);
      steps.push({
        step: 'Live SMTP Email Delivery',
        ok: sendResult.smtp.accepted.length > 0,
        detail: `Delivered to ${sendResult.smtp.accepted.join(', ')} | Message-ID: ${sendResult.smtp.messageId} | ${sendResult.smtp.response}`,
      });

      const dupDraft = await deps.workflow.createOutboundDraft({
        toEmail: testRecipientEmail,
        subject: sendResult.draft.subject,
        textBody: sendResult.draft.text_body,
        useAi: false,
      });
      deps.workflow.approveDraft(dupDraft.id, deps.config.DASHBOARD_ADMIN_NAME);
      let dupBlocked = false;
      try {
        await deps.workflow.sendApprovedDraft(dupDraft.id);
      } catch (err) {
        if (err instanceof DuplicateEmailError) dupBlocked = true;
      }
      steps.push({
        step: 'Duplicate Send Prevention',
        ok: dupBlocked,
        detail: dupBlocked ? 'Blocked accidental duplicate resend' : 'Duplicate resend was not blocked',
      });

      res.json({
        ok: steps.every((s) => s.ok),
        steps,
        sentHeaders: sendResult.smtp.headers,
      });
    })
  );

  // ==================== SYNC ====================

  router.post(
    '/sync',
    asyncHandler(async (req, res) => {
      const autoDraftReplies = req.body?.autoDraftReplies === true;
      const summary = await deps.syncManager.syncInbox({
        autoClassify: deps.secrets.hasGeminiApiKey(),
        autoDraftReplies: autoDraftReplies && deps.secrets.hasGeminiApiKey(),
      });
      res.json({ ok: summary.errors.length === 0, summary });
    })
  );

  // ==================== INBOX, SENT, THREADS ====================

  router.get('/inbox', (req, res) => {
    const priority = typeof req.query.priority === 'string' ? req.query.priority : undefined;
    const intent = typeof req.query.intent === 'string' ? req.query.intent : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    res.json({ messages: deps.repo.listInboxMessages({ priority, intent, search }) });
  });

  router.get('/sent', (_req, res) => {
    res.json({ messages: deps.repo.listSentMessages() });
  });

  router.get('/threads', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    const onlyReplies = req.query.onlyReplies === 'true';
    res.json({ threads: deps.repo.listThreads({ status, onlyReplies }) });
  });

  router.get('/threads/:id', (req, res) => {
    const id = Number(req.params.id);
    const thread = deps.repo.getThreadById(id);
    if (!thread) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }
    const messages = deps.repo.getThreadMessages(id);
    const drafts = deps.repo.listDrafts().filter((d) => d.thread_id === id);
    const followUps = deps.repo.listFollowUps().filter((f) => f.thread_id === id);
    const organization = thread.organization_id ? deps.repo.getOrganizationById(thread.organization_id) : null;
    const contact = thread.contact_id ? deps.repo.getContactById(thread.contact_id) : null;
    res.json({ thread, messages, drafts, followUps, organization, contact });
  });

  router.post('/threads/:id/read', (req, res) => {
    const id = Number(req.params.id);
    deps.repo.markThreadRead(id);
    res.json({ ok: true });
  });

  router.post(
    '/threads/:id/ai-reply',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      const instructions = typeof req.body?.instructions === 'string' ? req.body.instructions : undefined;
      const draft = await deps.workflow.generateAiReplyDraft(id, instructions);
      res.status(201).json({ draft });
    })
  );

  // ==================== DRAFTS & HUMAN APPROVAL GATE ====================

  router.get('/drafts', (req, res) => {
    const statusParam = typeof req.query.status === 'string' ? req.query.status : undefined;
    const statuses = statusParam
      ? (statusParam.split(',').map((s) => s.trim()) as Array<
          'draft' | 'pending_approval' | 'approved' | 'rejected' | 'sending' | 'sent' | 'failed'
        >)
      : undefined;
    res.json({ drafts: deps.repo.listDrafts(statuses) });
  });

  router.post(
    '/drafts',
    asyncHandler(async (req, res) => {
      const payload = createDraftSchema.parse(req.body);
      const draft = await deps.workflow.createOutboundDraft(payload);
      res.status(201).json({ draft });
    })
  );

  router.patch('/drafts/:id', (req, res) => {
    const id = Number(req.params.id);
    const payload = updateDraftSchema.parse(req.body);
    const draft = deps.workflow.updateDraft(id, payload);
    res.json({ draft });
  });

  router.delete('/drafts/:id', (req, res) => {
    const id = Number(req.params.id);
    const deleted = deps.repo.deleteDraft(id);
    if (!deleted) {
      res.status(400).json({ error: 'Draft not found or cannot be deleted once sending/sent.' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/drafts/:id/approve', (req, res) => {
    const id = Number(req.params.id);
    const approver =
      typeof req.body?.approvedBy === 'string' && req.body.approvedBy.trim()
        ? req.body.approvedBy.trim()
        : deps.config.DASHBOARD_ADMIN_NAME;
    const draft = deps.workflow.approveDraft(id, approver);
    res.json({ draft });
  });

  router.post('/drafts/:id/reject', (req, res) => {
    const id = Number(req.params.id);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Rejected by reviewer';
    const draft = deps.workflow.rejectDraft(id, reason);
    res.json({ draft });
  });

  router.post(
    '/drafts/:id/send',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      const allowDuplicateOverride = req.body?.allowDuplicateOverride === true;
      const result = await deps.workflow.sendApprovedDraft(id, { allowDuplicateOverride });
      res.json({
        ok: true,
        draft: result.draft,
        message: result.message,
        delivery: {
          messageId: result.smtp.messageId,
          accepted: result.smtp.accepted,
          rejected: result.smtp.rejected,
          response: result.smtp.response,
          attempts: result.smtp.attempts,
        },
      });
    })
  );

  router.post(
    '/drafts/:id/approve-and-send',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      const approver =
        typeof req.body?.approvedBy === 'string' && req.body.approvedBy.trim()
          ? req.body.approvedBy.trim()
          : deps.config.DASHBOARD_ADMIN_NAME;
      const allowDuplicateOverride = req.body?.allowDuplicateOverride === true;
      const result = await deps.workflow.approveAndSendDraft(id, approver, { allowDuplicateOverride });
      res.json({
        ok: true,
        draft: result.draft,
        message: result.message,
        delivery: {
          messageId: result.smtp.messageId,
          accepted: result.smtp.accepted,
          rejected: result.smtp.rejected,
          response: result.smtp.response,
          attempts: result.smtp.attempts,
        },
      });
    })
  );

  // ==================== FOLLOW-UPS ====================

  router.get('/followups', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : undefined;
    res.json({ followUps: deps.repo.listFollowUps(status) });
  });

  router.post('/followups', (req, res) => {
    const payload = createFollowupSchema.parse(req.body);
    const thread = deps.repo.getThreadById(payload.threadId);
    if (!thread) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }
    const followUp = deps.repo.createFollowUp({
      thread_id: thread.id,
      contact_id: thread.contact_id,
      organization_id: thread.organization_id,
      due_at: payload.dueAt,
      reason: payload.reason,
    });
    res.status(201).json({ followUp });
  });

  router.patch('/followups/:id', (req, res) => {
    const id = Number(req.params.id);
    const payload = updateFollowupSchema.parse(req.body);
    const followUp = deps.repo.updateFollowUp(id, {
      due_at: payload.dueAt,
      status: payload.status,
      reason: payload.reason,
      completed_at: payload.status === 'completed' || payload.status === 'cancelled' ? new Date().toISOString() : undefined,
    });
    if (!followUp) {
      res.status(404).json({ error: 'Follow-up not found' });
      return;
    }
    res.json({ followUp });
  });

  router.post(
    '/followups/:id/generate-draft',
    asyncHandler(async (req, res) => {
      const id = Number(req.params.id);
      const fu = deps.repo.getFollowUpById(id);
      if (!fu) {
        res.status(404).json({ error: 'Follow-up not found' });
        return;
      }
      const draft = await deps.followupScheduler.prepareDraftForFollowUp(fu);
      res.status(201).json({ draft });
    })
  );

  router.post(
    '/followups/process-due',
    asyncHandler(async (_req, res) => {
      const result = await deps.followupScheduler.processDueFollowUps();
      res.json({ ok: true, ...result });
    })
  );

  // ==================== CRM (ORGANIZATIONS & CONTACTS) ====================

  router.get('/organizations', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    res.json({ organizations: deps.repo.listOrganizations(search) });
  });

  router.post('/organizations', (req, res) => {
    const payload = createOrgSchema.parse(req.body);
    const organization = deps.repo.upsertOrganization(payload);
    res.status(201).json({ organization });
  });

  router.patch('/organizations/:id', (req, res) => {
    const id = Number(req.params.id);
    const payload = createOrgSchema.partial().parse(req.body);
    const organization = deps.repo.updateOrganization(id, payload);
    if (!organization) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }
    res.json({ organization });
  });

  router.get('/contacts', (req, res) => {
    const search = typeof req.query.search === 'string' ? req.query.search : undefined;
    res.json({ contacts: deps.repo.listContacts(search) });
  });

  router.post('/contacts', (req, res) => {
    const payload = createContactSchema.parse(req.body);
    const contact = deps.repo.upsertContact(payload);
    res.status(201).json({ contact });
  });

  // ==================== GOOGLE SHEETS CAMPAIGN & VERIFICATION ====================

  router.get('/sheets/summary', (_req, res) => {
    const summary = deps.repo.getSheetCampaignSummary();
    res.json({ ...summary, defaultSheetUrl: DEFAULT_CKFF_SHEET_URL });
  });

  router.get('/sheets/contacts', (req, res) => {
    const verificationStatus =
      typeof req.query.verificationStatus === 'string' && req.query.verificationStatus
        ? req.query.verificationStatus
        : undefined;
    const campaignStatus =
      typeof req.query.campaignStatus === 'string' && req.query.campaignStatus
        ? req.query.campaignStatus
        : undefined;
    const search = typeof req.query.search === 'string' && req.query.search ? req.query.search : undefined;
    const limit = Number(req.query.limit) || 100;
    const offset = Number(req.query.offset) || 0;
    const result = deps.repo.listSheetContacts({ verificationStatus, campaignStatus, search, limit, offset });
    res.json(result);
  });

  router.post(
    '/sheets/sync',
    asyncHandler(async (req, res) => {
      const schema = z.object({
        sheetUrl: z.string().url().optional(),
        checkImapSent: z.boolean().optional(),
        verifyMx: z.boolean().optional(),
      });
      const body = schema.parse(req.body ?? {});
      const targetUrl = body.sheetUrl || DEFAULT_CKFF_SHEET_URL;
      const stats = await deps.sheetCampaign.syncAndVerifyGoogleSheet(targetUrl, {
        checkImapSent: body.checkImapSent ?? deps.secrets.hasEmailPassword(),
        verifyMx: body.verifyMx ?? true,
      });
      res.json({ ok: true, stats });
    })
  );

  router.post('/sheets/contacts/:id/verify', (req, res) => {
    const id = Number(req.params.id);
    const contact = deps.sheetCampaign.humanVerifyRow(id);
    res.json({ contact });
  });

  router.post(
    '/sheets/generate-drafts',
    asyncHandler(async (req, res) => {
      const schema = z.object({
        rowIds: z.array(z.number().int().positive()).min(1).max(25),
        followupDate: z.string().nullable().optional(),
        followupDays: z.number().int().min(1).max(180).nullable().optional(),
        campaignInstructions: z.string().optional(),
        saveAsDraft: z.boolean().optional(),
        syncToImapDrafts: z.boolean().optional(),
      });
      const body = schema.parse(req.body);
      const result = await deps.sheetCampaign.generatePersonalizedCampaignDrafts({
        ...body,
        saveAsDraft: body.saveAsDraft ?? true,
        syncToImapDrafts: body.syncToImapDrafts ?? deps.secrets.hasEmailPassword(),
      });
      res.status(201).json({ ok: true, ...result });
    })
  );

  router.post(
    '/sheets/generate-template-drafts',
    asyncHandler(async (req, res) => {
      const schema = z.object({
        rowIds: z.array(z.number().int().positive()).optional(),
        replaceExistingDrafts: z.boolean().optional(),
        followupDays: z.number().int().min(1).max(180).optional(),
        syncToCpanelDrafts: z.boolean().optional(),
        maxImapSync: z.number().int().min(0).max(1000).optional(),
      });
      const body = schema.parse(req.body ?? {});
      const result = await deps.sheetCampaign.generateOfficialTemplateDraftsForEligible({
        ...body,
        syncToCpanelDrafts: body.syncToCpanelDrafts ?? deps.secrets.hasEmailPassword(),
      });
      res.status(201).json({ ok: true, ...result });
    })
  );

  // ==================== FLOATING GEMINI AI COPILOT CHAT ====================

  router.post(
    '/chat',
    asyncHandler(async (req, res) => {
      const schema = z.object({
        message: z.string().min(1).max(4000),
        history: z
          .array(
            z.object({
              role: z.enum(['user', 'assistant']),
              content: z.string(),
            })
          )
          .max(20)
          .optional(),
      });
      const body = schema.parse(req.body);
      const result = await deps.geminiChat.chat(body);
      res.json(result);
    })
  );

  // ==================== AUDIT LOGS ====================

  router.get('/logs', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    res.json({ logs: deps.repo.listAuditLogs(limit, category) });
  });

  // ==================== ERROR HANDLER (STRICT SECRET REDACTION) ====================

  router.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: 'Validation failed', details: err.flatten() });
      return;
    }
    if (err instanceof ApprovalRequiredError) {
      res.status(403).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof DuplicateEmailError) {
      res.status(409).json({
        error: err.message,
        code: err.code,
        existingMessageId: err.existingMessageId,
        existingSentAt: err.existingSentAt,
      });
      return;
    }
    const safeMsg = redactString(err instanceof Error ? err.message : String(err));
    res.status(500).json({ error: safeMsg });
  });

  return router;
}
