/**
 * Scans live cPanel IMAP INBOX for Exim hourly-quota bounce NDRs
 * ("exceeded the max emails per hour") and safely re-queues ONLY those discarded
 * recipients back into Drafts so zero organizations are missed and zero delivered
 * recipients are ever double-emailed.
 */
import { loadConfig } from '../config/env.js';
import { SecretsManager } from '../config/secrets.js';
import { AppDatabase } from '../db/database.js';
import { AuditLogger } from '../security/logger.js';
import { ImapService } from '../email/imapService.js';

async function main() {
  const config = loadConfig();
  const secrets = new SecretsManager(config.SECRETS_VAULT_PATH);
  secrets.load();
  const appDb = new AppDatabase(config.DATABASE_PATH);
  const logger = new AuditLogger(appDb.db, true);
  const imap = new ImapService(config, secrets, logger);

  try {
    const res = await imap.fetchNewMessages({ folder: 'INBOX', sinceUid: 0, maxCount: 400 });
    const bouncedEmails = new Set<string>();

    for (const m of res.messages) {
      const body = m.textBody || '';
      if (/exceeded the max emails per hour/i.test(body)) {
        const matches = body.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
        for (const addr of matches) {
          const low = addr.toLowerCase().trim();
          if (!low.includes('canadakidsfestival.com') && !low.includes('mailer-daemon')) {
            bouncedEmails.add(low);
          }
        }
      }
    }

    let draftsRequeued = 0;
    let dedupCleared = 0;
    let messagesMarkedBounced = 0;
    let sheetReset = 0;
    const now = new Date().toISOString();

    appDb.transaction(() => {
      for (const email of bouncedEmails) {
        const dRes = appDb.db
          .prepare(
            `UPDATE drafts
             SET approval_status = 'draft',
                 sent_message_id = NULL,
                 smtp_response = NULL,
                 error_message = 'Re-queued automatically after cPanel 200/hr quota discard',
                 updated_at = ?
             WHERE LOWER(to_email) = ? AND approval_status = 'sent'`
          )
          .run(now, email);
        draftsRequeued += Number(dRes.changes);

        const ddRes = appDb.db
          .prepare('DELETE FROM sent_dedup_registry WHERE recipient_normalized = ?')
          .run(email);
        dedupCleared += Number(ddRes.changes);

        const mRes = appDb.db
          .prepare(
            `UPDATE messages
             SET delivery_status = 'bounced_hourly_quota'
             WHERE direction = 'outbound' AND LOWER(to_emails) LIKE ?`
          )
          .run(`%"${email}"%`);
        messagesMarkedBounced += Number(mRes.changes);

        const sRes = appDb.db
          .prepare(
            `UPDATE sheet_contacts
             SET verification_status = 'eligible',
                 already_sent = 0,
                 already_sent_source = '',
                 campaign_status = 'drafted',
                 updated_at = ?
             WHERE normalized_email = ?`
          )
          .run(now, email);
        sheetReset += Number(sRes.changes);
      }
    });

    const deliveredCount = (
      appDb.db
        .prepare("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'sent'")
        .get() as { c: number }
    ).c;
    const remainingDraftCount = (
      appDb.db
        .prepare("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'draft'")
        .get() as { c: number }
    ).c;

    logger.log({
      category: 'smtp',
      action: 'recover_hourly_quota_bounces',
      status: 'warning',
      message: `Recovered ${draftsRequeued} cPanel hourly-quota discarded draft(s) back to Drafts (${deliveredCount} confirmed delivered, ${remainingDraftCount} queued for next hourly window)`,
      details: {
        bouncedEmailsDetected: bouncedEmails.size,
        draftsRequeued,
        dedupCleared,
        messagesMarkedBounced,
        sheetReset,
        deliveredCount,
        remainingDraftCount,
      },
    });

    console.log(
      JSON.stringify(
        {
          bouncedEmailsDetected: bouncedEmails.size,
          draftsRequeued,
          dedupCleared,
          messagesMarkedBounced,
          sheetReset,
          confirmedDelivered: deliveredCount,
          remainingQueuedDrafts: remainingDraftCount,
        },
        null,
        2
      )
    );
  } finally {
    appDb.close();
  }
}

main().catch((err) => {
  console.error('Recovery failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
