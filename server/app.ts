import fs from 'node:fs';
import path from 'node:path';
import express, { Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { AppConfig } from './config/env.js';
import { SecretsManager } from './config/secrets.js';
import { AppDatabase } from './db/database.js';
import { CrmRepository } from './db/repository.js';
import { AuditLogger } from './security/logger.js';
import { ImapService, ImapServiceOptions } from './email/imapService.js';
import { SmtpService, SmtpServiceOptions } from './email/smtpService.js';
import { DuplicateGuard } from './email/dedup.js';
import { GeminiService, PromptInspectionHook } from './ai/geminiService.js';
import { WorkflowService } from './services/workflowService.js';
import { EmailSyncManager } from './email/syncManager.js';
import { FollowUpScheduler } from './services/followupScheduler.js';
import { SheetCampaignService } from './services/sheetCampaignService.js';
import { GeminiChatService } from './ai/geminiChatService.js';
import { createApiRouter } from './routes/api.js';

export interface AppRuntime {
  app: Express;
  config: AppConfig;
  secrets: SecretsManager;
  database: AppDatabase;
  repo: CrmRepository;
  logger: AuditLogger;
  imap: ImapService;
  smtp: SmtpService;
  gemini: GeminiService;
  dedup: DuplicateGuard;
  workflow: WorkflowService;
  syncManager: EmailSyncManager;
  followupScheduler: FollowUpScheduler;
  sheetCampaign: SheetCampaignService;
  geminiChat: GeminiChatService;
  shutdown: () => void;
}

export interface CreateAppOptions {
  silentConsole?: boolean;
  smtpOptions?: SmtpServiceOptions;
  imapOptions?: ImapServiceOptions;
  geminiHook?: PromptInspectionHook;
}

export function createAppRuntime(config: AppConfig, options: CreateAppOptions = {}): AppRuntime {
  const secrets = new SecretsManager(config.SECRETS_VAULT_PATH);
  secrets.load();

  const database = new AppDatabase(config.DATABASE_PATH);
  const repo = new CrmRepository(database);
  const logger = new AuditLogger(database.db, options.silentConsole ?? false);

  const imap = new ImapService(config, secrets, logger, options.imapOptions);
  const smtp = new SmtpService(config, secrets, logger, options.smtpOptions);
  const gemini = new GeminiService(config, secrets, logger, options.geminiHook);
  const dedup = new DuplicateGuard(repo, config.DEDUP_WINDOW_HOURS);
  const workflow = new WorkflowService(config, repo, smtp, imap, gemini, dedup, logger);
  const syncManager = new EmailSyncManager(config, repo, imap, gemini, workflow, logger);
  const followupScheduler = new FollowUpScheduler(config, repo, gemini, logger);
  const sheetCampaign = new SheetCampaignService(repo, imap, smtp, workflow, logger);
  const geminiChat = new GeminiChatService(config, secrets, repo, workflow, sheetCampaign, logger);

  const app = express();
  app.use(
    helmet({
      contentSecurityPolicy: false,
    })
  );
  app.use(cors());
  app.use(express.json({ limit: '2mb' }));

  app.use(
    '/api',
    createApiRouter({
      config,
      secrets,
      repo,
      imap,
      smtp,
      gemini,
      syncManager,
      workflow,
      followupScheduler,
      sheetCampaign,
      geminiChat,
    })
  );

  // Serve built React dashboard when running standalone (on Vercel, static assets are served by Vercel CDN)
  const clientDistDir = path.resolve(process.cwd(), 'dist', 'client');
  if (process.env.VERCEL !== '1' && fs.existsSync(clientDistDir)) {
    app.use(express.static(clientDistDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(clientDistDir, 'index.html'));
    });
  }

  return {
    app,
    config,
    secrets,
    database,
    repo,
    logger,
    imap,
    smtp,
    gemini,
    dedup,
    workflow,
    syncManager,
    followupScheduler,
    sheetCampaign,
    geminiChat,
    shutdown: () => {
      syncManager.stopPolling();
      followupScheduler.stop();
      database.close();
    },
  };
}
