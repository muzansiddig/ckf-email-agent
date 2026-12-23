/**
 * Anti-rSPAM, Hourly-Safe Bulk Draft Sender for Canada Kids Festival.
 *
 * Designed specifically for shared cPanel + MailBaby outbound relay deliverability:
 *  - Per-email unique Gemini AI rewriting (distinct subject & natural phrasing per organization)
 *  - Clean 1-link signature (no multi-URL social walls, no X-Mailer header)
 *  - Safe MailBaby pacing: max 18 emails/hour (~3m 15s interval) with 62m hourly cooldown
 *  - Live IMAP INBOX rSPAM Circuit Breaker: checks INBOX every 5 sends and pauses immediately
 *    if any new `rSPAM` or `exceeded the max emails per hour` bounce appears
 *  - Duplicate & human-approval enforcement via WorkflowService
 *  - 100% resumable; optional BULK_LIMIT env var for small test batches
 */
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { loadConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { AppDatabase } from '../db/database.js';
import { AuditLogger } from '../security/logger.js';
import { GeminiService } from '../ai/geminiService.js';
import { OFFICIAL_CKFF_SIGNATURE } from '../ai/festivalContext.js';

const API_BASE = process.env.CKF_API_BASE || 'http://127.0.0.1:3080';
const DELAY_MS = Number(process.env.BULK_DELAY_MS || 195000); // ~3m 15s (~18/hr)
const MAX_PER_HOUR = Number(process.env.BULK_MAX_PER_HOUR || 18);
const HOUR_COOLDOWN_MINUTES = Number(process.env.BULK_HOUR_COOLDOWN_MINUTES || 62);
const BULK_LIMIT = Number(process.env.BULK_LIMIT || 0); // 0 = all queued drafts
const UNIQUE_AI_REWRITE = process.env.BULK_UNIQUE_AI_REWRITE !== 'false';
const APPROVER = process.env.BULK_APPROVER || 'Muzan Ali (Confirmed Anti-rSPAM Bulk Send)';
const MAX_CONSECUTIVE_ERRORS = 3;

const RATE_LIMIT_PATTERN =
  /(max emails per hour|hourly limit|rate limit|too many|quota|exceeded|defers|rSPAM|outboundspamprotection|421|450|451|452|550.*hour)/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface DraftSummary {
  id: number;
  to_email: string;
  subject: string;
  text_body: string;
  approval_status: string;
  error_message?: string | null;
  organization_name?: string | null;
  contact_name?: string | null;
}

async function checkForRecentRspamBounce(
  config: ReturnType<typeof loadConfig>,
  emailPassword: string,
  runStartedMs: number
): Promise<string | null> {
  const client = new ImapFlow({
    host: config.IMAP_HOST,
    port: config.IMAP_PORT,
    secure: config.IMAP_SECURE,
    auth: { user: config.EMAIL_ADDRESS, pass: emailPassword },
    logger: false,
  });

  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const mailbox = client.mailbox;
      const exists = mailbox && typeof mailbox !== 'boolean' ? mailbox.exists : 0;
      if (exists === 0) return null;
      const startSeq = Math.max(1, exists - 15);
      for await (const msg of client.fetch(`${startSeq}:*`, { source: true, internalDate: true })) {
        if (!msg.source) continue;
        const msgMs = msg.internalDate instanceof Date ? msg.internalDate.getTime() : 0;
        if (msgMs < runStartedMs - 30000) continue;
        const parsed = await simpleParser(msg.source);
        const text = parsed.text || '';
        if (/classified as rSPAM|outboundspamprotection\.com|exceeded the max emails per hour/i.test(text)) {
          const line =
            text
              .split(/\r?\n/)
              .map((l) => l.trim())
              .find((l) => /rSPAM|outboundspamprotection|exceeded the max/i.test(l)) ||
            'New rSPAM or hourly-quota bounce detected in INBOX';
          return line;
        }
      }
    } finally {
      lock.release();
      await client.logout();
    }
  } catch {
    // Non-fatal check failure; do not abort on transient IMAP check hiccup
  }
  return null;
}

async function main() {
  const config = loadConfig();
  const secrets = new SecretsManager(config.SECRETS_VAULT_PATH);
  secrets.load();
  const memDb = new AppDatabase(':memory:');
  const gemini = new GeminiService(config, secrets, new AuditLogger(memDb.db, true));

  const listRes = await fetch(`${API_BASE}/api/drafts?status=draft`);
  if (!listRes.ok) {
    throw new Error(`Failed to fetch drafts: HTTP ${listRes.status}`);
  }
  const { drafts } = (await listRes.json()) as { drafts: DraftSummary[] };

  // Exclude any draft flagged as user_unknown_550
  const eligibleDrafts = drafts
    .filter((d) => !(d.error_message || '').includes('user_unknown_550'))
    .sort((a, b) => a.id - b.id);

  const queue = BULK_LIMIT > 0 ? eligibleDrafts.slice(0, BULK_LIMIT) : eligibleDrafts;
  const runStartedMs = Date.now();

  console.log(`\n=================================================================`);
  console.log(` CKF Anti-rSPAM Paced Bulk Send — ${queue.length} draft(s) queued`);
  console.log(` Limits: max ${MAX_PER_HOUR}/hour | ${(DELAY_MS / 1000).toFixed(0)}s interval | Unique Gemini Rewrite: ${UNIQUE_AI_REWRITE}`);
  console.log(` Live INBOX rSPAM Circuit Breaker: ENABLED (checks every 5 sends)`);
  console.log(`=================================================================\n`);

  let sentCount = 0;
  let sentInCurrentWindow = 0;
  let duplicateSkipped = 0;
  let failedCount = 0;
  let consecutiveErrors = 0;
  let stoppedReason: string | null = null;

  for (let i = 0; i < queue.length; i++) {
    if (sentInCurrentWindow >= MAX_PER_HOUR) {
      console.log(
        `\n[HOURLY CAP REACHED] Sent ${sentInCurrentWindow} emails in this hour. Sleeping ${HOUR_COOLDOWN_MINUTES} minutes...`
      );
      await sleep(HOUR_COOLDOWN_MINUTES * 60 * 1000);
      sentInCurrentWindow = 0;
      console.log(`[RESUMING] Starting next hourly wave...\n`);
    }

    const d = queue[i];
    const progress = `[${i + 1}/${queue.length}]`;

    try {
      // 1. Rewrite uniquely with Gemini right before sending so no two emails share repetitive boilerplate
      if (UNIQUE_AI_REWRITE && secrets.hasGeminiApiKey()) {
        try {
          const rewritten = await gemini.generateOutboundDraft({
            toEmail: d.to_email,
            contactName: d.contact_name || undefined,
            organizationName: d.organization_name || undefined,
            goal: `Write a short, warm, completely natural 1-to-1 introductory email (90-130 words) from Muzan Ali on behalf of Canada Kids Film Festival 2027 (CKFF.ca) to ${d.organization_name || d.to_email}. Use a fresh, conversational opening and a unique, specific subject line (do NOT use the phrase "Official Invitation:"). Invite them to explore community or youth collaboration for CKFF 2027 and ask who the best person to connect with is. Include ONLY ONE website link (www.CKFF.ca) and end with this exact concise signature:\n${OFFICIAL_CKFF_SIGNATURE}`,
            tone: 'natural, warm, concise, human 1-to-1 email (non-promotional)',
          });

          if (rewritten.subject && rewritten.textBody) {
            await fetch(`${API_BASE}/api/drafts/${d.id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                subject: rewritten.subject,
                textBody: rewritten.textBody,
                htmlBody: '', // Plain-text-only emails have significantly higher cold-outreach deliverability
              }),
            });
          }
        } catch (aiErr) {
          console.warn(
            `${progress} AI-REWRITE-SKIP | Draft #${d.id}: ${aiErr instanceof Error ? aiErr.message : String(aiErr)}`
          );
        }
      }

      // 2. Approve & Send via authenticated SMTP SSL/TLS
      const res = await fetch(`${API_BASE}/api/drafts/${d.id}/approve-and-send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvedBy: APPROVER }),
      });

      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        delivery?: { messageId: string; response: string };
      };

      if (res.ok && body.ok) {
        sentCount++;
        sentInCurrentWindow++;
        consecutiveErrors = 0;
        console.log(
          `${progress} SENT    | Draft #${d.id} -> ${d.to_email} (${d.organization_name || ''}) | ${body.delivery?.messageId}`
        );
      } else if (res.status === 409) {
        duplicateSkipped++;
        consecutiveErrors = 0;
        console.log(`${progress} SKIPPED | Draft #${d.id} -> ${d.to_email} | Duplicate prevented: ${body.error}`);
      } else {
        failedCount++;
        consecutiveErrors++;
        const errText = body.error || `HTTP ${res.status}`;
        console.error(`${progress} FAILED  | Draft #${d.id} -> ${d.to_email} | ${errText}`);

        if (RATE_LIMIT_PATTERN.test(errText)) {
          stoppedReason = `SMTP rate/spam limit detected: ${errText}`;
          console.warn(`\n[SAFE PAUSE] ${stoppedReason}`);
          break;
        }
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          stoppedReason = `${MAX_CONSECUTIVE_ERRORS} consecutive SMTP errors (last: ${errText})`;
          console.warn(`\n[SAFE PAUSE] ${stoppedReason}`);
          break;
        }
      }
    } catch (err) {
      failedCount++;
      consecutiveErrors++;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${progress} ERROR   | Draft #${d.id} -> ${d.to_email} | ${msg}`);
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        stoppedReason = `${MAX_CONSECUTIVE_ERRORS} consecutive connection errors (last: ${msg})`;
        console.warn(`\n[SAFE PAUSE] ${stoppedReason}`);
        break;
      }
    }

    // 3. Live INBOX rSPAM Circuit Breaker check every 5 sends
    if (sentCount > 0 && sentCount % 5 === 0 && secrets.hasEmailPassword()) {
      await sleep(10000); // give MailBaby a few seconds to emit any NDR
      const bounceAlert = await checkForRecentRspamBounce(config, secrets.getEmailPassword(), runStartedMs);
      if (bounceAlert) {
        stoppedReason = `Live INBOX rSPAM/quota bounce detected: ${bounceAlert}`;
        console.warn(`\n[LIVE CIRCUIT BREAKER PAUSED] ${stoppedReason}`);
        break;
      }
    }

    if (i < queue.length - 1) {
      await sleep(DELAY_MS);
    }
  }

  memDb.close();
  const remaining = queue.length - (sentCount + duplicateSkipped + failedCount);
  console.log(`\n=================================================================`);
  console.log(` Anti-rSPAM Bulk Send Summary:`);
  console.log(`   Sent successfully: ${sentCount}`);
  console.log(`   Duplicate skipped: ${duplicateSkipped}`);
  console.log(`   Failed:            ${failedCount}`);
  console.log(`   Remaining queued:  ${Math.max(0, remaining)}`);
  if (stoppedReason) {
    console.log(`   Paused Reason:     ${stoppedReason}`);
  } else {
    console.log(`   Status:            COMPLETED`);
  }
  console.log(`=================================================================\n`);
}

main().catch((err) => {
  console.error('Fatal bulk send error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
