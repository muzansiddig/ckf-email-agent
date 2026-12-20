import dns from 'node:dns/promises';
import { CrmRepository, extractDomain, SheetContactRow } from '../db/repository.js';
import { ImapService } from '../email/imapService.js';
import { WorkflowService } from './workflowService.js';
import { AuditLogger } from '../security/logger.js';
import { redactString } from '../security/redactor.js';
import { buildPersonalizedCkffInvitation } from '../ai/festivalContext.js';
import { SmtpService } from '../email/smtpService.js';

export const DEFAULT_CKFF_SHEET_URL =
  'https://docs.google.com/spreadsheets/d/1y3__eZPgRMzIOv-bY8hizP8akFHNSXBk7wwJc4f5X_c/edit?gid=0#gid=0';

export interface VerificationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

const EMAIL_SYNTAX_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const PLACEHOLDER_PATTERN = /(\[enter|example\.com|test@test|your-?email|placeholder|n\/a|none)/i;

const GENERIC_MAIL_DOMAINS = new Set([
  'gmail.com',
  'yahoo.com',
  'yahoo.ca',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'rogers.com',
  'bell.net',
  'shaw.ca',
  'telus.net',
  'sympatico.ca',
]);

/**
 * Converts a Google Sheets edit/view URL into its direct CSV export URL.
 */
export function buildGoogleSheetCsvUrl(inputUrl: string): string {
  const trimmed = inputUrl.trim();
  const idMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!idMatch) {
    throw new Error('Invalid Google Sheets URL. Expected https://docs.google.com/spreadsheets/d/<ID>/...');
  }
  const sheetId = idMatch[1];
  const gidMatch = trimmed.match(/[?&#]gid=(\d+)/);
  const gid = gidMatch ? gidMatch[1] : '0';
  return `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv&gid=${gid}`;
}

/**
 * RFC 4180 compliant CSV parser (handles quoted commas, escaped quotes, and multiline cells).
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell);
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        i++;
      } else if (ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function isSheetStatusAlreadySent(statusRaw: string, dateSentRaw: string): string | null {
  const dateSent = dateSentRaw.trim();
  const status = statusRaw.trim().toLowerCase();
  if (dateSent) {
    return `Sheet Date Sent (${dateSent})`;
  }
  if (!status || status === 'not sent' || status === 'not contacted' || status === 'pending' || status === 'new') {
    return null;
  }
  if (
    status.includes('sent') ||
    status.includes('replied') ||
    status.includes('invited') ||
    status.includes('contacted') ||
    status.includes('follow') ||
    status.includes('interested')
  ) {
    return `Sheet Status ("${statusRaw.trim()}")`;
  }
  return null;
}

function extractHostDomain(urlStr: string): string | null {
  if (!urlStr.trim()) return null;
  try {
    const u = new URL(urlStr.startsWith('http') ? urlStr : `https://${urlStr}`);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return null;
  }
}

export interface SheetSyncResult {
  sheetUrl: string;
  imported: number;
  eligible: number;
  needsReview: number;
  blocked: number;
  alreadySentDetected: number;
  duplicatesInSheet: number;
  invalidOrMissingEmail: number;
  mxFailedDomains: number;
  imapSentChecked: number;
}

export class SheetCampaignService {
  private readonly mxCache = new Map<string, boolean>();

  constructor(
    private readonly repo: CrmRepository,
    private readonly imap: ImapService,
    private readonly smtp: SmtpService,
    private readonly workflow: WorkflowService,
    private readonly logger: AuditLogger
  ) {}

  private async checkDomainMx(domain: string): Promise<boolean> {
    const clean = domain.toLowerCase().trim();
    if (this.mxCache.has(clean)) {
      return this.mxCache.get(clean)!;
    }
    try {
      const records = await Promise.race([
        dns.resolveMx(clean),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('MX_TIMEOUT')), 4000)),
      ]);
      const valid = Array.isArray(records) && records.length > 0;
      this.mxCache.set(clean, valid);
      return valid;
    } catch {
      // Fallback: check if domain has A record (RFC 5321 implicit MX fallback)
      try {
        const a = await Promise.race([
          dns.resolve4(clean),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('A_TIMEOUT')), 3000)),
        ]);
        const valid = Array.isArray(a) && a.length > 0;
        this.mxCache.set(clean, valid);
        return valid;
      } catch {
        this.mxCache.set(clean, false);
        return false;
      }
    }
  }

  /**
   * Imports organizations from the Google Sheet, syncs them to the CRM, cross-checks
   * live cPanel IMAP Sent history + CRM outbound history + sheet duplicates + DNS MX records,
   * and classifies every row as `eligible`, `needs_review`, or `blocked`.
   */
  public async syncAndVerifyGoogleSheet(
    sheetUrl: string,
    options: { checkImapSent?: boolean; verifyMx?: boolean } = {}
  ): Promise<SheetSyncResult> {
    const start = Date.now();
    const csvUrl = buildGoogleSheetCsvUrl(sheetUrl);

    const res = await fetch(csvUrl, { redirect: 'follow' });
    if (!res.ok) {
      throw new Error(`Failed to fetch Google Sheet CSV (HTTP ${res.status}). Ensure link sharing is enabled.`);
    }
    const contentType = res.headers.get('content-type') || '';
    const csvText = await res.text();
    if (contentType.includes('text/html') || csvText.trim().startsWith('<!DOCTYPE html')) {
      throw new Error('Google Sheet is private (received HTML login page instead of CSV). Enable "Anyone with the link can view".');
    }

    const parsedRows = parseCsv(csvText);
    const headerIdx = parsedRows.findIndex(
      (r) => (r[0] || '').trim() === '#' && (r[1] || '').toLowerCase().includes('organization')
    );
    if (headerIdx === -1) {
      throw new Error('Could not find expected header row ("#", "Organization / School / Venue Name", ...) in Google Sheet.');
    }

    const headers = parsedRows[headerIdx].map((h) => h.trim().toLowerCase());
    const col = (namePart: string, fallbackIdx: number): number => {
      const idx = headers.findIndex((h) => h.includes(namePart));
      return idx >= 0 ? idx : fallbackIdx;
    };

    const idxRowNum = col('#', 0);
    const idxOrg = col('organization', 1);
    const idxCat = col('category', 2);
    const idxContact = col('contact person', 3);
    const idxRole = col('role', 4);
    const idxEmail = col('email', 5);
    const idxPhone = col('phone', 6);
    const idxWebsite = col('website', 7);
    const idxForm = col('contact form', 8);
    const idxSocial = col('social', 9);
    const idxChannel = col('channel', 10);
    const idxDateSent = col('date sent', 11);
    const idxStatus = col('current status', 12);
    const idxNextFu = col('next follow-up', 13);
    const idxInterest = col('interested in', 14);
    const idxAdmin = col('sent to admin', 15);
    const idxNotes = col('notes', 16);

    // Cross-check historical cPanel IMAP Sent recipients so we never re-send to anyone contacted before!
    const imapSentSet =
      options.checkImapSent !== false ? await this.imap.listSentRecipientEmails() : new Set<string>();

    const rawDataRows = parsedRows
      .slice(headerIdx + 1)
      .filter((r) => (r[idxOrg] || '').trim().length > 0 || (r[idxEmail] || '').trim().length > 0);

    // Pre-collect unique domains for fast concurrent DNS MX validation
    const domainsToCheck = new Set<string>();
    const rawEntries = rawDataRows.map((r, i) => {
      const emailRaw = (r[idxEmail] || '').trim();
      const normalizedEmail = emailRaw.toLowerCase();
      if (EMAIL_SYNTAX_REGEX.test(normalizedEmail)) {
        const d = extractDomain(normalizedEmail);
        if (d) domainsToCheck.add(d);
      }
      return {
        sheet_row_num: (r[idxRowNum] || String(i + 1)).trim(),
        organization_name: (r[idxOrg] || '').trim(),
        category: (r[idxCat] || '').trim(),
        contact_name: (r[idxContact] || '').trim(),
        role: (r[idxRole] || '').trim(),
        email: emailRaw,
        normalized_email: normalizedEmail,
        phone: (r[idxPhone] || '').trim(),
        website: (r[idxWebsite] || '').trim(),
        contact_form_url: (r[idxForm] || '').trim(),
        social_media: (r[idxSocial] || '').trim(),
        channel_used: (r[idxChannel] || '').trim(),
        sheet_date_sent: (r[idxDateSent] || '').trim(),
        sheet_status: (r[idxStatus] || '').trim(),
        sheet_next_followup: (r[idxNextFu] || '').trim(),
        interest_area: (r[idxInterest] || '').trim(),
        sent_to_admin: (r[idxAdmin] || '').trim(),
        notes: (r[idxNotes] || '').trim(),
      };
    });

    // Run DNS MX verification in controlled parallel batches of 20 domains
    if (options.verifyMx !== false) {
      const domainArray = Array.from(domainsToCheck);
      const batchSize = 20;
      for (let i = 0; i < domainArray.length; i += batchSize) {
        const slice = domainArray.slice(i, i + batchSize);
        await Promise.all(slice.map((d) => this.checkDomainMx(d)));
      }
    }

    const seenInSheet = new Map<string, string>(); // normalized_email -> first row number
    const stats: SheetSyncResult = {
      sheetUrl,
      imported: 0,
      eligible: 0,
      needsReview: 0,
      blocked: 0,
      alreadySentDetected: 0,
      duplicatesInSheet: 0,
      invalidOrMissingEmail: 0,
      mxFailedDomains: 0,
      imapSentChecked: imapSentSet.size,
    };

    const nowIso = new Date().toISOString();

    this.repo.transaction(() => {
      for (const entry of rawEntries) {
        // Upsert CRM Organization & Contact
        const emailDomain = EMAIL_SYNTAX_REGEX.test(entry.normalized_email)
          ? extractDomain(entry.normalized_email)
          : null;
        const websiteDomain = extractHostDomain(entry.website);
        const org = this.repo.upsertOrganization({
          name: entry.organization_name || 'Unknown Organization',
          domain: websiteDomain ?? emailDomain,
          category: entry.category || 'general',
          website: entry.website || null,
          notes: [entry.interest_area ? `Interest: ${entry.interest_area}` : '', entry.notes]
            .filter(Boolean)
            .join(' | '),
        });

        let contactId: number | null = null;
        if (EMAIL_SYNTAX_REGEX.test(entry.normalized_email)) {
          const contact = this.repo.upsertContact({
            email: entry.normalized_email,
            name: entry.contact_name || entry.organization_name,
            organization_id: org.id,
            role: entry.role,
            phone: entry.phone,
          });
          contactId = contact.id;
        }

        const saved = this.repo.upsertSheetContact({
          sheet_url: sheetUrl,
          ...entry,
          organization_id: org.id,
          contact_id: contactId,
        });
        stats.imported++;

        // ===== MULTI-STAGE ACCURACY & PRIOR-SEND VERIFICATION =====
        const issues: VerificationIssue[] = [];
        let mxValid: number | null = null;
        let alreadySent = false;
        let alreadySentSource = '';

        // 1. Organization Name accuracy
        if (!entry.organization_name || PLACEHOLDER_PATTERN.test(entry.organization_name)) {
          issues.push({
            severity: 'error',
            code: 'INVALID_ORG_NAME',
            message: 'Missing or placeholder organization name.',
          });
        }

        // 2. Email presence & syntax accuracy
        if (!entry.normalized_email) {
          stats.invalidOrMissingEmail++;
          issues.push({
            severity: 'error',
            code: 'MISSING_EMAIL',
            message: entry.contact_form_url
              ? `No email address listed (Contact Form only: ${entry.contact_form_url}).`
              : 'No email address listed.',
          });
        } else if (!EMAIL_SYNTAX_REGEX.test(entry.normalized_email) || PLACEHOLDER_PATTERN.test(entry.normalized_email)) {
          stats.invalidOrMissingEmail++;
          issues.push({
            severity: 'error',
            code: 'INVALID_EMAIL_SYNTAX',
            message: `Invalid or placeholder email format: "${entry.email}".`,
          });
        } else {
          // 3. Live DNS MX Record check
          if (emailDomain && options.verifyMx !== false) {
            const okMx = this.mxCache.get(emailDomain) ?? false;
            mxValid = okMx ? 1 : 0;
            if (!okMx) {
              stats.mxFailedDomains++;
              issues.push({
                severity: 'error',
                code: 'INVALID_MAIL_DOMAIN_MX',
                message: `Mail domain "${emailDomain}" failed DNS MX/A verification (likely bounce/typo).`,
              });
            }
          }

          // 4. Duplicate email within the Google Sheet itself
          if (seenInSheet.has(entry.normalized_email)) {
            stats.duplicatesInSheet++;
            issues.push({
              severity: 'error',
              code: 'DUPLICATE_IN_SHEET',
              message: `Duplicate email in Google Sheet (already listed in Row #${seenInSheet.get(entry.normalized_email)}).`,
            });
          } else {
            seenInSheet.set(entry.normalized_email, entry.sheet_row_num);
          }

          // 5. Website vs Email domain alignment warning (soft check for human review)
          if (
            websiteDomain &&
            emailDomain &&
            !GENERIC_MAIL_DOMAINS.has(emailDomain) &&
            !emailDomain.endsWith(websiteDomain) &&
            !websiteDomain.endsWith(emailDomain)
          ) {
            issues.push({
              severity: 'warning',
              code: 'DOMAIN_MISMATCH_WARNING',
              message: `Email domain (${emailDomain}) differs from website domain (${websiteDomain}) — please verify.`,
            });
          }
        }

        // 6. Prior-Send Cross-Check: Sheet Status, Local CRM/Dedup DB, AND cPanel IMAP Sent folder
        const sheetSentReason = isSheetStatusAlreadySent(entry.sheet_status, entry.sheet_date_sent);
        if (sheetSentReason) {
          alreadySent = true;
          alreadySentSource = sheetSentReason;
        }
        if (!alreadySent && entry.normalized_email) {
          const priorCrm = this.repo.findPriorOutboundToEmail(entry.normalized_email);
          if (priorCrm) {
            alreadySent = true;
            alreadySentSource = `CRM Sent History (${priorCrm.source} at ${priorCrm.sentAt.slice(0, 10)})`;
          }
        }
        if (!alreadySent && entry.normalized_email && imapSentSet.has(entry.normalized_email)) {
          alreadySent = true;
          alreadySentSource = 'cPanel IMAP Sent Folder (previously emailed)';
        }

        if (alreadySent) {
          stats.alreadySentDetected++;
          issues.push({
            severity: 'error',
            code: 'ALREADY_SENT_BEFORE',
            message: `Already contacted previously: ${alreadySentSource}. Blocked from re-sending.`,
          });
        }

        // 7. Soft data completeness warnings
        if (!entry.contact_name) {
          issues.push({
            severity: 'warning',
            code: 'MISSING_CONTACT_NAME',
            message: 'No contact person name specified (will address organization team).',
          });
        }

        const hasError = issues.some((i) => i.severity === 'error');
        const hasWarning = issues.some((i) => i.severity === 'warning');

        let verificationStatus: SheetContactRow['verification_status'];
        if (hasError) {
          verificationStatus = 'blocked';
          stats.blocked++;
        } else if (hasWarning && saved.human_verified !== 1) {
          verificationStatus = 'needs_review';
          stats.needsReview++;
        } else {
          verificationStatus = 'eligible';
          stats.eligible++;
        }

        const nextCampaignStatus =
          alreadySent && saved.campaign_status === 'synced' ? 'sent' : saved.campaign_status;

        this.repo.updateSheetContactVerification(saved.id, {
          verification_status: verificationStatus,
          mx_valid: mxValid,
          already_sent: alreadySent ? 1 : 0,
          already_sent_source: alreadySentSource,
          verification_issues_json: JSON.stringify(issues),
          campaign_status: nextCampaignStatus,
          verified_at: nowIso,
        });
      }
    });

    this.logger.log({
      category: 'crm',
      action: 'sync_google_sheet',
      status: 'success',
      message: `Synced & verified ${stats.imported} Google Sheet rows: ${stats.eligible} eligible, ${stats.needsReview} need review, ${stats.blocked} blocked (${stats.alreadySentDetected} already sent, ${stats.duplicatesInSheet} duplicates, ${stats.mxFailedDomains} MX failures)`,
      details: stats as unknown as Record<string, unknown>,
      durationMs: Date.now() - start,
    });

    return stats;
  }

  /**
   * Allows a human operator to verify and promote a `needs_review` row to `eligible`.
   * Strictly refuses to unblock rows with hard errors (invalid email, MX fail, duplicate, already sent).
   */
  public humanVerifyRow(rowId: number): SheetContactRow {
    const row = this.repo.getSheetContactById(rowId);
    if (!row) throw new Error(`Sheet row #${rowId} not found.`);
    if (row.verification_status === 'blocked' || row.already_sent === 1) {
      throw new Error(
        `Row #${row.sheet_row_num} (${row.organization_name}) has blocking errors (already sent, duplicate, or invalid email/MX) and cannot be unblocked.`
      );
    }
    const updated = this.repo.updateSheetContactVerification(row.id, {
      human_verified: 1,
      verification_status: 'eligible',
      verified_at: new Date().toISOString(),
    })!;
    this.logger.log({
      category: 'workflow',
      action: 'human_verify_sheet_row',
      entityType: 'sheet_contact',
      entityId: row.id,
      status: 'success',
      message: `Human verified sheet row #${row.sheet_row_num} (${row.organization_name} <${row.email}>) as eligible`,
    });
    return updated;
  }

  /**
   * Generates personalized Gemini AI drafts for verified, eligible Google Sheet rows.
   * Re-checks prior-send status live BEFORE generating each draft.
   * Every draft enters `pending_approval` — NEVER auto-sent without human approval.
   */
  public async generatePersonalizedCampaignDrafts(input: {
    rowIds: number[];
    followupDate?: string | null;
    followupDays?: number | null;
    campaignInstructions?: string;
    saveAsDraft?: boolean;
    syncToImapDrafts?: boolean;
  }): Promise<{
    created: Array<{ rowId: number; draftId: number; organization: string; email: string; subject: string }>;
    skipped: Array<{ rowId: number; organization: string; reason: string }>;
  }> {
    const created: Array<{ rowId: number; draftId: number; organization: string; email: string; subject: string }> = [];
    const skipped: Array<{ rowId: number; organization: string; reason: string }> = [];

    for (const rowId of input.rowIds) {
      const row = this.repo.getSheetContactById(rowId);
      if (!row) {
        skipped.push({ rowId, organization: 'Unknown', reason: 'Row not found' });
        continue;
      }

      // Hard verification gate before allowing draft creation
      if (row.verification_status !== 'eligible') {
        skipped.push({
          rowId,
          organization: row.organization_name,
          reason: `Not eligible (status: ${row.verification_status}). Verify data accuracy first.`,
        });
        continue;
      }
      if (row.already_sent === 1) {
        skipped.push({
          rowId,
          organization: row.organization_name,
          reason: `Blocked: already sent before (${row.already_sent_source}).`,
        });
        continue;
      }

      // Fresh real-time check against CRM outbound messages & active drafts
      const priorSend = this.repo.findPriorOutboundToEmail(row.normalized_email);
      if (priorSend) {
        this.repo.updateSheetContactVerification(row.id, {
          verification_status: 'blocked',
          already_sent: 1,
          already_sent_source: priorSend.source,
          campaign_status: 'sent',
        });
        skipped.push({
          rowId,
          organization: row.organization_name,
          reason: `Blocked: email already sent previously (${priorSend.source}).`,
        });
        continue;
      }

      const activeDraft = this.repo.hasActiveDraftForEmail(row.normalized_email);
      if (activeDraft) {
        skipped.push({
          rowId,
          organization: row.organization_name,
          reason: `Active draft #${activeDraft.id} already exists (${activeDraft.approval_status}).`,
        });
        continue;
      }

      // Determine exact follow-up date: campaign input date > row's Next Follow-Up Date > relative days
      let resolvedFollowupDate: string | null = null;
      const candidateDate = input.followupDate?.trim() || row.sheet_next_followup.trim();
      if (candidateDate) {
        const parsed = new Date(candidateDate);
        if (!Number.isNaN(parsed.getTime())) {
          resolvedFollowupDate = parsed.toISOString();
        }
      }

      const personalizedGoal = [
        `Write a genuinely personalized, warm, and professional outreach email for Canada Kids Film Festival (CKFF 2027) from organizations@canadakidsfestival.com tailored specifically to "${row.organization_name}".`,
        row.category ? `Organization Category & Audience: ${row.category}.` : '',
        row.contact_name ? `Address Contact / Team: ${row.contact_name}${row.role ? ` (${row.role})` : ''}.` : '',
        row.interest_area ? `Specific Alignment / Area of Interest: ${row.interest_area}.` : '',
        row.website ? `Their Website: ${row.website}.` : '',
        row.notes ? `Context Notes: ${row.notes}.` : '',
        input.campaignInstructions?.trim()
          ? `Campaign Instructions: ${input.campaignInstructions.trim()}`
          : 'Invite them to collaborate as a community partner, share youth/family film & volunteer opportunities, or join CKFF 2027, and propose a brief introductory call or sending our partner package.',
      ]
        .filter(Boolean)
        .join('\n');

      try {
        const draft = await this.workflow.createOutboundDraft({
          toEmail: row.normalized_email,
          contactName: row.contact_name || row.organization_name,
          organizationName: row.organization_name,
          organizationCategory: row.category || 'community_partner',
          useAi: true,
          aiGoal: personalizedGoal,
          scheduleFollowupDate: resolvedFollowupDate,
          scheduleFollowupDays: resolvedFollowupDate ? null : (input.followupDays ?? 7),
          submitForApproval: input.saveAsDraft === true ? false : true,
          syncToImapDrafts: input.syncToImapDrafts ?? true,
        });

        this.repo.updateSheetContactVerification(row.id, {
          draft_id: draft.id,
          campaign_status: 'drafted',
        });

        created.push({
          rowId: row.id,
          draftId: draft.id,
          organization: row.organization_name,
          email: row.normalized_email,
          subject: draft.subject,
        });
      } catch (err) {
        skipped.push({
          rowId,
          organization: row.organization_name,
          reason: redactString(err instanceof Error ? err.message : String(err)),
        });
      }
    }

    return { created, skipped };
  }

  /**
   * Generates personalized official CKFF 2027 invitation drafts (using Muzan Ali's official template
   * customized per Contact Name, Organization Name, and Interest Area) for all verified eligible
   * Google Sheet rows and saves them into Dashboard Drafts + optionally batch-syncs to cPanel INBOX.Drafts.
   * NEVER sends any email without explicit human approval.
   */
  public async generateOfficialTemplateDraftsForEligible(options: {
    rowIds?: number[];
    replaceExistingDrafts?: boolean;
    followupDays?: number;
    syncToCpanelDrafts?: boolean;
    maxImapSync?: number;
  } = {}): Promise<{
    createdCount: number;
    updatedCount: number;
    skippedCount: number;
    cpanelSyncedCount: number;
    cpanelFailedCount: number;
    sampleDraftIds: number[];
  }> {
    const allEligible = this.repo.listSheetContacts({
      verificationStatus: 'eligible',
      limit: 1000,
      offset: 0,
    }).rows;

    const targetRows = options.rowIds
      ? allEligible.filter((r) => options.rowIds!.includes(r.id))
      : allEligible;

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const sampleDraftIds: number[] = [];
    const mimesToSync: Buffer[] = [];
    const followupDays = options.followupDays ?? 14;
    const maxImapSync = options.maxImapSync ?? 1000;

    for (const row of targetRows) {
      if (row.already_sent === 1 || row.campaign_status === 'sent') {
        skippedCount++;
        continue;
      }

      const priorSend = this.repo.findPriorOutboundToEmail(row.normalized_email);
      if (priorSend) {
        this.repo.updateSheetContactVerification(row.id, {
          verification_status: 'blocked',
          already_sent: 1,
          already_sent_source: priorSend.source,
          campaign_status: 'sent',
        });
        skippedCount++;
        continue;
      }

      const invitation = buildPersonalizedCkffInvitation({
        organizationName: row.organization_name,
        contactName: row.contact_name,
        role: row.role,
        interestArea: row.interest_area,
        category: row.category,
      });

      const activeDraft = this.repo.hasActiveDraftForEmail(row.normalized_email);
      if (activeDraft) {
        if (options.replaceExistingDrafts) {
          const updated = this.workflow.updateDraft(activeDraft.id, {
            subject: invitation.subject,
            textBody: invitation.textBody,
            htmlBody: invitation.htmlBody,
            approvalStatus: 'draft',
            scheduleFollowupDays: followupDays,
          });
          updatedCount++;
          if (sampleDraftIds.length < 10) sampleDraftIds.push(updated.id);
          if (options.syncToCpanelDrafts && mimesToSync.length < maxImapSync) {
            const compiled = await this.smtp.compileRawMime({
              to: updated.to_email,
              subject: updated.subject,
              text: updated.text_body,
              html: updated.html_body || undefined,
            });
            mimesToSync.push(compiled.rawMime);
          }
        } else {
          skippedCount++;
        }
        continue;
      }

      const draft = await this.workflow.createOutboundDraft({
        toEmail: row.normalized_email,
        contactName: row.contact_name || row.organization_name,
        organizationName: row.organization_name,
        organizationCategory: row.category || 'community_partner',
        subject: invitation.subject,
        textBody: invitation.textBody,
        htmlBody: invitation.htmlBody,
        useAi: false,
        scheduleFollowupDays: followupDays,
        submitForApproval: false, // Saved in Drafts (NEVER auto-sent!)
        syncToImapDrafts: false,  // Batch-synced in a single IMAP session below
      });

      this.repo.updateSheetContactVerification(row.id, {
        draft_id: draft.id,
        campaign_status: 'drafted',
      });

      createdCount++;
      if (sampleDraftIds.length < 10) sampleDraftIds.push(draft.id);

      if (options.syncToCpanelDrafts && mimesToSync.length < maxImapSync) {
        const compiled = await this.smtp.compileRawMime({
          to: draft.to_email,
          subject: draft.subject,
          text: draft.text_body,
          html: draft.html_body || undefined,
        });
        mimesToSync.push(compiled.rawMime);
      }
    }

    let cpanelSyncedCount = 0;
    let cpanelFailedCount = 0;
    if (options.syncToCpanelDrafts && mimesToSync.length > 0) {
      const syncRes = await this.imap.appendBatchToDraftsFolder(mimesToSync);
      cpanelSyncedCount = syncRes.appendedCount;
      cpanelFailedCount = syncRes.failedCount;
    }

    this.logger.log({
      category: 'workflow',
      action: 'generate_official_template_drafts',
      status: 'success',
      message: `Prepared personalized CKFF 2027 invitation drafts: ${createdCount} created, ${updatedCount} updated, ${skippedCount} skipped, ${cpanelSyncedCount} synced to cPanel INBOX.Drafts`,
    });

    return {
      createdCount,
      updatedCount,
      skippedCount,
      cpanelSyncedCount,
      cpanelFailedCount,
      sampleDraftIds,
    };
  }
}
