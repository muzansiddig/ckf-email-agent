import path from 'node:path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Load .env and .env.local (never overwriting already injected process env vars from a secrets manager)
dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '.env.local'), override: false });

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    return val.toLowerCase() === 'true' || val === '1';
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3080),
  HOST: z.string().default('127.0.0.1'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DASHBOARD_ADMIN_NAME: z.string().default('Canada Kids Festival Team'),

  DATABASE_PATH: z.string().default('./data/ckf-crm.sqlite'),
  SECRETS_VAULT_PATH: z.string().default('./data/secrets.enc.json'),

  EMAIL_ADDRESS: z.string().email().default('organizations@canadakidsfestival.com'),
  EMAIL_DISPLAY_NAME: z.string().default('Canada Kids Festival - Organizations Team'),
  SMTP_HOST: z.string().default('mail.canadakidsfestival.com'),
  SMTP_PORT: z.coerce.number().int().default(465),
  SMTP_SECURE: booleanFromEnv.default(true),
  IMAP_HOST: z.string().default('mail.canadakidsfestival.com'),
  IMAP_PORT: z.coerce.number().int().default(993),
  IMAP_SECURE: booleanFromEnv.default(true),
  IMAP_SENT_FOLDER: z.string().default('INBOX.Sent'),

  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),

  SYNC_INTERVAL_SECONDS: z.coerce.number().int().min(10).default(60),
  FOLLOWUP_CHECK_INTERVAL_SECONDS: z.coerce.number().int().min(15).default(120),
  DEDUP_WINDOW_HOURS: z.coerce.number().min(0.1).default(24),
  MAX_SMTP_RETRIES: z.coerce.number().int().min(1).max(10).default(3),
  MAX_IMAP_RETRIES: z.coerce.number().int().min(1).max(10).default(4),
  AUTO_SYNC_ON_START: booleanFromEnv.default(true),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(overrides: Partial<Record<string, string | number | boolean>> = {}): AppConfig {
  const isVercel = process.env.VERCEL === '1';
  const defaultPaths = isVercel
    ? {
        DATABASE_PATH: process.env.DATABASE_PATH || '/tmp/ckf-crm.sqlite',
        SECRETS_VAULT_PATH: process.env.SECRETS_VAULT_PATH || '/tmp/secrets.enc.json',
      }
    : {};
  const merged = { ...process.env, ...defaultPaths, ...overrides };
  const parsed = envSchema.parse(merged);
  return {
    ...parsed,
    DATABASE_PATH:
      parsed.DATABASE_PATH === ':memory:' || parsed.DATABASE_PATH.startsWith('/tmp/')
        ? parsed.DATABASE_PATH
        : path.resolve(process.cwd(), parsed.DATABASE_PATH),
    SECRETS_VAULT_PATH: parsed.SECRETS_VAULT_PATH.startsWith('/tmp/')
      ? parsed.SECRETS_VAULT_PATH
      : path.resolve(process.cwd(), parsed.SECRETS_VAULT_PATH),
  };
}
