import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { loadConfig } from '../server/config/env.js';
import { writeEncryptedVault, readEncryptedVault } from '../server/config/secrets.js';
import { createAppRuntime } from '../server/app.js';
import {
  clearRegisteredSecretsForTest,
  containsRegisteredSecret,
  redactString,
  redactUnknown,
  registerSecret,
} from '../server/security/redactor.js';
import { ApprovalRequiredError } from '../server/services/workflowService.js';
import { DuplicateEmailError } from '../server/email/dedup.js';
import { buildReplyHeaders, normalizeSubject } from '../server/email/threading.js';
import { SmtpAuthError } from '../server/email/smtpService.js';
import { startMockImapServer, startMockSmtpServer } from './harness.js';

const TEST_EMAIL = 'organizations@canadakidsfestival.com';
const TEST_PASS = 'SuperSecret_cPanel_Pass_9942!';
const TEST_GEMINI_KEY = 'AIzaSyFakeTestKeyForSecurityAudit1234567890';
const TEST_MASTER_KEY = 'MasterVaultKey_AtLeast32Chars_9876543210';

test('1. Encrypted secrets vault encrypts with AES-256-GCM and rejects wrong master keys', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckf-vault-'));
  const vaultPath = path.join(tmpDir, 'secrets.enc.json');

  writeEncryptedVault(
    vaultPath,
    { EMAIL_PASSWORD: TEST_PASS, GEMINI_API_KEY: TEST_GEMINI_KEY },
    TEST_MASTER_KEY
  );

  // Raw file on disk MUST NOT contain plaintext secrets
  const rawDisk = fs.readFileSync(vaultPath, 'utf8');
  assert.ok(!rawDisk.includes(TEST_PASS), 'Plaintext email password leaked to disk vault');
  assert.ok(!rawDisk.includes(TEST_GEMINI_KEY), 'Plaintext Gemini API key leaked to disk vault');

  // Correct key decrypts accurately
  const decrypted = readEncryptedVault(vaultPath, TEST_MASTER_KEY);
  assert.equal(decrypted.EMAIL_PASSWORD, TEST_PASS);
  assert.equal(decrypted.GEMINI_API_KEY, TEST_GEMINI_KEY);

  // Wrong key throws authentication tag failure
  assert.throws(() => readEncryptedVault(vaultPath, 'WrongMasterKey_1234567890123456'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('2. Credential security: zero exposure in Gemini prompts, logs, errors, and HTTP API responses', async () => {
  clearRegisteredSecretsForTest();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ckf-sec-'));
  const vaultPath = path.join(tmpDir, 'secrets.enc.json');
  writeEncryptedVault(
    vaultPath,
    { EMAIL_PASSWORD: TEST_PASS, GEMINI_API_KEY: TEST_GEMINI_KEY },
    TEST_MASTER_KEY
  );

  process.env.VAULT_MASTER_KEY = TEST_MASTER_KEY;
  delete process.env.EMAIL_PASSWORD;
  delete process.env.GEMINI_API_KEY;

  const config = loadConfig({
    DATABASE_PATH: ':memory:',
    SECRETS_VAULT_PATH: vaultPath,
    NODE_ENV: 'test',
  });
  const runtime = createAppRuntime(config, { silentConsole: true });

  try {
    // Secrets loaded from encrypted vault
    assert.equal(runtime.secrets.getSafeStatus().source, 'encrypted_vault');

    // Prompt sanitization strips accidental secrets & Base64 encoded secrets
    const b64Pass = Buffer.from(TEST_PASS, 'utf8').toString('base64');
    const dangerousPrompt = `User wrote password=${TEST_PASS}, key=${TEST_GEMINI_KEY}, b64=${b64Pass}`;
    const safePrompt = runtime.gemini.prepareSafePrompt('audit_test', dangerousPrompt);
    assert.equal(containsRegisteredSecret(safePrompt), false);
    assert.ok(!safePrompt.includes(TEST_PASS));
    assert.ok(!safePrompt.includes(TEST_GEMINI_KEY));
    assert.ok(!safePrompt.includes(b64Pass));

    // Logger redacts secrets before persisting to SQLite audit_logs
    runtime.logger.log({
      category: 'security',
      action: 'redaction_check',
      status: 'warning',
      message: `Simulated error leaking ${TEST_PASS} and ${TEST_GEMINI_KEY}`,
      details: {
        password: TEST_PASS,
        nested: { apiKey: TEST_GEMINI_KEY, raw: `Bearer ${TEST_GEMINI_KEY}` },
      },
    });
    const logs = runtime.repo.listAuditLogs(10);
    const serializedLogs = JSON.stringify(logs);
    assert.equal(containsRegisteredSecret(serializedLogs), false);
    assert.ok(!serializedLogs.includes(TEST_PASS));
    assert.ok(!serializedLogs.includes(TEST_GEMINI_KEY));

    // HTTP /api/health and /api/logs never expose secrets
    const server = http.createServer(runtime.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const healthText = await (await fetch(`http://127.0.0.1:${port}/api/health`)).text();
      assert.ok(!healthText.includes(TEST_PASS));
      assert.ok(!healthText.includes(TEST_GEMINI_KEY));
      assert.ok(!healthText.includes(TEST_MASTER_KEY));
      const logsText = await (await fetch(`http://127.0.0.1:${port}/api/logs`)).text();
      assert.ok(!logsText.includes(TEST_PASS));
      assert.ok(!logsText.includes(TEST_GEMINI_KEY));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Object redactor sanity check
    registerSecret('extra_secret_xyz');
    const redactedObj = redactUnknown({ authorization: 'Bearer abc1234567890', note: 'extra_secret_xyz' }) as Record<
      string,
      string
    >;
    assert.equal(redactedObj.authorization, '[REDACTED]');
    assert.equal(redactedObj.note, '[REDACTED_SECRET]');
    assert.equal(redactString('api_key=AIzaSy123456789012345678901234567890').includes('AIzaSy'), false);
  } finally {
    runtime.shutdown();
    delete process.env.VAULT_MASTER_KEY;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. Human approval gate, SMTP send + headers, duplicate prevention, reply detection & threading, follow-up auto-cancel', async () => {
  const smtpServer = await startMockSmtpServer(TEST_EMAIL, TEST_PASS);
  process.env.EMAIL_PASSWORD = TEST_PASS;
  process.env.GEMINI_API_KEY = TEST_GEMINI_KEY;

  const config = loadConfig({
    DATABASE_PATH: ':memory:',
    SECRETS_VAULT_PATH: path.join(os.tmpdir(), 'ckf-test-no-vault-3.enc.json'),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: smtpServer.port,
    SMTP_SECURE: false,
    MAX_SMTP_RETRIES: 3,
    DEDUP_WINDOW_HOURS: 24,
    NODE_ENV: 'test',
  });

  const runtime = createAppRuntime(config, {
    silentConsole: true,
    smtpOptions: { retryBaseDelayMs: 25, tlsRejectUnauthorized: false },
  });

  try {
    // 3a. Verify SMTP authentication succeeds
    const authCheck = await runtime.smtp.verifyConnection();
    assert.equal(authCheck.ok, true);

    // 3b. Create outbound draft -> must default to pending_approval
    const draft = await runtime.workflow.createOutboundDraft({
      toEmail: 'director@mapleleafarts.ca',
      contactName: 'Sarah Chen',
      organizationName: 'Maple Leaf Youth Arts',
      subject: 'Canada Kids Festival 2026 Partnership Invitation',
      textBody: 'Hello Sarah,\n\nWe would love to invite Maple Leaf Youth Arts to partner with Canada Kids Festival!',
      useAi: false,
      scheduleFollowupDays: 5,
    });
    assert.equal(draft.approval_status, 'pending_approval');

    // 3c. Human approval gate MUST block sending unapproved draft
    await assert.rejects(
      () => runtime.workflow.sendApprovedDraft(draft.id, { appendToSent: false }),
      ApprovalRequiredError
    );
    assert.equal(smtpServer.messages.length, 0);

    // 3d. Approve and send -> delivers via SMTP with RFC 5322 headers and schedules follow-up
    const sendResult = await runtime.workflow.approveAndSendDraft(draft.id, 'Festival Coordinator', {
      appendToSent: false,
    });
    assert.equal(smtpServer.messages.length, 1);
    assert.equal(sendResult.draft.approval_status, 'sent');
    assert.ok(sendResult.smtp.messageId.endsWith('@canadakidsfestival.com>'));
    assert.ok(smtpServer.messages[0].rawData.includes(`Message-ID: ${sendResult.smtp.messageId}`));
    assert.ok(!smtpServer.messages[0].rawData.includes('X-Mailer:'), 'No automated X-Mailer header should be added');

    // Follow-up was automatically scheduled
    const scheduledFollowUps = runtime.repo.listFollowUps('scheduled');
    assert.equal(scheduledFollowUps.length, 1);
    assert.equal(scheduledFollowUps[0].thread_id, sendResult.message.thread_id);

    // 3e. Duplicate prevention: second identical draft to same recipient is BLOCKED
    const dupDraft = await runtime.workflow.createOutboundDraft({
      toEmail: 'DIRECTOR@mapleleafarts.ca',
      subject: 'Re: Canada Kids Festival 2026 Partnership Invitation',
      textBody: 'Hello Sarah, We would love to invite Maple Leaf Youth Arts to partner with Canada Kids Festival!',
      useAi: false,
    });
    runtime.workflow.approveDraft(dupDraft.id, 'Festival Coordinator');
    await assert.rejects(
      () => runtime.workflow.sendApprovedDraft(dupDraft.id, { appendToSent: false }),
      DuplicateEmailError
    );
    assert.equal(smtpServer.messages.length, 1, 'Duplicate email must NOT be sent over SMTP');

    // 3f. Reply detection & conversation threading via In-Reply-To
    const replyIngest = await runtime.syncManager.ingestParsedEmail(
      {
        uid: 101,
        folder: 'INBOX',
        messageId: '<reply-991@mapleleafarts.ca>',
        inReplyTo: sendResult.smtp.messageId,
        references: [sendResult.smtp.messageId],
        fromEmail: 'director@mapleleafarts.ca',
        fromName: 'Sarah Chen',
        toEmails: [TEST_EMAIL],
        ccEmails: [],
        subject: 'Re: Canada Kids Festival 2026 Partnership Invitation',
        textBody: 'Thank you! We are very interested in hosting an arts workshop booth.',
        htmlBody: '',
        headers: { 'in-reply-to': sendResult.smtp.messageId },
        dateIso: new Date().toISOString(),
        isRead: false,
      },
      { autoClassify: false }
    );

    assert.equal(replyIngest.duplicate, false);
    assert.equal(replyIngest.isReply, true);
    assert.equal(replyIngest.thread?.id, sendResult.message.thread_id);
    assert.equal(replyIngest.thread?.status, 'replied');
    assert.equal(replyIngest.thread?.message_count, 2);

    // Original outbound follow-up was auto-cancelled upon receiving the reply,
    // and a new 14-day unanswered-reply reminder was scheduled automatically
    const originalFuAfterReply = runtime.repo.getFollowUpById(scheduledFollowUps[0].id);
    assert.equal(originalFuAfterReply?.status, 'cancelled');
    const new14dReminders = runtime.repo
      .listFollowUps('scheduled')
      .filter((f) => f.thread_id === sendResult.message.thread_id && f.reason.includes('14-Day'));
    assert.equal(new14dReminders.length, 1);

    // Inbound IMAP deduplication prevents re-ingesting same Message-ID or UID
    const dupIngest = await runtime.syncManager.ingestParsedEmail(
      {
        uid: 101,
        folder: 'INBOX',
        messageId: '<reply-991@mapleleafarts.ca>',
        inReplyTo: sendResult.smtp.messageId,
        references: [sendResult.smtp.messageId],
        fromEmail: 'director@mapleleafarts.ca',
        fromName: 'Sarah Chen',
        toEmails: [TEST_EMAIL],
        ccEmails: [],
        subject: 'Re: Canada Kids Festival 2026 Partnership Invitation',
        textBody: 'Thank you! We are very interested in hosting an arts workshop booth.',
        htmlBody: '',
        headers: {},
        dateIso: new Date().toISOString(),
        isRead: false,
      },
      { autoClassify: false }
    );
    assert.equal(dupIngest.duplicate, true);

    // Verify outbound reply headers chain properly
    const nextHeaders = buildReplyHeaders(runtime.repo, sendResult.message.thread_id);
    assert.equal(nextHeaders.inReplyTo, '<reply-991@mapleleafarts.ca>');
    assert.ok(nextHeaders.references?.includes(sendResult.smtp.messageId.toLowerCase()));
    assert.ok(nextHeaders.references?.includes('<reply-991@mapleleafarts.ca>'));
    assert.equal(normalizeSubject('Re: Fwd: Re[2]: Partnership Inquiry  '), 'partnership inquiry');
  } finally {
    runtime.shutdown();
    await smtpServer.close();
  }
});

test('4. SMTP & IMAP error handling, auth failures, transient retries, and automatic reconnection', async () => {
  const smtpServer = await startMockSmtpServer(TEST_EMAIL, TEST_PASS);
  const imapServer = await startMockImapServer(TEST_EMAIL, TEST_PASS);
  process.env.EMAIL_PASSWORD = TEST_PASS;
  process.env.GEMINI_API_KEY = TEST_GEMINI_KEY;

  const config = loadConfig({
    DATABASE_PATH: ':memory:',
    SECRETS_VAULT_PATH: path.join(os.tmpdir(), 'ckf-test-no-vault-4.enc.json'),
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: smtpServer.port,
    SMTP_SECURE: false,
    IMAP_HOST: '127.0.0.1',
    IMAP_PORT: imapServer.port,
    IMAP_SECURE: false,
    MAX_SMTP_RETRIES: 3,
    MAX_IMAP_RETRIES: 3,
    NODE_ENV: 'test',
  });

  const runtime = createAppRuntime(config, {
    silentConsole: true,
    smtpOptions: { retryBaseDelayMs: 20, tlsRejectUnauthorized: false },
    imapOptions: { retryBaseDelayMs: 20, tlsRejectUnauthorized: false },
  });

  try {
    // 4a. SMTP transient 451 failure -> retries and succeeds on attempt 3
    smtpServer.setBehavior({ tempFailDataCount: 2, rejectAuth: false });
    const res = await runtime.smtp.sendMailWithRetry({
      to: 'partner@example.ca',
      subject: 'Retry Resilience Test',
      text: 'Verifying transient SMTP retry recovery.',
    });
    assert.equal(res.attempts, 3);
    assert.equal(smtpServer.messages.length, 1);

    // 4b. SMTP authentication failure (535) -> fails fast without retrying
    const attemptsBeforeAuthFail = smtpServer.attempts;
    smtpServer.setBehavior({ rejectAuth: true, tempFailDataCount: 0 });
    await assert.rejects(
      () =>
        runtime.smtp.sendMailWithRetry({
          to: 'partner@example.ca',
          subject: 'Auth Fail Test',
          text: 'Should fail fast on 535.',
        }),
      SmtpAuthError
    );
    assert.equal(smtpServer.attempts, attemptsBeforeAuthFail + 1, 'Auth failures must not retry');

    // 4c. IMAP dropped connections -> reconnects automatically and verifies on 3rd attempt
    imapServer.setBehavior({ failFirstNConnections: 2, rejectAuth: false });
    const imapCheck = await runtime.imap.verifyConnection();
    assert.equal(imapCheck.ok, true);
    assert.equal(imapServer.attempts, 3);

    // 4d. IMAP authentication failure -> returns ok:false and logs IMAP_AUTH_FAILED cleanly
    const imapAttemptsBefore = imapServer.attempts;
    imapServer.setBehavior({ failFirstNConnections: 0, rejectAuth: true });
    const imapAuthFail = await runtime.imap.verifyConnection();
    assert.equal(imapAuthFail.ok, false);
    assert.equal(imapServer.attempts, imapAttemptsBefore + 1, 'IMAP auth failure must fail fast');

    // Audit log contains all retry warnings & auth failure codes with zero leaked credentials
    const auditLogs = runtime.repo.listAuditLogs(50);
    assert.ok(auditLogs.some((l) => l.error_code === 'SMTP_AUTH_FAILED'));
    assert.ok(auditLogs.some((l) => l.error_code === 'IMAP_AUTH_FAILED'));
    assert.equal(containsRegisteredSecret(JSON.stringify(auditLogs)), false);
  } finally {
    runtime.shutdown();
    await smtpServer.close();
    await imapServer.close();
  }
});

test('5. Built frontend bundle contains zero secret credentials or private key references', () => {
  const distAssetsDir = path.resolve(process.cwd(), 'dist', 'client', 'assets');
  if (!fs.existsSync(distAssetsDir)) {
    return;
  }
  const files = fs.readdirSync(distAssetsDir);
  assert.ok(files.length > 0, 'Expected built frontend assets in dist/client/assets');
  for (const file of files) {
    const content = fs.readFileSync(path.join(distAssetsDir, file), 'utf8');
    assert.ok(!content.includes('AIzaSy'), `Found Google API key pattern in ${file}`);
    assert.ok(!content.includes('VAULT_MASTER_KEY'), `Found VAULT_MASTER_KEY in ${file}`);
    assert.ok(!content.includes('SuperSecret_cPanel_Pass'), `Found test password in ${file}`);
  }
});

test('6. 14-day (two-week) follow-up alert triggers for received emails unanswered >= 14 days and resolves on reply', async () => {
  const config = loadConfig({
    DATABASE_PATH: ':memory:',
    SECRETS_VAULT_PATH: path.join(os.tmpdir(), 'ckf-test-no-vault-6.enc.json'),
    NODE_ENV: 'test',
  });
  const runtime = createAppRuntime(config, { silentConsole: true });
  try {
    const sixteenDaysAgo = new Date(Date.now() - 16 * 86400 * 1000).toISOString();
    const ingest = await runtime.syncManager.ingestParsedEmail(
      {
        uid: 501,
        folder: 'INBOX',
        messageId: '<old-inquiry-16d@partner.ca>',
        inReplyTo: null,
        references: [],
        fromEmail: 'events@youthcenter.ca',
        fromName: 'Alex Rivera',
        toEmails: [TEST_EMAIL],
        ccEmails: [],
        subject: 'Booth Inquiry 2027',
        textBody: 'Hi team, we would love to join the festival.',
        htmlBody: '',
        headers: {},
        dateIso: sixteenDaysAgo,
        isRead: false,
      },
      { autoClassify: false }
    );

    assert.ok(ingest.thread);
    const scan = runtime.followupScheduler.scanUnansweredTwoWeekEmails();
    assert.equal(scan.overdueCount, 1);

    const unanswered = runtime.repo.findUnansweredReceivedThreads();
    assert.equal(unanswered.length, 1);
    assert.ok(unanswered[0].days_unanswered >= 15);

    const dueFollowups = runtime.repo.listFollowUps('due');
    assert.equal(dueFollowups.length, 1);
    assert.equal(dueFollowups[0].thread_id, ingest.thread.id);
  } finally {
    runtime.shutdown();
  }
});
