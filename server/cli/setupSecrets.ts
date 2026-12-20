import crypto from 'node:crypto';
import readline from 'node:readline';
import { loadConfig } from '../config/env.js';
import { writeEncryptedVault } from '../config/secrets.js';

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const stdin = process.stdin;
    let value = '';

    process.stdout.write(question);
    if (stdin.isTTY) {
      stdin.setRawMode(true);
      const onData = (charBuf: Buffer) => {
        const ch = charBuf.toString('utf8');
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          rl.close();
          resolve(value.trim());
        } else if (ch === '\u0003') {
          stdin.setRawMode(false);
          process.stdout.write('\nCancelled.\n');
          process.exit(1);
        } else if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          value += ch;
          process.stdout.write('*');
        }
      };
      stdin.on('data', onData);
    } else {
      rl.question('', (answer) => {
        rl.close();
        resolve(answer.trim());
      });
    }
  });
}

async function main() {
  const config = loadConfig();
  console.log('\n=== Canada Kids Festival AI Email Agent — Encrypted Secrets Vault Setup ===');
  console.log(`Account:    ${config.EMAIL_ADDRESS}`);
  console.log(`Vault File: ${config.SECRETS_VAULT_PATH}\n`);

  const emailPassword = await promptHidden('Enter cPanel email password for organizations@canadakidsfestival.com: ');
  const geminiApiKey = await promptHidden('Enter Google Gemini API Key: ');
  let masterKey = process.env.VAULT_MASTER_KEY?.trim() || '';

  if (!masterKey) {
    const customMaster = await promptHidden(
      'Enter VAULT_MASTER_KEY (min 16 chars, or press Enter to auto-generate a 256-bit key): '
    );
    masterKey = customMaster || crypto.randomBytes(32).toString('hex');
  }

  if (masterKey.length < 16) {
    console.error('Error: VAULT_MASTER_KEY must be at least 16 characters.');
    process.exit(1);
  }

  writeEncryptedVault(
    config.SECRETS_VAULT_PATH,
    {
      EMAIL_PASSWORD: emailPassword || undefined,
      GEMINI_API_KEY: geminiApiKey || undefined,
    },
    masterKey
  );

  console.log('\nEncrypted vault saved successfully with AES-256-GCM + scrypt.');
  console.log('Set VAULT_MASTER_KEY in your environment or secrets manager before starting the server.');
  if (!process.env.VAULT_MASTER_KEY) {
    console.log('\nGenerated VAULT_MASTER_KEY (save this securely — it is not stored inside the vault):');
    console.log(masterKey);
  }
}

main().catch((err) => {
  console.error('Setup failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
