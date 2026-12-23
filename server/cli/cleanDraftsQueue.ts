/**
 * Quarantines dead 550 (user_unknown_550) mailboxes out of active Drafts (saving their Contact Form URL
 * in rejection_reason) and refreshes all remaining active drafts with the clean 1-link anti-rSPAM signature.
 */
import { loadConfig } from '../config/env.js';
import { AppDatabase } from '../db/database.js';
import { buildPersonalizedCkffInvitation } from '../ai/festivalContext.js';
import { computeContentHash } from '../email/dedup.js';

function main() {
  const config = loadConfig();
  const appDb = new AppDatabase(config.DATABASE_PATH);
  const now = new Date().toISOString();

  let quarantined550 = 0;
  let cleanedDrafts = 0;

  appDb.transaction(() => {
    const deadDrafts = appDb.db
      .prepare(
        `SELECT id, to_email, error_message FROM drafts
         WHERE approval_status = 'draft' AND error_message LIKE '%[user_unknown_550]%'`
      )
      .all() as Array<{ id: number; to_email: string; error_message: string }>;

    for (const d of deadDrafts) {
      const sheetRow = appDb.db
        .prepare('SELECT contact_form_url FROM sheet_contacts WHERE normalized_email = ? LIMIT 1')
        .get(d.to_email.toLowerCase()) as { contact_form_url?: string } | undefined;
      const formHint = sheetRow?.contact_form_url ? ` Use Contact Form instead: ${sheetRow.contact_form_url}` : '';
      appDb.db
        .prepare(
          `UPDATE drafts
           SET approval_status = 'rejected', rejection_reason = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(`Dead/rejected mailbox (550 5.1.0/5.4.1) — quarantined from sending.${formHint}`, now, d.id);
      quarantined550++;
    }

    const validDrafts = appDb.db
      .prepare(
        `SELECT d.id, d.to_email, s.organization_name, s.contact_name, s.role, s.interest_area, s.category
         FROM drafts d
         LEFT JOIN sheet_contacts s ON s.normalized_email = LOWER(d.to_email)
         WHERE d.approval_status = 'draft'`
      )
      .all() as Array<{
      id: number;
      to_email: string;
      organization_name?: string;
      contact_name?: string;
      role?: string;
      interest_area?: string;
      category?: string;
    }>;

    for (const d of validDrafts) {
      if (!d.organization_name) continue;
      const clean = buildPersonalizedCkffInvitation({
        organizationName: d.organization_name,
        contactName: d.contact_name || '',
        role: d.role || '',
        interestArea: d.interest_area || '',
        category: d.category || '',
      });
      const hash = computeContentHash({
        toEmail: d.to_email,
        subject: clean.subject,
        textBody: clean.textBody,
      });
      appDb.db
        .prepare(
          `UPDATE drafts
           SET subject = ?, text_body = ?, html_body = '', content_hash = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(clean.subject, clean.textBody, hash, now, d.id);
      cleanedDrafts++;
    }
  });

  const remaining = (
    appDb.db.prepare("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'draft'").get() as { c: number }
  ).c;
  const rejected = (
    appDb.db.prepare("SELECT COUNT(*) AS c FROM drafts WHERE approval_status = 'rejected'").get() as { c: number }
  ).c;
  appDb.close();

  console.log(
    JSON.stringify(
      { quarantined550, cleanedDrafts, remainingActiveDrafts: remaining, totalQuarantinedRejected: rejected },
      null,
      2
    )
  );
}

main();
