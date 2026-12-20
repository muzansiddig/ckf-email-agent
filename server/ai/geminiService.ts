import { GoogleGenAI, Type } from '@google/genai';
import { AppConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { AuditLogger } from '../security/logger.js';
import { containsRegisteredSecret, redactString, sanitizeForPrompt } from '../security/redactor.js';
import { FESTIVAL_SYSTEM_CONTEXT, VALID_INTENTS, VALID_PRIORITIES, EmailIntent, EmailPriority } from './festivalContext.js';
import { ContactRow, MessageRow, OrganizationRow, ThreadRow } from '../db/repository.js';

export interface EmailClassification {
  intent: EmailIntent;
  priority: EmailPriority;
  organizationName: string;
  organizationCategory: string;
  contactName: string;
  contactRole: string;
  phone: string;
  requiredAction: string;
  requiresReply: boolean;
  suggestedFollowupDays: number | null;
  summary: string;
  sentiment: 'positive' | 'neutral' | 'negative' | 'urgent';
  confidence: number;
}

export interface GeneratedDraft {
  subject: string;
  textBody: string;
  htmlBody: string;
  reasoning: string;
  suggestedFollowupDays: number | null;
}

export interface PromptInspectionHook {
  onPromptPrepared?: (operation: string, prompt: string) => void;
}

function textToSimpleHtml(text: string): string {
  const escaped = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const paragraphs = escaped
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 12px 0;line-height:1.55;">${p.replace(/\n/g, '<br/>')}</p>`)
    .join('');
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1e293b;">${paragraphs}</div>`;
}

export class GeminiService {
  constructor(
    private readonly config: AppConfig,
    private readonly secrets: SecretsManager,
    private readonly logger: AuditLogger,
    private readonly hook?: PromptInspectionHook
  ) {}

  private createClient(): GoogleGenAI {
    // API key is ONLY passed to GoogleGenAI SDK constructor — never logged or placed in prompts
    const apiKey = this.secrets.getGeminiApiKey();
    return new GoogleGenAI({ apiKey });
  }

  /**
   * Builds and verifies a completely secret-free prompt before any Gemini API call.
   */
  public prepareSafePrompt(operation: string, rawPrompt: string): string {
    const sanitized = sanitizeForPrompt(rawPrompt);
    if (containsRegisteredSecret(sanitized)) {
      throw new Error('SECURITY_BLOCK: Registered secret detected in sanitized prompt payload.');
    }
    this.hook?.onPromptPrepared?.(operation, sanitized);
    return sanitized;
  }

  public async verifyConnection(): Promise<{ ok: boolean; model: string; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const ai = this.createClient();
      const prompt = this.prepareSafePrompt('verify', 'Respond with the single word OK.');
      const res = await ai.models.generateContent({
        model: this.config.GEMINI_MODEL,
        contents: prompt,
      });
      const latencyMs = Date.now() - start;
      const text = (res.text ?? '').trim();
      this.logger.log({
        category: 'gemini',
        action: 'verify_api',
        status: 'success',
        message: `Google Gemini API (${this.config.GEMINI_MODEL}) verified successfully`,
        details: { model: this.config.GEMINI_MODEL, sampleLength: text.length },
        durationMs: latencyMs,
      });
      return { ok: true, model: this.config.GEMINI_MODEL, latencyMs };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      this.logger.log({
        category: 'gemini',
        action: 'verify_api',
        status: 'failure',
        message: `Google Gemini API verification failed: ${safeErr}`,
        errorCode: 'GEMINI_API_ERROR',
        durationMs: latencyMs,
      });
      return { ok: false, model: this.config.GEMINI_MODEL, latencyMs, error: safeErr };
    }
  }

  public async classifyEmail(input: {
    fromEmail: string;
    fromName: string;
    subject: string;
    textBody: string;
    threadHistory?: MessageRow[];
  }): Promise<EmailClassification> {
    const start = Date.now();
    const historySnippet = (input.threadHistory ?? [])
      .slice(-4)
      .map(
        (m) =>
          `[${m.direction.toUpperCase()} | ${m.from_email} | ${m.received_at ?? m.sent_at ?? m.created_at}]\nSubject: ${m.subject}\n${m.text_body.slice(0, 600)}`
      )
      .join('\n---\n');

    const prompt = this.prepareSafePrompt(
      'classify_email',
      `${FESTIVAL_SYSTEM_CONTEXT}

Analyze the incoming email below and classify it accurately for the Canada Kids Festival Organizations Team.

From Name: ${input.fromName || 'Unknown'}
From Email: ${input.fromEmail}
Subject: ${input.subject}
Body:
${input.textBody.slice(0, 6000)}

${historySnippet ? `Prior Thread History:\n${historySnippet}` : ''}

Return a strictly structured JSON classification.
- intent: one of ${VALID_INTENTS.join(', ')}
- priority: urgent (time-sensitive deadline/escalation), high (key sponsor/partner/school/media), medium (standard inquiry), low (informational/automated/spam)
- organizationName: extract the organization/company/school name if mentioned or clearly implied by domain (empty string if personal/unknown)
- organizationCategory: e.g. sponsor, community_partner, school, vendor, performer, media, government, nonprofit, general
- requiredAction: concise concrete next step for the team (e.g. "Send sponsorship deck and propose introductory call")
- requiresReply: boolean (false for newsletters, automated bounces, spam, or no-reply confirmations)
- suggestedFollowupDays: integer number of days to follow up after we reply (null if no follow-up needed)
`
    );

    try {
      const ai = this.createClient();
      const response = await ai.models.generateContent({
        model: this.config.GEMINI_MODEL,
        contents: prompt,
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              intent: { type: Type.STRING, enum: [...VALID_INTENTS] },
              priority: { type: Type.STRING, enum: [...VALID_PRIORITIES] },
              organizationName: { type: Type.STRING },
              organizationCategory: { type: Type.STRING },
              contactName: { type: Type.STRING },
              contactRole: { type: Type.STRING },
              phone: { type: Type.STRING },
              requiredAction: { type: Type.STRING },
              requiresReply: { type: Type.BOOLEAN },
              suggestedFollowupDays: { type: Type.INTEGER, nullable: true },
              summary: { type: Type.STRING },
              sentiment: { type: Type.STRING, enum: ['positive', 'neutral', 'negative', 'urgent'] },
              confidence: { type: Type.NUMBER },
            },
            required: [
              'intent',
              'priority',
              'organizationName',
              'organizationCategory',
              'contactName',
              'contactRole',
              'phone',
              'requiredAction',
              'requiresReply',
              'summary',
              'sentiment',
              'confidence',
            ],
          },
        },
      });

      const parsed = JSON.parse(response.text ?? '{}') as EmailClassification;
      const durationMs = Date.now() - start;

      this.logger.log({
        category: 'gemini',
        action: 'classify_email',
        status: 'success',
        message: `Classified email "${input.subject}" as ${parsed.intent} (${parsed.priority})`,
        details: {
          intent: parsed.intent,
          priority: parsed.priority,
          organizationName: parsed.organizationName,
          requiresReply: parsed.requiresReply,
        },
        durationMs,
      });

      return {
        intent: VALID_INTENTS.includes(parsed.intent) ? parsed.intent : 'general_inquiry',
        priority: VALID_PRIORITIES.includes(parsed.priority) ? parsed.priority : 'medium',
        organizationName: parsed.organizationName ?? '',
        organizationCategory: parsed.organizationCategory || 'general',
        contactName: parsed.contactName || input.fromName || '',
        contactRole: parsed.contactRole ?? '',
        phone: parsed.phone ?? '',
        requiredAction: parsed.requiredAction || 'Review and respond appropriately',
        requiresReply: Boolean(parsed.requiresReply),
        suggestedFollowupDays:
          typeof parsed.suggestedFollowupDays === 'number' && parsed.suggestedFollowupDays > 0
            ? parsed.suggestedFollowupDays
            : null,
        summary: parsed.summary || input.subject,
        sentiment: parsed.sentiment || 'neutral',
        confidence: typeof parsed.confidence === 'number' ? parsed.confidence : 0.8,
      };
    } catch (err) {
      const durationMs = Date.now() - start;
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      this.logger.log({
        category: 'gemini',
        action: 'classify_email',
        status: 'failure',
        message: `Gemini classification failed; using safe fallback: ${safeErr}`,
        errorCode: 'GEMINI_CLASSIFY_ERROR',
        durationMs,
      });
      throw new Error(`Gemini classification failed: ${safeErr}`);
    }
  }

  public async generateReplyDraft(input: {
    thread: ThreadRow;
    messages: MessageRow[];
    organization?: OrganizationRow | null;
    contact?: ContactRow | null;
    humanInstructions?: string;
  }): Promise<GeneratedDraft> {
    const start = Date.now();
    const transcript = input.messages
      .slice(-8)
      .map(
        (m) =>
          `[${m.direction.toUpperCase()} | From: ${m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email} | Date: ${m.received_at ?? m.sent_at ?? m.created_at}]\nSubject: ${m.subject}\n${m.text_body.slice(0, 2500)}`
      )
      .join('\n\n---\n\n');

    const prompt = this.prepareSafePrompt(
      'generate_reply',
      `${FESTIVAL_SYSTEM_CONTEXT}

Draft a personalized, professional email reply to the latest inbound message in this conversation.
A human team member will review and approve this draft before sending.

CRM Context:
- Organization: ${input.organization?.name ?? 'Unknown'} (Category: ${input.organization?.category ?? 'general'}, Status: ${input.organization?.communication_status ?? 'new'})
- Organization Notes: ${input.organization?.notes || 'None'}
- Contact: ${input.contact?.name ?? 'Unknown'} <${input.contact?.email ?? 'unknown'}> (Role: ${input.contact?.role || 'Unspecified'})
- Thread Classification: Intent=${input.thread.intent}, Priority=${input.thread.priority}, Required Action=${input.thread.required_action}
${input.humanInstructions ? `\nSpecific Human Reviewer Instructions:\n${input.humanInstructions}\n` : ''}

Conversation Transcript:
${transcript}

Return JSON with:
- subject: email subject line (keep "Re: ..." continuity)
- textBody: complete, ready-to-send plain-text email body (greeting, personalized body, clear next step, Canada Kids Festival sign-off)
- reasoning: 1-2 sentences explaining the reply strategy for the human approver
- suggestedFollowupDays: integer days to schedule a follow-up if they don't reply (e.g., 3, 5, or 7; null if none needed)
`
    );

    const ai = this.createClient();
    const response = await ai.models.generateContent({
      model: this.config.GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            subject: { type: Type.STRING },
            textBody: { type: Type.STRING },
            reasoning: { type: Type.STRING },
            suggestedFollowupDays: { type: Type.INTEGER, nullable: true },
          },
          required: ['subject', 'textBody', 'reasoning'],
        },
      },
    });

    const parsed = JSON.parse(response.text ?? '{}') as {
      subject: string;
      textBody: string;
      reasoning: string;
      suggestedFollowupDays?: number | null;
    };

    const durationMs = Date.now() - start;
    this.logger.log({
      category: 'gemini',
      action: 'generate_reply',
      entityType: 'thread',
      entityId: input.thread.id,
      status: 'success',
      message: `Generated personalized reply draft for thread #${input.thread.id}`,
      durationMs,
    });

    return {
      subject: parsed.subject || (input.thread.subject.startsWith('Re:') ? input.thread.subject : `Re: ${input.thread.subject}`),
      textBody: parsed.textBody,
      htmlBody: textToSimpleHtml(parsed.textBody),
      reasoning: parsed.reasoning || 'Personalized reply generated from thread & CRM context.',
      suggestedFollowupDays:
        typeof parsed.suggestedFollowupDays === 'number' && parsed.suggestedFollowupDays > 0
          ? parsed.suggestedFollowupDays
          : null,
    };
  }

  public async generateOutboundDraft(input: {
    toEmail: string;
    contactName?: string;
    organizationName?: string;
    organizationCategory?: string;
    organizationNotes?: string;
    goal: string;
    tone?: string;
  }): Promise<GeneratedDraft> {
    const start = Date.now();
    const prompt = this.prepareSafePrompt(
      'generate_outbound',
      `${FESTIVAL_SYSTEM_CONTEXT}

Compose a personalized new outbound outreach email on behalf of the Canada Kids Festival Organizations Team.
A human reviewer will inspect and approve this draft before sending.

Recipient: ${input.contactName || 'Organization Representative'} <${input.toEmail}>
Organization: ${input.organizationName || 'Unspecified'} (${input.organizationCategory || 'general'})
CRM Notes: ${input.organizationNotes || 'None'}
Outreach Goal / Key Points: ${input.goal}
Preferred Tone: ${input.tone || 'warm, professional, engaging'}

Return JSON with subject, textBody, reasoning, and suggestedFollowupDays.
`
    );

    const ai = this.createClient();
    const response = await ai.models.generateContent({
      model: this.config.GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            subject: { type: Type.STRING },
            textBody: { type: Type.STRING },
            reasoning: { type: Type.STRING },
            suggestedFollowupDays: { type: Type.INTEGER, nullable: true },
          },
          required: ['subject', 'textBody', 'reasoning'],
        },
      },
    });

    const parsed = JSON.parse(response.text ?? '{}') as {
      subject: string;
      textBody: string;
      reasoning: string;
      suggestedFollowupDays?: number | null;
    };

    const durationMs = Date.now() - start;
    this.logger.log({
      category: 'gemini',
      action: 'generate_outbound',
      status: 'success',
      message: `Generated outbound outreach draft for ${input.toEmail}`,
      durationMs,
    });

    return {
      subject: parsed.subject,
      textBody: parsed.textBody,
      htmlBody: textToSimpleHtml(parsed.textBody),
      reasoning: parsed.reasoning || 'Personalized outbound email generated from CRM context and goal.',
      suggestedFollowupDays:
        typeof parsed.suggestedFollowupDays === 'number' && parsed.suggestedFollowupDays > 0
          ? parsed.suggestedFollowupDays
          : 5,
    };
  }

  public async generateFollowUpDraft(input: {
    thread: ThreadRow;
    messages: MessageRow[];
    reason: string;
    organization?: OrganizationRow | null;
    contact?: ContactRow | null;
  }): Promise<GeneratedDraft> {
    const start = Date.now();
    const recent = input.messages
      .slice(-4)
      .map((m) => `[${m.direction.toUpperCase()} | ${m.from_email}]\n${m.text_body.slice(0, 1200)}`)
      .join('\n---\n');

    const prompt = this.prepareSafePrompt(
      'generate_followup',
      `${FESTIVAL_SYSTEM_CONTEXT}

Write a polite, concise, non-pushy follow-up email for an ongoing conversation where we have not yet received a response.
A human team member will review and approve this draft before sending.

Contact: ${input.contact?.name ?? 'Partner'} <${input.contact?.email ?? ''}>
Organization: ${input.organization?.name ?? 'Partner Organization'}
Original Subject: ${input.thread.subject}
Follow-Up Reason: ${input.reason}

Recent Messages:
${recent}

Return JSON with subject, textBody, reasoning, and suggestedFollowupDays.
`
    );

    const ai = this.createClient();
    const response = await ai.models.generateContent({
      model: this.config.GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            subject: { type: Type.STRING },
            textBody: { type: Type.STRING },
            reasoning: { type: Type.STRING },
            suggestedFollowupDays: { type: Type.INTEGER, nullable: true },
          },
          required: ['subject', 'textBody', 'reasoning'],
        },
      },
    });

    const parsed = JSON.parse(response.text ?? '{}') as {
      subject: string;
      textBody: string;
      reasoning: string;
      suggestedFollowupDays?: number | null;
    };

    const durationMs = Date.now() - start;
    this.logger.log({
      category: 'gemini',
      action: 'generate_followup',
      entityType: 'thread',
      entityId: input.thread.id,
      status: 'success',
      message: `Generated AI follow-up draft for thread #${input.thread.id}`,
      durationMs,
    });

    return {
      subject: parsed.subject || (input.thread.subject.startsWith('Re:') ? input.thread.subject : `Re: ${input.thread.subject}`),
      textBody: parsed.textBody,
      htmlBody: textToSimpleHtml(parsed.textBody),
      reasoning: parsed.reasoning || 'Scheduled follow-up draft generated for human approval.',
      suggestedFollowupDays:
        typeof parsed.suggestedFollowupDays === 'number' && parsed.suggestedFollowupDays > 0
          ? parsed.suggestedFollowupDays
          : 7,
    };
  }
}
