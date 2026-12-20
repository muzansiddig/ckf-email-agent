import nodemailer, { Transporter } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { AppConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { AuditLogger } from '../security/logger.js';
import { redactString } from '../security/redactor.js';
import { generateMessageId } from './threading.js';

export interface SmtpSendRequest {
  to: string;
  cc?: string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string | null;
  references?: string | null;
  customHeaders?: Record<string, string>;
}

export interface SmtpSendResult {
  messageId: string;
  accepted: string[];
  rejected: string[];
  response: string;
  rawMime: Buffer;
  attempts: number;
  headers: Record<string, string>;
}

export class SmtpAuthError extends Error {
  public readonly code = 'SMTP_AUTH_FAILED';
  constructor(message: string) {
    super(redactString(message));
    this.name = 'SmtpAuthError';
  }
}

export interface SmtpServiceOptions {
  retryBaseDelayMs?: number;
  tlsRejectUnauthorized?: boolean;
}

function isAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; responseCode?: number; message?: string };
  if (e.code === 'EAUTH') return true;
  if (e.responseCode === 535 || e.responseCode === 534 || e.responseCode === 530) return true;
  if (e.message && /auth|invalid login|incorrect authentication|535/i.test(e.message)) return true;
  return false;
}

function isPermanentRejection(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { responseCode?: number };
  // 5xx (other than 535 auth handled separately) are permanent SMTP rejections
  return typeof e.responseCode === 'number' && e.responseCode >= 500 && e.responseCode < 600;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SmtpService {
  private readonly retryBaseDelayMs: number;
  private readonly tlsRejectUnauthorized: boolean;

  constructor(
    private readonly config: AppConfig,
    private readonly secrets: SecretsManager,
    private readonly logger: AuditLogger,
    options: SmtpServiceOptions = {}
  ) {
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 1200;
    this.tlsRejectUnauthorized = options.tlsRejectUnauthorized ?? true;
  }

  private createTransport(): Transporter {
    const password = this.secrets.getEmailPassword();
    return nodemailer.createTransport({
      host: this.config.SMTP_HOST,
      port: this.config.SMTP_PORT,
      secure: this.config.SMTP_SECURE,
      auth: {
        user: this.config.EMAIL_ADDRESS,
        pass: password,
      },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
      tls: {
        rejectUnauthorized: this.tlsRejectUnauthorized,
        minVersion: 'TLSv1.2',
      },
    });
  }

  public async verifyConnection(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const start = Date.now();
    let transport: Transporter | null = null;
    try {
      transport = this.createTransport();
      await transport.verify();
      const latencyMs = Date.now() - start;
      this.logger.log({
        category: 'smtp',
        action: 'verify_auth',
        status: 'success',
        message: `SMTP SSL/TLS authentication verified for ${this.config.EMAIL_ADDRESS} at ${this.config.SMTP_HOST}:${this.config.SMTP_PORT}`,
        durationMs: latencyMs,
      });
      return { ok: true, latencyMs };
    } catch (err) {
      const latencyMs = Date.now() - start;
      const safeErr = redactString(err instanceof Error ? err.message : String(err));
      const code = isAuthError(err) ? 'SMTP_AUTH_FAILED' : 'SMTP_CONNECTION_FAILED';
      this.logger.log({
        category: 'smtp',
        action: 'verify_auth',
        status: 'failure',
        message: `SMTP verification failed: ${safeErr}`,
        errorCode: code,
        durationMs: latencyMs,
      });
      return { ok: false, latencyMs, error: safeErr };
    } finally {
      transport?.close();
    }
  }

  public async compileRawMime(request: SmtpSendRequest): Promise<{
    messageId: string;
    fromHeader: string;
    headers: Record<string, string>;
    rawMime: Buffer;
  }> {
    const domain = this.config.EMAIL_ADDRESS.split('@')[1] || 'canadakidsfestival.com';
    const messageId = generateMessageId(domain);
    const fromHeader = `"${this.config.EMAIL_DISPLAY_NAME}" <${this.config.EMAIL_ADDRESS}>`;

    const headers: Record<string, string> = {
      'X-Mailer': 'CanadaKidsFestival-AI-Email-Agent/1.0',
      ...(request.customHeaders ?? {}),
    };
    if (request.inReplyTo) headers['In-Reply-To'] = request.inReplyTo;
    if (request.references) headers['References'] = request.references;

    const mailOptions = {
      from: fromHeader,
      to: request.to,
      cc: request.cc && request.cc.length > 0 ? request.cc : undefined,
      subject: request.subject,
      text: request.text,
      html: request.html || undefined,
      messageId,
      inReplyTo: request.inReplyTo || undefined,
      references: request.references || undefined,
      headers,
    };

    const rawMime: Buffer = await new Promise((resolve, reject) => {
      const composer = new MailComposer(mailOptions);
      composer.compile().build((err: Error | null, message: Buffer) => {
        if (err) reject(err);
        else resolve(message);
      });
    });

    return { messageId, fromHeader, headers, rawMime };
  }

  public async sendMailWithRetry(request: SmtpSendRequest): Promise<SmtpSendResult> {
    const { messageId, fromHeader, headers, rawMime } = await this.compileRawMime(request);

    const maxAttempts = this.config.MAX_SMTP_RETRIES;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const start = Date.now();
      let transport: Transporter | null = null;
      try {
        transport = this.createTransport();
        const info = await transport.sendMail({
          envelope: {
            from: this.config.EMAIL_ADDRESS,
            to: [request.to, ...(request.cc ?? [])],
          },
          raw: rawMime,
        });

        const durationMs = Date.now() - start;
        const accepted = (info.accepted ?? []).map((a: unknown) => String(a));
        const rejected = (info.rejected ?? []).map((r: unknown) => String(r));
        const response = redactString(info.response ?? '250 OK');

        this.logger.log({
          category: 'smtp',
          action: 'send_email',
          status: 'success',
          message: `Email delivered via SMTP to ${request.to} (attempt ${attempt}/${maxAttempts})`,
          details: {
            messageId,
            to: request.to,
            subject: request.subject,
            accepted,
            rejected,
            response,
            attempt,
          },
          durationMs,
        });

        return {
          messageId,
          accepted,
          rejected,
          response,
          rawMime,
          attempts: attempt,
          headers: {
            'Message-ID': messageId,
            From: fromHeader,
            To: request.to,
            Subject: request.subject,
            ...headers,
          },
        };
      } catch (err) {
        lastError = err;
        const durationMs = Date.now() - start;
        const safeErr = redactString(err instanceof Error ? err.message : String(err));

        if (isAuthError(err)) {
          this.logger.log({
            category: 'smtp',
            action: 'send_email',
            status: 'failure',
            message: `SMTP authentication failed (non-retryable): ${safeErr}`,
            errorCode: 'SMTP_AUTH_FAILED',
            details: { to: request.to, attempt },
            durationMs,
          });
          throw new SmtpAuthError(`SMTP authentication failed: ${safeErr}`);
        }

        if (isPermanentRejection(err)) {
          this.logger.log({
            category: 'smtp',
            action: 'send_email',
            status: 'failure',
            message: `SMTP permanent rejection (5xx): ${safeErr}`,
            errorCode: 'SMTP_PERMANENT_FAILURE',
            details: { to: request.to, attempt },
            durationMs,
          });
          throw new Error(`SMTP permanent rejection: ${safeErr}`);
        }

        const isLast = attempt >= maxAttempts;
        this.logger.log({
          category: 'smtp',
          action: 'send_email',
          status: isLast ? 'failure' : 'warning',
          message: isLast
            ? `SMTP delivery failed after ${attempt} attempts: ${safeErr}`
            : `Transient SMTP error on attempt ${attempt}/${maxAttempts}; retrying: ${safeErr}`,
          errorCode: 'SMTP_TRANSIENT_ERROR',
          details: { to: request.to, attempt, maxAttempts },
          durationMs,
        });

        if (!isLast) {
          const backoffMs = this.retryBaseDelayMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 200);
          await sleep(backoffMs);
        }
      } finally {
        transport?.close();
      }
    }

    const finalMsg = redactString(lastError instanceof Error ? lastError.message : String(lastError));
    throw new Error(`SMTP send failed after ${maxAttempts} attempts: ${finalMsg}`);
  }
}
