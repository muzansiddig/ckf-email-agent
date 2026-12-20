import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerSecret } from '../security/redactor.js';

export interface VaultSecrets {
  EMAIL_PASSWORD?: string;
  GEMINI_API_KEY?: string;
}

interface EncryptedVaultFile {
  version: 1;
  algorithm: 'aes-256-gcm';
  kdf: 'scrypt';
  salt: string;
  iv: string;
  authTag: string;
  ciphertext: string;
  updatedAt: string;
}

const KEY_LEN = 32;
const IV_LEN = 12;
const SALT_LEN = 16;

function deriveKey(masterKey: string, salt: Buffer): Buffer {
  if (!masterKey || masterKey.length < 16) {
    throw new Error('VAULT_MASTER_KEY must be at least 16 characters long.');
  }
  return crypto.scryptSync(masterKey, salt, KEY_LEN, { N: 16384, r: 8, p: 1 });
}

export function encryptSecretsPayload(secrets: VaultSecrets, masterKey: string): EncryptedVaultFile {
  const salt = crypto.randomBytes(SALT_LEN);
  const iv = crypto.randomBytes(IV_LEN);
  const key = deriveKey(masterKey, salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(secrets), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  };
}

export function decryptSecretsPayload(vault: EncryptedVaultFile, masterKey: string): VaultSecrets {
  if (vault.version !== 1 || vault.algorithm !== 'aes-256-gcm') {
    throw new Error('Unsupported encrypted vault format.');
  }
  const salt = Buffer.from(vault.salt, 'base64');
  const iv = Buffer.from(vault.iv, 'base64');
  const authTag = Buffer.from(vault.authTag, 'base64');
  const ciphertext = Buffer.from(vault.ciphertext, 'base64');
  const key = deriveKey(masterKey, salt);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(decrypted) as VaultSecrets;
}

export function writeEncryptedVault(vaultPath: string, secrets: VaultSecrets, masterKey: string): void {
  const dir = path.dirname(vaultPath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = encryptSecretsPayload(secrets, masterKey);
  fs.writeFileSync(vaultPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
}

export function readEncryptedVault(vaultPath: string, masterKey: string): VaultSecrets {
  const raw = fs.readFileSync(vaultPath, 'utf8');
  const parsed = JSON.parse(raw) as EncryptedVaultFile;
  return decryptSecretsPayload(parsed, masterKey);
}

export interface SecretStatus {
  source: 'encrypted_vault' | 'environment' | 'mixed' | 'unconfigured';
  hasEmailPassword: boolean;
  hasGeminiApiKey: boolean;
  vaultExists: boolean;
}

export class SecretsManager {
  private emailPassword: string | null = null;
  private geminiApiKey: string | null = null;
  private source: SecretStatus['source'] = 'unconfigured';
  private vaultExists = false;

  constructor(private readonly vaultPath: string) {}

  private getLocalKeyFilePath(): string {
    return path.join(path.dirname(this.vaultPath), '.vault.key');
  }

  private resolveMasterKey(): string | null {
    const envKey = process.env.VAULT_MASTER_KEY?.trim();
    if (envKey) return envKey;
    const keyFile = this.getLocalKeyFilePath();
    if (fs.existsSync(keyFile)) {
      const fileKey = fs.readFileSync(keyFile, 'utf8').trim();
      if (fileKey.length >= 16) return fileKey;
    }
    return null;
  }

  public load(): void {
    const envEmailPass = process.env.EMAIL_PASSWORD?.trim() || null;
    const envGeminiKey = process.env.GEMINI_API_KEY?.trim() || null;
    const masterKey = this.resolveMasterKey();

    if (masterKey) registerSecret(masterKey);

    let vaultSecrets: VaultSecrets = {};
    this.vaultExists = fs.existsSync(this.vaultPath);

    if (this.vaultExists && masterKey) {
      vaultSecrets = readEncryptedVault(this.vaultPath, masterKey);
    }

    // Encrypted vault takes precedence; environment variables act as fallback (e.g. cloud secrets manager injection)
    const fromVaultEmail = vaultSecrets.EMAIL_PASSWORD?.trim() || null;
    const fromVaultGemini = vaultSecrets.GEMINI_API_KEY?.trim() || null;

    this.emailPassword = fromVaultEmail ?? envEmailPass;
    this.geminiApiKey = fromVaultGemini ?? envGeminiKey;

    if (this.emailPassword) registerSecret(this.emailPassword);
    if (this.geminiApiKey) registerSecret(this.geminiApiKey);

    const usedVault = Boolean(fromVaultEmail || fromVaultGemini);
    const usedEnv = Boolean((!fromVaultEmail && envEmailPass) || (!fromVaultGemini && envGeminiKey));

    if (usedVault && usedEnv) {
      this.source = 'mixed';
    } else if (usedVault) {
      this.source = 'encrypted_vault';
    } else if (usedEnv) {
      this.source = 'environment';
    } else {
      this.source = 'unconfigured';
    }
  }

  /**
   * Encrypts and persists credentials to the AES-256-GCM vault, then reloads in-memory secrets.
   * Never returns plaintext secret values.
   */
  public saveToVault(update: { emailPassword?: string; geminiApiKey?: string; masterKey?: string }): SecretStatus {
    let masterKey = update.masterKey?.trim() || this.resolveMasterKey();
    if (!masterKey) {
      masterKey = crypto.randomBytes(32).toString('hex');
      const keyFile = this.getLocalKeyFilePath();
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      fs.writeFileSync(keyFile, masterKey, { mode: 0o600 });
    }
    registerSecret(masterKey);

    let current: VaultSecrets = {};
    if (fs.existsSync(this.vaultPath)) {
      try {
        current = readEncryptedVault(this.vaultPath, masterKey);
      } catch {
        current = {};
      }
    }

    const nextSecrets: VaultSecrets = {
      EMAIL_PASSWORD: update.emailPassword?.trim() || current.EMAIL_PASSWORD || this.emailPassword || undefined,
      GEMINI_API_KEY: update.geminiApiKey?.trim() || current.GEMINI_API_KEY || this.geminiApiKey || undefined,
    };

    writeEncryptedVault(this.vaultPath, nextSecrets, masterKey);
    this.load();
    return this.getSafeStatus();
  }

  public getEmailPassword(): string {
    if (!this.emailPassword) {
      throw new Error(
        'EMAIL_PASSWORD is not configured. Run `npm run secrets:setup` or provide encrypted vault / environment secrets.'
      );
    }
    return this.emailPassword;
  }

  public getGeminiApiKey(): string {
    if (!this.geminiApiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured. Run `npm run secrets:setup` or provide encrypted vault / environment secrets.'
      );
    }
    return this.geminiApiKey;
  }

  public hasEmailPassword(): boolean {
    return Boolean(this.emailPassword);
  }

  public hasGeminiApiKey(): boolean {
    return Boolean(this.geminiApiKey);
  }

  /** Safe status payload for health endpoints and frontend — NEVER returns secret values. */
  public getSafeStatus(): SecretStatus {
    return {
      source: this.source,
      hasEmailPassword: this.hasEmailPassword(),
      hasGeminiApiKey: this.hasGeminiApiKey(),
      vaultExists: this.vaultExists,
    };
  }
}
