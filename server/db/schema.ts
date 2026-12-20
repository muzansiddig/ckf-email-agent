export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS organizations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  domain TEXT UNIQUE,
  category TEXT NOT NULL DEFAULT 'general',
  website TEXT,
  communication_status TEXT NOT NULL DEFAULT 'new',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  communication_status TEXT NOT NULL DEFAULT 'new',
  last_contacted_at TEXT,
  last_replied_at TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_contacts_email ON contacts(email);
CREATE INDEX IF NOT EXISTS idx_contacts_org ON contacts(organization_id);

CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_key TEXT NOT NULL UNIQUE,
  subject TEXT NOT NULL,
  normalized_subject TEXT NOT NULL,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'needs_review',
  priority TEXT NOT NULL DEFAULT 'medium',
  intent TEXT NOT NULL DEFAULT 'general_inquiry',
  required_action TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  sentiment TEXT NOT NULL DEFAULT 'neutral',
  last_message_at TEXT NOT NULL DEFAULT (datetime('now')),
  message_count INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_threads_norm_subject ON threads(normalized_subject);
CREATE INDEX IF NOT EXISTS idx_threads_last_msg ON threads(last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  imap_uid INTEGER,
  imap_folder TEXT,
  message_id_header TEXT UNIQUE,
  in_reply_to TEXT,
  references_header TEXT,
  direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
  from_email TEXT NOT NULL,
  from_name TEXT NOT NULL DEFAULT '',
  to_emails TEXT NOT NULL DEFAULT '[]',
  cc_emails TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL DEFAULT '',
  html_body TEXT NOT NULL DEFAULT '',
  headers_json TEXT NOT NULL DEFAULT '{}',
  ai_classification_json TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'received',
  is_read INTEGER NOT NULL DEFAULT 0,
  received_at TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(imap_folder, imap_uid)
);

CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_msgid ON messages(message_id_header);
CREATE INDEX IF NOT EXISTS idx_messages_direction ON messages(direction);

CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  draft_type TEXT NOT NULL CHECK(draft_type IN ('reply', 'outbound', 'followup')),
  to_email TEXT NOT NULL,
  cc_emails TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  text_body TEXT NOT NULL,
  html_body TEXT NOT NULL DEFAULT '',
  in_reply_to TEXT,
  references_header TEXT,
  ai_reasoning TEXT NOT NULL DEFAULT '',
  approval_status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK(approval_status IN ('draft', 'pending_approval', 'approved', 'rejected', 'sending', 'sent', 'failed')),
  idempotency_key TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  approved_by TEXT,
  approved_at TEXT,
  rejection_reason TEXT,
  sent_message_id TEXT,
  smtp_response TEXT,
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  schedule_followup_days INTEGER,
  schedule_followup_date TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_drafts_status ON drafts(approval_status);
CREATE INDEX IF NOT EXISTS idx_drafts_thread ON drafts(thread_id);

CREATE TABLE IF NOT EXISTS follow_ups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  due_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK(status IN ('scheduled', 'due', 'draft_ready', 'completed', 'cancelled', 'snoozed')),
  reason TEXT NOT NULL DEFAULT '',
  ai_suggested_angle TEXT NOT NULL DEFAULT '',
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_followups_due ON follow_ups(status, due_at);

CREATE TABLE IF NOT EXISTS sent_dedup_registry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idempotency_key TEXT NOT NULL UNIQUE,
  recipient_normalized TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  thread_id INTEGER REFERENCES threads(id) ON DELETE SET NULL,
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
  smtp_message_id TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_dedup_recipient_hash ON sent_dedup_registry(recipient_normalized, content_hash, sent_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('success', 'failure', 'warning', 'info')),
  message TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  error_code TEXT,
  duration_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_cat ON audit_logs(category, status);

CREATE TABLE IF NOT EXISTS sync_state (
  mailbox TEXT PRIMARY KEY,
  last_uid INTEGER NOT NULL DEFAULT 0,
  uid_validity TEXT,
  last_sync_at TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sheet_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_url TEXT NOT NULL,
  sheet_row_num TEXT NOT NULL,
  organization_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  contact_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  normalized_email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  contact_form_url TEXT NOT NULL DEFAULT '',
  social_media TEXT NOT NULL DEFAULT '',
  channel_used TEXT NOT NULL DEFAULT '',
  sheet_date_sent TEXT NOT NULL DEFAULT '',
  sheet_status TEXT NOT NULL DEFAULT '',
  sheet_next_followup TEXT NOT NULL DEFAULT '',
  interest_area TEXT NOT NULL DEFAULT '',
  sent_to_admin TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'pending'
    CHECK(verification_status IN ('pending', 'eligible', 'needs_review', 'blocked')),
  mx_valid INTEGER,
  already_sent INTEGER NOT NULL DEFAULT 0,
  already_sent_source TEXT NOT NULL DEFAULT '',
  verification_issues_json TEXT NOT NULL DEFAULT '[]',
  human_verified INTEGER NOT NULL DEFAULT 0,
  organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  draft_id INTEGER REFERENCES drafts(id) ON DELETE SET NULL,
  campaign_status TEXT NOT NULL DEFAULT 'synced'
    CHECK(campaign_status IN ('synced', 'drafted', 'sent', 'skipped')),
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(sheet_url, sheet_row_num)
);

CREATE INDEX IF NOT EXISTS idx_sheet_contacts_status ON sheet_contacts(verification_status, campaign_status);
CREATE INDEX IF NOT EXISTS idx_sheet_contacts_email ON sheet_contacts(normalized_email);
`;
