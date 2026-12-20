import { loadConfig } from './config/env.js';
import { createAppRuntime } from './app.js';

const config = loadConfig();
const runtime = createAppRuntime(config);

const server = runtime.app.listen(config.PORT, config.HOST, () => {
  runtime.logger.log({
    category: 'system',
    action: 'server_start',
    status: 'info',
    message: `Canada Kids Festival AI Email Agent listening on http://${config.HOST}:${config.PORT} (account: ${config.EMAIL_ADDRESS})`,
    details: {
      secrets: runtime.secrets.getSafeStatus(),
      smtp: `${config.SMTP_HOST}:${config.SMTP_PORT} (SSL=${config.SMTP_SECURE})`,
      imap: `${config.IMAP_HOST}:${config.IMAP_PORT} (SSL=${config.IMAP_SECURE})`,
    },
  });

  if (runtime.secrets.hasEmailPassword()) {
    runtime.syncManager.startPolling();
    if (config.AUTO_SYNC_ON_START) {
      void runtime.syncManager.syncInbox({
        autoClassify: runtime.secrets.hasGeminiApiKey(),
        autoDraftReplies: false,
      });
    }
  } else {
    runtime.logger.log({
      category: 'security',
      action: 'missing_credentials',
      status: 'warning',
      message:
        'EMAIL_PASSWORD is not configured yet. Run `npm run secrets:setup` to encrypt and store credentials.',
    });
  }

  if (runtime.secrets.hasGeminiApiKey()) {
    runtime.followupScheduler.start();
  }
});

function handleShutdown(signal: string): void {
  runtime.logger.log({
    category: 'system',
    action: 'server_shutdown',
    status: 'info',
    message: `Received ${signal}; shutting down cleanly`,
  });
  server.close(() => {
    runtime.shutdown();
    process.exit(0);
  });
}

process.on('SIGINT', () => handleShutdown('SIGINT'));
process.on('SIGTERM', () => handleShutdown('SIGTERM'));
