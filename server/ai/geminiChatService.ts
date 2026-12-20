import { GoogleGenAI, Type, FunctionDeclaration, Content } from '@google/genai';
import { AppConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { CrmRepository, DraftRow } from '../db/repository.js';
import { WorkflowService } from '../services/workflowService.js';
import { SheetCampaignService } from '../services/sheetCampaignService.js';
import { AuditLogger } from '../security/logger.js';
import { containsRegisteredSecret, redactString, sanitizeForPrompt } from '../security/redactor.js';
import { FESTIVAL_SYSTEM_CONTEXT } from './festivalContext.js';

export interface ChatMessageInput {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatActionResult {
  tool: string;
  ok: boolean;
  summary: string;
  draft?: DraftRow;
  delivery?: { messageId: string; response: string };
}

export interface ChatResponse {
  reply: string;
  actions: ChatActionResult[];
  createdDrafts: DraftRow[];
}

const CHAT_TOOLS: FunctionDeclaration[] = [
  {
    name: 'search_contacts_and_sheet',
    description:
      'Search organizations, contacts, and synced Google Sheet rows by name, email, category, or verification status (eligible, needs_review, blocked). Always call this before writing an email to verify data accuracy and check if we already emailed them.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        search: { type: Type.STRING, description: 'Search keyword (organization name, email, category, or interest)' },
        verificationStatus: {
          type: Type.STRING,
          enum: ['eligible', 'needs_review', 'blocked'],
          description: 'Optional filter for Google Sheet verification status',
        },
        limit: { type: Type.INTEGER, description: 'Max results to return (default 8, max 20)' },
      },
    },
  },
  {
    name: 'list_recent_inbox_and_drafts',
    description:
      'Get a summary of recent incoming inbox emails, existing drafts, pending approvals, sent messages, and follow-ups.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        includeInbox: { type: Type.BOOLEAN },
        includeDrafts: { type: Type.BOOLEAN },
        includeSent: { type: Type.BOOLEAN },
      },
    },
  },
  {
    name: 'write_email_to_drafts',
    description:
      'Create a personalized email and save it directly into Dashboard Drafts AND cPanel Webmail INBOX.Drafts (without sending yet). Automatically checks prior-send history so we never duplicate an email.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        toEmail: { type: Type.STRING, description: 'Recipient email address' },
        contactName: { type: Type.STRING, description: 'Recipient contact name' },
        organizationName: { type: Type.STRING, description: 'Recipient organization name' },
        subject: { type: Type.STRING, description: 'Personalized email subject line' },
        textBody: { type: Type.STRING, description: 'Complete personalized email body (plain text)' },
        followupDate: {
          type: Type.STRING,
          description: 'Optional exact follow-up date (YYYY-MM-DD) to schedule after sending',
        },
        followupDays: {
          type: Type.INTEGER,
          description: 'Optional relative follow-up days if no exact date provided',
        },
        syncToCpanelDrafts: {
          type: Type.BOOLEAN,
          description: 'Save copy to cPanel Webmail INBOX.Drafts (default true)',
        },
        sheetRowId: {
          type: Type.INTEGER,
          description: 'Optional sheet_contacts.id if this recipient came from the Google Sheet',
        },
      },
      required: ['toEmail', 'subject', 'textBody'],
    },
  },
  {
    name: 'generate_sheet_drafts_batch',
    description:
      'Generate personalized AI emails for one or more verified eligible Google Sheet rows by their sheet contact IDs and save them into Drafts + cPanel INBOX.Drafts.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        rowIds: {
          type: Type.ARRAY,
          items: { type: Type.INTEGER },
          description: 'Array of verified eligible sheet_contacts IDs (max 10 per chat request)',
        },
        followupDate: { type: Type.STRING, description: 'Optional exact follow-up date (YYYY-MM-DD)' },
        campaignInstructions: { type: Type.STRING, description: 'Custom instructions for personalizing the emails' },
      },
      required: ['rowIds'],
    },
  },
  {
    name: 'approve_and_send_draft',
    description:
      'Approve and immediately send an EXISTING draft by its draftId via authenticated cPanel SMTP SSL/TLS. ONLY call this when the user explicitly confirms they want that draft sent right now. Enforces duplicate prevention and prior-send protection.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        draftId: { type: Type.INTEGER, description: 'The ID of the draft to approve and send' },
        confirmedByUser: {
          type: Type.BOOLEAN,
          description: 'Must be true only when the user explicitly instructed to send this draft',
        },
      },
      required: ['draftId', 'confirmedByUser'],
    },
  },
  {
    name: 'schedule_followup',
    description: 'Schedule a follow-up reminder on an existing thread for a specific date.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        threadId: { type: Type.INTEGER },
        dueDate: { type: Type.STRING, description: 'Follow-up date in YYYY-MM-DD format' },
        reason: { type: Type.STRING },
      },
      required: ['threadId', 'dueDate', 'reason'],
    },
  },
];

export class GeminiChatService {
  constructor(
    private readonly config: AppConfig,
    private readonly secrets: SecretsManager,
    private readonly repo: CrmRepository,
    private readonly workflow: WorkflowService,
    private readonly sheetCampaign: SheetCampaignService,
    private readonly logger: AuditLogger
  ) {}

  private createClient(): GoogleGenAI {
    const apiKey = this.secrets.getGeminiApiKey();
    return new GoogleGenAI({ apiKey });
  }

  public async chat(input: {
    message: string;
    history?: ChatMessageInput[];
  }): Promise<ChatResponse> {
    const start = Date.now();
    const safeUserMessage = sanitizeForPrompt(input.message);
    if (containsRegisteredSecret(safeUserMessage)) {
      throw new Error('SECURITY_BLOCK: Sensitive credential detected in chat input.');
    }

    const systemInstruction = sanitizeForPrompt(`${FESTIVAL_SYSTEM_CONTEXT}

You are the embedded floating AI Email Copilot inside the Canada Kids Festival (CKFF 2027) Email Management Dashboard.
You have REAL, LIVE permissions via function calling to:
1. Search verified organizations & contacts from the synced Google Sheet and CRM.
2. Inspect incoming inbox messages, drafts, pending approvals, and sent messages.
3. Write personalized emails and save them directly to Dashboard Drafts AND cPanel Webmail (INBOX.Drafts).
4. Approve and send an existing draft via cPanel SMTP (organizations@canadakidsfestival.com) when the user explicitly asks to send it.
5. Schedule follow-ups for specific dates.

CRITICAL SAFETY & WORKFLOW RULES:
- Respond in the SAME language the user writes in (Arabic or English).
- Before writing an email to an organization from the Google Sheet, check search_contacts_and_sheet to verify their email is valid, MX-verified, and NOT already sent before. If a contact is blocked or already sent, clearly inform the user and DO NOT draft or send to them.
- When the user asks to write an email and put it in Drafts, call write_email_to_drafts (which saves to both Dashboard Drafts and cPanel INBOX.Drafts).
- When the user asks to write AND send a brand-new email that they haven't read yet: FIRST call write_email_to_drafts so it is saved safely in Drafts, show the user the full draft preview in your reply, and tell them they can click the "Approve & Send Now" button right below your message or reply "أرسل المسودة رقم X" / "Send draft #X" to confirm sending!
- When the user EXPLICITLY tells you to send a specific existing draft (e.g., "أرسل المسودة رقم 3" or "Yes, send draft #3"), call approve_and_send_draft with confirmedByUser: true.
- Never invent or expose passwords, API keys, or credentials.
- Be concise, helpful, and report exact draft IDs, recipient emails, and delivery status.
`);

    const contents: Content[] = [];
    for (const h of (input.history ?? []).slice(-10)) {
      contents.push({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: sanitizeForPrompt(h.content) }],
      });
    }
    contents.push({
      role: 'user',
      parts: [{ text: safeUserMessage }],
    });

    const ai = this.createClient();
    const actions: ChatActionResult[] = [];
    const createdDrafts: DraftRow[] = [];

    // Multi-turn tool execution loop (max 5 tool hops)
    for (let turn = 0; turn < 5; turn++) {
      const response = await ai.models.generateContent({
        model: this.config.GEMINI_MODEL,
        contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: CHAT_TOOLS }],
        },
      });

      const calls = response.functionCalls;
      if (!calls || calls.length === 0) {
        const replyText = redactString(response.text?.trim() || 'Done.');
        this.logger.log({
          category: 'gemini',
          action: 'chat_copilot',
          status: 'success',
          message: `Gemini Copilot completed turn with ${actions.length} tool action(s)`,
          details: { actions: actions.map((a) => ({ tool: a.tool, ok: a.ok, summary: a.summary })) },
          durationMs: Date.now() - start,
        });
        return { reply: replyText, actions, createdDrafts };
      }

      // Append model's function call turn
      const candidateContent = response.candidates?.[0]?.content;
      if (candidateContent) {
        contents.push(candidateContent);
      }

      // Execute each tool call and collect responses
      const toolResponseParts: Array<{ functionResponse: { name: string; response: Record<string, unknown> } }> = [];

      for (const call of calls) {
        const name = call.name || '';
        const args = (call.args ?? {}) as Record<string, unknown>;
        const execResult = await this.executeTool(name, args, actions, createdDrafts);
        toolResponseParts.push({
          functionResponse: {
            name,
            response: execResult,
          },
        });
      }

      contents.push({
        role: 'user',
        parts: toolResponseParts,
      });
    }

    return {
      reply: 'Completed the requested operations. Please check the Drafts or Sent tab for full details.',
      actions,
      createdDrafts,
    };
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    actions: ChatActionResult[],
    createdDrafts: DraftRow[]
  ): Promise<Record<string, unknown>> {
    try {
      if (name === 'search_contacts_and_sheet') {
        const search = typeof args.search === 'string' ? args.search : undefined;
        const verificationStatus =
          typeof args.verificationStatus === 'string' ? args.verificationStatus : undefined;
        const limit = Math.min(Number(args.limit) || 8, 20);
        const sheet = this.repo.listSheetContacts({ search, verificationStatus, limit });
        const crmContacts = this.repo.listContacts(search).slice(0, 8);
        const summary = `Found ${sheet.total} sheet contact(s) and ${crmContacts.length} CRM contact(s)`;
        actions.push({ tool: name, ok: true, summary });
        return {
          ok: true,
          sheetTotal: sheet.total,
          sheetRows: sheet.rows.map((r) => ({
            id: r.id,
            rowNum: r.sheet_row_num,
            organization: r.organization_name,
            category: r.category,
            contactName: r.contact_name,
            role: r.role,
            email: r.email,
            interestArea: r.interest_area,
            verificationStatus: r.verification_status,
            mxValid: r.mx_valid === 1,
            alreadySent: r.already_sent === 1,
            alreadySentSource: r.already_sent_source,
            campaignStatus: r.campaign_status,
            draftId: r.draft_id,
            issues: JSON.parse(r.verification_issues_json || '[]'),
          })),
          crmContacts: crmContacts.map((c) => ({
            id: c.id,
            name: c.name,
            email: c.email,
            organization: c.organization_name,
            status: c.communication_status,
          })),
        };
      }

      if (name === 'list_recent_inbox_and_drafts') {
        const result: Record<string, unknown> = { ok: true, metrics: this.repo.getDashboardMetrics() };
        if (args.includeInbox !== false) {
          result.inbox = this.repo.listInboxMessages().slice(0, 8).map((m) => ({
            threadId: m.thread_id,
            from: m.from_email,
            fromName: m.from_name,
            subject: m.subject,
            intent: m.thread_intent,
            priority: m.thread_priority,
            requiredAction: m.thread_required_action,
            receivedAt: m.received_at,
          }));
        }
        if (args.includeDrafts !== false) {
          result.drafts = this.repo
            .listDrafts(['draft', 'pending_approval', 'approved', 'failed'])
            .slice(0, 12)
            .map((d) => ({
              id: d.id,
              to: d.to_email,
              organization: d.organization_name,
              subject: d.subject,
              status: d.approval_status,
              followupDate: d.schedule_followup_date,
              followupDays: d.schedule_followup_days,
            }));
        }
        if (args.includeSent) {
          result.sent = this.repo.listSentMessages().slice(0, 8).map((m) => ({
            to: m.to_emails,
            subject: m.subject,
            deliveryStatus: m.delivery_status,
            sentAt: m.sent_at,
          }));
        }
        actions.push({ tool: name, ok: true, summary: 'Retrieved live inbox, drafts, and CRM metrics' });
        return result;
      }

      if (name === 'write_email_to_drafts') {
        const toEmail = String(args.toEmail || '').trim().toLowerCase();
        const subject = String(args.subject || '').trim();
        const textBody = String(args.textBody || '').trim();
        if (!toEmail || !subject || !textBody) {
          throw new Error('toEmail, subject, and textBody are required.');
        }

        // Guard: check if we already sent to this email before!
        const prior = this.repo.findPriorOutboundToEmail(toEmail);
        if (prior) {
          const msg = `Blocked: already emailed ${toEmail} previously (${prior.source} on ${prior.sentAt.slice(0, 10)}).`;
          actions.push({ tool: name, ok: false, summary: msg });
          return { ok: false, error: msg, alreadySent: true };
        }

        // If linked to a sheet row, enforce sheet verification gate!
        const sheetRowId = args.sheetRowId ? Number(args.sheetRowId) : null;
        if (sheetRowId) {
          const row = this.repo.getSheetContactById(sheetRowId);
          if (row && (row.verification_status === 'blocked' || row.already_sent === 1)) {
            const msg = `Blocked: Sheet Row #${row.sheet_row_num} (${row.organization_name}) failed verification or was already sent.`;
            actions.push({ tool: name, ok: false, summary: msg });
            return { ok: false, error: msg };
          }
        }

        let followupDateIso: string | null = null;
        if (typeof args.followupDate === 'string' && args.followupDate.trim()) {
          const d = new Date(args.followupDate.includes('T') ? args.followupDate : `${args.followupDate.trim()}T09:00:00`);
          if (!Number.isNaN(d.getTime())) followupDateIso = d.toISOString();
        }

        const syncToImapDrafts = args.syncToCpanelDrafts !== false && this.secrets.hasEmailPassword();
        const draft = await this.workflow.createOutboundDraft({
          toEmail,
          contactName: typeof args.contactName === 'string' ? args.contactName : undefined,
          organizationName: typeof args.organizationName === 'string' ? args.organizationName : undefined,
          subject,
          textBody,
          useAi: false,
          scheduleFollowupDate: followupDateIso,
          scheduleFollowupDays: followupDateIso ? null : (Number(args.followupDays) || 7),
          submitForApproval: false, // Lands in Drafts!
          syncToImapDrafts,
        });

        if (sheetRowId) {
          this.repo.updateSheetContactVerification(sheetRowId, {
            draft_id: draft.id,
            campaign_status: 'drafted',
          });
        }

        createdDrafts.push(draft);
        const summary = `Saved Draft #${draft.id} for ${toEmail}${syncToImapDrafts ? ' (+ cPanel INBOX.Drafts)' : ''}`;
        actions.push({ tool: name, ok: true, summary, draft });
        return {
          ok: true,
          draftId: draft.id,
          toEmail: draft.to_email,
          subject: draft.subject,
          status: draft.approval_status,
          syncedToCpanelDrafts: syncToImapDrafts,
        };
      }

      if (name === 'generate_sheet_drafts_batch') {
        const rawIds = Array.isArray(args.rowIds) ? args.rowIds.map(Number).filter((n) => n > 0).slice(0, 10) : [];
        if (rawIds.length === 0) throw new Error('rowIds must contain at least one valid ID.');
        let followupDateIso: string | null = null;
        if (typeof args.followupDate === 'string' && args.followupDate.trim()) {
          const d = new Date(args.followupDate.includes('T') ? args.followupDate : `${args.followupDate.trim()}T09:00:00`);
          if (!Number.isNaN(d.getTime())) followupDateIso = d.toISOString();
        }
        const res = await this.sheetCampaign.generatePersonalizedCampaignDrafts({
          rowIds: rawIds,
          followupDate: followupDateIso,
          campaignInstructions: typeof args.campaignInstructions === 'string' ? args.campaignInstructions : undefined,
          saveAsDraft: true,
          syncToImapDrafts: this.secrets.hasEmailPassword(),
        });
        for (const item of res.created) {
          const d = this.repo.getDraftById(item.draftId);
          if (d) createdDrafts.push(d);
        }
        const summary = `Generated ${res.created.length} personalized draft(s) in Drafts + cPanel INBOX.Drafts (${res.skipped.length} skipped)`;
        actions.push({ tool: name, ok: true, summary });
        return { ok: true, ...res };
      }

      if (name === 'approve_and_send_draft') {
        const draftId = Number(args.draftId);
        const confirmed = args.confirmedByUser === true;
        if (!confirmed) {
          const msg = `Human confirmation required before sending Draft #${draftId}.`;
          actions.push({ tool: name, ok: false, summary: msg });
          return { ok: false, error: msg };
        }
        const sent = await this.workflow.approveAndSendDraft(
          draftId,
          `${this.config.DASHBOARD_ADMIN_NAME} (via Gemini Chat)`
        );
        const summary = `Sent Draft #${draftId} to ${sent.draft.to_email} via SMTP (${sent.smtp.messageId})`;
        actions.push({
          tool: name,
          ok: true,
          summary,
          draft: sent.draft,
          delivery: { messageId: sent.smtp.messageId, response: sent.smtp.response },
        });
        return {
          ok: true,
          draftId: sent.draft.id,
          toEmail: sent.draft.to_email,
          messageId: sent.smtp.messageId,
          smtpResponse: sent.smtp.response,
        };
      }

      if (name === 'schedule_followup') {
        const threadId = Number(args.threadId);
        const dueDate = String(args.dueDate || '');
        const reason = String(args.reason || 'Follow-up');
        const parsed = new Date(dueDate.includes('T') ? dueDate : `${dueDate}T09:00:00`);
        if (Number.isNaN(parsed.getTime())) throw new Error('Invalid dueDate format (use YYYY-MM-DD).');
        const thread = this.repo.getThreadById(threadId);
        if (!thread) throw new Error(`Thread #${threadId} not found.`);
        const fu = this.repo.createFollowUp({
          thread_id: threadId,
          contact_id: thread.contact_id,
          organization_id: thread.organization_id,
          due_at: parsed.toISOString(),
          reason,
        });
        const summary = `Scheduled Follow-Up #${fu.id} on Thread #${threadId} for ${dueDate}`;
        actions.push({ tool: name, ok: true, summary });
        return { ok: true, followUpId: fu.id, dueAt: fu.due_at };
      }

      return { ok: false, error: `Unknown tool: ${name}` };
    } catch (err) {
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      actions.push({ tool: name, ok: false, summary: safeErr });
      return { ok: false, error: safeErr };
    }
  }
}
