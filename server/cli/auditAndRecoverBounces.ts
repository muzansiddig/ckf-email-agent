/**
 * Full Live Inbox Bounce Auditor, DNS Deliverability Checker (SPF/DKIM/DMARC),
 * and Failed-Email Draft Recovery Tool for Canada Kids Festival.
 */
import dns from 'node:dns/promises';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { loadConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { AppDatabase } from '../db/database.js';
import { AuditLogger } from '../security/logger.js';
import { ImapService } from '../email/imapService.js';
import { SmtpService } from '../email/smtpService.js';

interface FailureRecord {
  email: string;
  category: string;
  reason: string;
  bounceDate: string;
  draftId: number | null;
}

async function resolveTxtSafe(host: string): Promise<string[]> {
  try {
    const records = await dns.resolveTxt(host);
    return records.map((chunks) => chunks.join(''));
  } catch {
    return [];
  }
}

async function checkDomainDnsAuth(domain: string) {
  const [rootTxt, dmarcTxt, dkimDefaultTxt, mxRecords] = await Promise.all([
    resolveTxtSafe(domain),
    resolveTxtSafe(`_dmarc.${domain}`),
    resolveTxtSafe(`default._domainkey.${domain}`),
    dns.resolveMx(domain).catch(() => []),
  ]);

  const spf = rootTxt.find((t) => t.toLowerCase().startsWith('v=spf1')) || null;
  const dmarc = dmarcTxt.find((t) => t.toLowerCase().startsWith('v=dmarc1')) || null;
  const dkim = dkimDefaultTxt.find((t) => t.toLowerCase().includes('v=dkim1')) || null;

  return { domain, spf, dmarc, dkimPresent: Boolean(dkim), dkimSample: dkim ? `${dkim.slice(0, 70)}...` : null, mxRecords };
}

async function main() {
  const shouldRequeue = process.argv.includes('--requeue');
  const config = loadConfig();
  const secrets = new SecretsManager(config.SECRETS_VAULT_PATH);
  secrets.load();
  const appDb = new AppDatabase(config.DATABASE_PATH);
  const logger = new AuditLogger(appDb.db, true);
  const imapService = new ImapService(config, secrets, logger);
  const smtpService = new SmtpService(config, secrets, logger);

  // 1. Live DNS SPF / DKIM / DMARC check
  const dnsAuth = await checkDomainDnsAuth('canadakidsfestival.com');

  // 2. Load latest sent draft per recipient from local CRM DB
  const sentMap = new Map<string, { id: number; updated_at: string; subject: string; text_body: string; html_body: string }>();
  const sentDrafts = appDb.db
    .prepare(
      `SELECT id, to_email, updated_at, subject, text_body, html_body
       FROM drafts WHERE approval_status = 'sent'`
    )
    .all() as Array<{ id: number; to_email: string; updated_at: string; subject: string; text_body: string; html_body: string }>;

  for (const d of sentDrafts) {
    const email = d.to_email.toLowerCase().trim();
    const prev = sentMap.get(email);
    if (!prev || d.updated_at > prev.updated_at) {
      sentMap.set(email, d);
    }
  }

  // 3. Scan ALL messages in live cPanel INBOX
  const client = new ImapFlow({
    host: config.IMAP_HOST,
    port: config.IMAP_PORT,
    secure: config.IMAP_SECURE,
    auth: { user: config.EMAIL_ADDRESS, pass: secrets.getEmailPassword() },
    logger: false,
  });

  await client.connect();
  const lock = await client.getMailboxLock('INBOX');

  const categories: Record<string, number> = {
    hourly_quota_old_already_resent: 0,
    hourly_quota_still_failed: 0,
    user_unknown_550: 0,
    policy_spam_dkim_spf_dmarc: 0,
    mailbox_full_or_temp: 0,
    connection_or_tls_or_dns: 0,
    other_bounce: 0,
    auto_reply_ooo: 0,
    human_or_real_reply: 0,
  };

  const stillFailed = new Map<string, FailureRecord>();
  const samplesByCategory: Record<string, Array<Record<string, unknown>>> = {};
  const realReplies: Array<{ uid: number; from: string; subject: string; date: string }> = [];
  const addSample = (cat: string, item: Record<string, unknown>) => {
    samplesByCategory[cat] = samplesByCategory[cat] || [];
    if (samplesByCategory[cat].length < 5) samplesByCategory[cat].push(item);
  };

  let totalScanned = 0;

  try {
    for await (const msg of client.fetch('1:*', { uid: true, source: true, internalDate: true })) {
      totalScanned++;
      if (!msg.source) continue;
      const parsed = await simpleParser(msg.source);
      const fromAddr = (parsed.from?.value?.[0]?.address || '').toLowerCase();
      const subject = (parsed.subject || '').trim();
      const text = (parsed.text || '').trim();
      const dateIso = (parsed.date || (msg.internalDate instanceof Date ? msg.internalDate : new Date())).toISOString();

      const isBounce =
        /mailer-daemon|postmaster|mail delivery|mail-daemon|bounces@/i.test(fromAddr) ||
        /mail delivery failed|undeliverable|delivery status notification|returned mail|failure notice|couldn't be delivered|not delivered|delivery has failed/i.test(
          subject
        );

      if (!isBounce) {
        if (
          /automatic reply|out of office|auto-reply|thank you for contacting|thank you for your email|we have received your|ticket|autoresponse|holiday closure|office is closed|away from/i.test(
            `${subject} ${text.slice(0, 400)}`
          )
        ) {
          categories.auto_reply_ooo++;
        } else {
          categories.human_or_real_reply++;
          if (realReplies.length < 15) {
            realReplies.push({ uid: msg.uid, from: fromAddr, subject, date: dateIso });
          }
        }
        continue;
      }

      // Extract failed recipient(s) matching our sent drafts
      const candidates = new Set<string>();
      const matches = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
      for (const m of matches) {
        const low = m.toLowerCase();
        if (sentMap.has(low)) {
          candidates.add(low);
        }
      }
      if (candidates.size === 0) {
        for (const m of matches) {
          const low = m.toLowerCase();
          if (!low.includes('canadakidsfestival.com') && !low.includes('mailer-daemon') && !low.includes('postmaster@')) {
            candidates.add(low);
            break;
          }
        }
      }

      let cat = 'other_bounce';
      if (/exceeded the max emails per hour/i.test(text)) {
        cat = 'hourly_quota';
      } else if (
        /user unknown|does not exist|no such user|mailbox not found|recipient rejected|550 5\.1\.1|550-5\.1\.1|550 5\.4\.1|address rejected|invalid recipient|recipient not found|account.*disabled|unknown user|no mailbox here|unroutable address|not found in|mailbox unavailable/i.test(
          text
        )
      ) {
        cat = 'user_unknown_550';
      } else if (
        /spf|dkim|dmarc|spam|blocked|blacklist|blocklist|reputation|proofpoint|mimecast|barracuda|550 5\.7\.|554 5\.7\.|policy|rejected for policy|unauthenticated|access denied|sender.*denied|relay access denied|high probability of spam|message rejected|content rejected|suspicious|listed on|rbl|spamhaus|sorbs|cloudmark/i.test(
          text
        )
      ) {
        cat = 'policy_spam_dkim_spf_dmarc';
      } else if (
        /quota exceeded|mailbox full|over quota|storage|452 4\.2\.2|temporarily deferred|try again later|421 /i.test(text)
      ) {
        cat = 'mailbox_full_or_temp';
      } else if (/retry time not reached|connection timed out|tls|ssl|dns|unrouteable|all relevant mx/i.test(text)) {
        cat = 'connection_or_tls_or_dns';
      }

      const diagLine =
        text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) =>
            /\b(550|551|552|553|554|421|450|451|452|Diagnostic-Code|exceeded the max|host .* said:|Remote Server returned|Unrouteable|retry time)/i.test(
              l
            )
          ) || text.slice(0, 240).replace(/\s+/g, ' ');

      for (const email of candidates) {
        const latestSent = sentMap.get(email);
        const bounceMs = new Date(dateIso).getTime();
        const latestSentMs = latestSent ? new Date(latestSent.updated_at).getTime() : 0;
        // Tolerance 3 minutes: if the bounce predates the latest successful resend, it was already retried later
        const isOldBeforeResend = Boolean(latestSent && bounceMs < latestSentMs - 180000);

        if (cat === 'hourly_quota') {
          if (isOldBeforeResend) {
            categories.hourly_quota_old_already_resent++;
            continue;
          }
          categories.hourly_quota_still_failed++;
        } else {
          if (isOldBeforeResend) continue;
          categories[cat]++;
        }

        const finalCat = cat === 'hourly_quota' ? 'hourly_quota_still_failed' : cat;
        stillFailed.set(email, {
          email,
          category: finalCat,
          reason: diagLine.slice(0, 260),
          bounceDate: dateIso,
          draftId: latestSent?.id ?? null,
        });
        addSample(finalCat, { email, reason: diagLine.slice(0, 220), date: dateIso });
      }
    }
  } finally {
    lock.release();
    await client.logout();
  }

  // 4. Requeue all genuinely still-failed drafts into Dashboard Drafts + cPanel INBOX.Drafts
  let requeuedInDb = 0;
  let cpanelDraftsSynced = 0;
  const mimesToSync: Buffer[] = [];

  if (shouldRequeue && stillFailed.size > 0) {
    const now = new Date().toISOString();
    appDb.transaction(() => {
      for (const rec of stillFailed.values()) {
        const dRes = appDb.db
          .prepare(
            `UPDATE drafts
             SET approval_status = 'draft',
                 sent_message_id = NULL,
                 smtp_response = NULL,
                 error_message = ?,
                 updated_at = ?
             WHERE LOWER(to_email) = ? AND approval_status = 'sent'`
          )
          .run(`[${rec.category}] ${rec.reason}`, now, rec.email);
        requeuedInDb += Number(dRes.changes);

        appDb.db.prepare('DELETE FROM sent_dedup_registry WHERE recipient_normalized = ?').run(rec.email);

        appDb.db
          .prepare(
            `UPDATE messages
             SET delivery_status = ?
             WHERE direction = 'outbound' AND LOWER(to_emails) LIKE ?`
          )
          .run(`bounced_${rec.category}`, `%"${rec.email}"%`);

        appDb.db
          .prepare(
            `UPDATE sheet_contacts
             SET verification_status = ?,
                 already_sent = 0,
                 already_sent_source = '',
                 campaign_status = 'drafted',
                 updated_at = ?
             WHERE normalized_email = ?`
          )
          .run(rec.category === 'user_unknown_550' ? 'needs_review' : 'eligible', now, rec.email);
      }
    });

    // Compile raw MIME and sync all requeued drafts to cPanel Webmail INBOX.Drafts in one IMAP session
    for (const rec of stillFailed.values()) {
      const orig = sentMap.get(rec.email);
      if (!orig) continue;
      const compiled = await smtpService.compileRawMime({
        to: rec.email,
        subject: orig.subject,
        text: orig.text_body,
        html: orig.html_body || undefined,
      });
      mimesToSync.push(compiled.rawMime);
    }

    if (mimesToSync.length > 0) {
      const syncRes = await imapService.appendBatchToDraftsFolder(mimesToSync);
      cpanelDraftsSynced = syncRes.appendedCount;
    }

    logger.log({
      category: 'smtp',
      action: 'audit_and_requeue_bounces',
      status: 'warning',
      message: `Audited ${totalScanned} INBOX messages: found ${stillFailed.size} still-failed deliveries, requeued ${requeuedInDb} to Dashboard Drafts and ${cpanelDraftsSynced} to cPanel INBOX.Drafts`,
      details: { categories, requeuedInDb, cpanelDraftsSynced },
    });
  }

  const finalSentCount = (
    appDb.db.prepare("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'sent'").get() as { c: number }
  ).c;
  const finalDraftCount = (
    appDb.db.prepare("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'draft'").get() as { c: number }
  ).c;

  appDb.close();

  console.log(
    JSON.stringify(
      {
        totalScanned,
        dnsAuth,
        categories,
        uniqueStillFailedCount: stillFailed.size,
        requeuedInDb,
        cpanelDraftsSynced,
        finalSentCount,
        finalDraftCount,
        samplesByCategory,
        realRepliesCount: realReplies.length,
        realRepliesSample: realReplies.slice(0, 8),
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('Audit failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
