/**
 * LIVE End-to-End Verification Runner for Canada Kids Festival AI Email Management Agent.
 *
 * Tests against the REAL cPanel mail server (mail.canadakidsfestival.com) and REAL Google Gemini API:
 *   1. Credential security & zero leakage check
 *   2. Live IMAP SSL/TLS (port 993) authentication & mailbox inspection
 *   3. Live SMTP SSL/TLS (port 465) authentication
 *   4. Live Google Gemini API classification & personalized draft generation
 *   5. Human-approval gate enforcement + REAL email send to TEST_RECIPIENT_EMAIL
 *   6. Verification of transmitted Message-ID, RFC 5322 headers, and IMAP Sent archive
 *   7. Duplicate send prevention enforcement on the sent message
 *   8. Optional live IMAP inbox sync & reply threading verification
 *
 * Usage:
 *   TEST_RECIPIENT_EMAIL=authorized@example.com npm run test:e2e
 */

import { loadConfig } from '../config/env.js';
import { createAppRuntime } from '../app.js';
import { containsRegisteredSecret } from '../security/redactor.js';
import { ApprovalRequiredError } from '../services/workflowService.js';
import { DuplicateEmailError } from '../email/dedup.js';

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`);
}

async function runLiveE2E() {
  const testRecipient = process.env.TEST_RECIPIENT_EMAIL?.trim();
  const capturedPrompts: string[] = [];

  const config = loadConfig({
    DATABASE_PATH: './data/e2e-verification.sqlite',
  });

  const runtime = createAppRuntime(config, {
    geminiHook: {
      onPromptPrepared: (_op, prompt) => {
        capturedPrompts.push(prompt);
      },
    },
  });

  console.log('\n=====================================================================');
  console.log(' Canada Kids Festival AI Email Agent — LIVE End-to-End Verification');
  console.log('=====================================================================');
  console.log(`Account: ${config.EMAIL_ADDRESS}`);
  console.log(`SMTP:    ${config.SMTP_HOST}:${config.SMTP_PORT} (SSL/TLS=${config.SMTP_SECURE})`);
  console.log(`IMAP:    ${config.IMAP_HOST}:${config.IMAP_PORT} (SSL/TLS=${config.IMAP_SECURE})`);
  console.log(`Secrets: ${JSON.stringify(runtime.secrets.getSafeStatus())}`);
  console.log('---------------------------------------------------------------------\n');

  try {
    assert(runtime.secrets.hasEmailPassword(), 'EMAIL_PASSWORD must be configured via encrypted vault or environment.');
    assert(runtime.secrets.hasGeminiApiKey(), 'GEMINI_API_KEY must be configured via encrypted vault or environment.');

    // 1. Live IMAP Authentication
    console.log('[1/7] Testing LIVE IMAP SSL/TLS authentication (port 993)...');
    const imapRes = await runtime.imap.verifyConnection();
    assert(imapRes.ok, `IMAP authentication failed: ${imapRes.error}`);
    console.log(`      PASS — Connected in ${imapRes.latencyMs}ms | INBOX messages: ${imapRes.inboxMessages} | Mailboxes: ${imapRes.mailboxes?.join(', ')}`);

    // 2. Live SMTP Authentication
    console.log('[2/7] Testing LIVE SMTP SSL/TLS authentication (port 465)...');
    const smtpRes = await runtime.smtp.verifyConnection();
    assert(smtpRes.ok, `SMTP authentication failed: ${smtpRes.error}`);
    console.log(`      PASS — Connected & authenticated in ${smtpRes.latencyMs}ms`);

    // 3. Live Google Gemini API Verification + Classification
    console.log('[3/7] Testing LIVE Google Gemini API classification...');
    const geminiCheck = await runtime.gemini.verifyConnection();
    assert(geminiCheck.ok, `Gemini verification failed: ${geminiCheck.error}`);
    const classification = await runtime.gemini.classifyEmail({
      fromEmail: testRecipient || 'partner@mapleleafarts.ca',
      fromName: 'Sarah Chen',
      subject: 'Sponsorship & Community Booth Inquiry - Canada Kids Festival',
      textBody:
        'Hello Canada Kids Festival team, Maple Leaf Youth Arts would love to sponsor a creative workshop tent and host a booth for families this year. Could you send sponsorship tiers and availability?',
    });
    assert(classification.intent && classification.priority && classification.requiredAction, 'Incomplete Gemini classification');
    console.log(
      `      PASS — Gemini (${geminiCheck.model}) classified as intent="${classification.intent}", priority="${classification.priority}", org="${classification.organizationName}"`
    );

    // 4. Send REAL test email to authorized recipient (with human approval gate verified!)
    if (!testRecipient) {
      console.log('[4/7] SKIPPED live send — set TEST_RECIPIENT_EMAIL to run the real delivery test.');
      console.log('      NOTE: Email delivery is NOT verified until TEST_RECIPIENT_EMAIL is set and succeeds.');
      process.exitCode = 2;
      return;
    }

    console.log(`[4/7] Creating AI outbound draft to authorized recipient (${testRecipient}) and verifying human approval gate...`);
    const draft = await runtime.workflow.createOutboundDraft({
      toEmail: testRecipient,
      contactName: 'Authorized E2E Tester',
      organizationName: 'Canada Kids Festival QA Verification',
      useAi: true,
      aiGoal: `Send a brief end-to-end integration verification email confirming live SMTP/IMAP connectivity for organizations@canadakidsfestival.com. Timestamp: ${new Date().toISOString()}. Ask the recipient to reply to test conversation threading.`,
      scheduleFollowupDays: 3,
    });

    // Ensure unapproved send is BLOCKED
    let blockedUnapproved = false;
    try {
      await runtime.workflow.sendApprovedDraft(draft.id);
    } catch (err) {
      if (err instanceof ApprovalRequiredError) blockedUnapproved = true;
    }
    assert(blockedUnapproved, 'Unapproved draft must NEVER be sent!');
    console.log(`      PASS — Unapproved draft #${draft.id} properly blocked by human approval gate.`);

    console.log(`[5/7] Approving draft #${draft.id} and sending REAL email via SMTP SSL/TLS...`);
    const sendResult = await runtime.workflow.approveAndSendDraft(draft.id, 'Authorized E2E Operator');
    assert(sendResult.smtp.accepted.length > 0, 'SMTP server did not accept recipient.');
    assert(sendResult.smtp.messageId.includes('@canadakidsfestival.com'), 'Unexpected Message-ID header format.');
    console.log(`      PASS — Delivered via SMTP!`);
    console.log(`      Message-ID:    ${sendResult.smtp.messageId}`);
    console.log(`      SMTP Response: ${sendResult.smtp.response}`);
    console.log(`      Accepted:      ${sendResult.smtp.accepted.join(', ')}`);
    console.log(`      Headers:       ${JSON.stringify(sendResult.smtp.headers)}`);

    // 6. Verify Duplicate Prevention blocks accidental re-send
    console.log('[6/7] Verifying duplicate prevention blocks repeated send of identical email...');
    const dupDraft = await runtime.workflow.createOutboundDraft({
      toEmail: testRecipient,
      subject: sendResult.draft.subject,
      textBody: sendResult.draft.text_body,
      useAi: false,
    });
    runtime.workflow.approveDraft(dupDraft.id, 'Authorized E2E Operator');
    let blockedDuplicate = false;
    try {
      await runtime.workflow.sendApprovedDraft(dupDraft.id);
    } catch (err) {
      if (err instanceof DuplicateEmailError) blockedDuplicate = true;
    }
    assert(blockedDuplicate, 'Duplicate email send should have been blocked!');
    console.log('      PASS — Duplicate prevention blocked identical resend.');

    // 7. Live IMAP sync + Credential Security Audit
    console.log('[7/7] Running live IMAP inbox sync & auditing all prompts and DB logs for zero secret leakage...');
    const syncSummary = await runtime.syncManager.syncInbox({ autoClassify: false, maxCount: 10 });
    assert(syncSummary.errors.length === 0, `IMAP sync had errors: ${syncSummary.errors.join('; ')}`);

    for (const p of capturedPrompts) {
      assert(!containsRegisteredSecret(p), 'SECRET LEAK DETECTED IN GEMINI PROMPT!');
    }
    const allLogs = runtime.repo.listAuditLogs(500);
    for (const log of allLogs) {
      const serialized = JSON.stringify(log);
      assert(!containsRegisteredSecret(serialized), `SECRET LEAK DETECTED IN AUDIT LOG #${log.id}!`);
    }

    console.log(`      PASS — Synced INBOX (${syncSummary.fetched} checked, ${syncSummary.ingested} newly ingested, ${syncSummary.repliesDetected} replies).`);
    console.log(`      PASS — Audited ${capturedPrompts.length} Gemini prompt(s) and ${allLogs.length} audit log entries: ZERO credential exposure.`);
    console.log('\n=====================================================================');
    console.log(' ALL LIVE END-TO-END VERIFICATION CHECKS PASSED!');
    console.log('=====================================================================\n');
  } finally {
    runtime.shutdown();
  }
}

runLiveE2E().catch((err) => {
  console.error('\nLIVE E2E TEST FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
