# Canada Kids Festival — Production AI Email Management Agent

Production-ready AI Email Management Agent built for **`organizations@canadakidsfestival.com`**, integrating directly with cPanel SSL/TLS SMTP (`mail.canadakidsfestival.com:465`), cPanel SSL/TLS IMAP (`mail.canadakidsfestival.com:993`), Google Gemini API (`@google/genai`), a persistent SQLite CRM, human-in-the-loop approval gates, duplicate-send prevention, and a React management dashboard.

## Features

- **Direct cPanel SSL/TLS SMTP & IMAP**: Authenticated SSL/TLS connections with exponential-backoff retries, socket-drop reconnection, fail-fast auth error handling, and IMAP Sent-folder archiving.
- **Google Gemini Intelligence**: Structured email classification (`intent`, `priority`, `organization`, `required_action`, `sentiment`), personalized reply drafting, outbound outreach drafting, and follow-up generation.
- **Human-in-the-Loop Approval Gate**: No email is ever sent automatically. All drafts land in `Pending Approvals` and require explicit human approval before SMTP transmission.
- **Conversation Threading & Reply Detection**: Full RFC 5322 `Message-ID` / `In-Reply-To` / `References` + normalized subject threading. Incoming replies automatically update thread & CRM status and cancel open follow-ups.
- **Multi-Layer Duplicate Prevention**: Atomic DB state locks (`approved -> sending`), idempotency keys, recipient+content SHA-256 cooldown registry, and inbound IMAP `Message-ID` / UID deduplication.
- **Encrypted Credential Security**: AES-256-GCM + scrypt encrypted secrets vault (`data/secrets.enc.json`) and mandatory secret redaction across logs, error messages, API responses, and Gemini prompts.
- **Dashboard**: Overview & Live Diagnostics, **Google Sheet Campaign & Verification**, Inbox, Pending Approvals, Drafts, Sent Messages, Replies & Threads, Follow-Ups, CRM (Organizations & Contacts), and Redacted Audit Logs.
- **Google Sheets Campaign & Verification**: Direct sync from Google Sheets CSV export with automatic live DNS MX verification, in-sheet duplicate detection, CRM + cPanel `INBOX.Sent` prior-send cross-checking, personalized Gemini outreach drafts per organization, exact follow-up date scheduling, and mandatory human approval before sending.

## Quick Start

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure encrypted credentials** (stores `EMAIL_PASSWORD` and `GEMINI_API_KEY` encrypted with AES-256-GCM):
   ```bash
   npm run secrets:setup
   ```
   Set the generated `VAULT_MASTER_KEY` in your environment (or copy `.env.example` to `.env.local` for local development).

3. **Build & Run**:
   ```bash
   npm run build
   npm start
   ```
   Open `http://127.0.0.1:3080` in your browser.

4. **Run Automated Verification Tests** (vault security, redaction, approval gate, duplicate prevention, threading, SMTP/IMAP retries & error handling):
   ```bash
   npm test
   ```

5. **Run LIVE End-to-End Verification against `mail.canadakidsfestival.com` & Gemini API**:
   ```powershell
   $env:TEST_RECIPIENT_EMAIL="authorized-test@example.com"
   npm run test:e2e
   ```
