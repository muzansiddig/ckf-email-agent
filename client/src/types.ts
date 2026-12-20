export interface HealthResponse {
  status: string;
  account: {
    email: string;
    displayName: string;
    smtpHost: string;
    smtpPort: number;
    smtpSecure: boolean;
    imapHost: string;
    imapPort: number;
    imapSecure: boolean;
    geminiModel: string;
  };
  secrets: {
    source: string;
    hasEmailPassword: boolean;
    hasGeminiApiKey: boolean;
    vaultExists: boolean;
  };
  sync: {
    mailbox: string;
    last_uid: number;
    last_sync_at: string | null;
    last_error: string | null;
    consecutive_failures: number;
    syncInProgress: boolean;
  };
  metrics: {
    inboxCount: number;
    unreadCount: number;
    pendingApprovalCount: number;
    draftCount: number;
    sentCount: number;
    replyThreadsCount: number;
    dueFollowupsCount: number;
    scheduledFollowupsCount: number;
    organizationsCount: number;
    contactsCount: number;
    urgentThreadsCount: number;
    sheetTotalCount?: number;
    sheetEligibleCount?: number;
  };
  twoWeekAlerts?: Array<{
    thread_id: number;
    subject: string;
    organization_name: string | null;
    contact_name: string | null;
    contact_email: string | null;
    last_inbound_at: string;
    days_unanswered: number;
  }>;
  upcomingTwoWeekReminders?: Array<{
    thread_id: number;
    subject: string;
    organization_name: string | null;
    contact_name: string | null;
    contact_email: string | null;
    last_inbound_at: string;
    days_unanswered: number;
  }>;
  adminName: string;
}

export interface ConnectionDiagnostics {
  imap: { ok: boolean; latencyMs: number; inboxMessages?: number; mailboxes?: string[]; error?: string };
  smtp: { ok: boolean; latencyMs: number; error?: string };
  gemini: { ok: boolean; model: string; latencyMs: number; error?: string };
}

export interface InboxMessage {
  id: number;
  thread_id: number;
  message_id_header: string | null;
  in_reply_to: string | null;
  references_header: string | null;
  direction: 'inbound' | 'outbound';
  from_email: string;
  from_name: string;
  to_emails: string;
  cc_emails: string;
  subject: string;
  text_body: string;
  html_body: string;
  headers_json: string;
  ai_classification_json: string | null;
  delivery_status: string;
  is_read: number;
  received_at: string | null;
  sent_at: string | null;
  created_at: string;
  thread_status?: string;
  thread_priority?: string;
  thread_intent?: string;
  thread_required_action?: string;
  organization_name?: string | null;
  contact_name?: string | null;
}

export interface ThreadSummary {
  id: number;
  thread_key: string;
  subject: string;
  status: string;
  priority: string;
  intent: string;
  required_action: string;
  summary: string;
  sentiment: string;
  last_message_at: string;
  message_count: number;
  unread_count: number;
  organization_id: number | null;
  contact_id: number | null;
  organization_name: string | null;
  contact_name: string | null;
  contact_email: string | null;
}

export interface DraftItem {
  id: number;
  thread_id: number | null;
  contact_id: number | null;
  organization_id: number | null;
  draft_type: 'reply' | 'outbound' | 'followup';
  to_email: string;
  cc_emails: string;
  subject: string;
  text_body: string;
  html_body: string;
  in_reply_to: string | null;
  references_header: string | null;
  ai_reasoning: string;
  approval_status: 'draft' | 'pending_approval' | 'approved' | 'rejected' | 'sending' | 'sent' | 'failed';
  idempotency_key: string;
  approved_by: string | null;
  approved_at: string | null;
  rejection_reason: string | null;
  sent_message_id: string | null;
  smtp_response: string | null;
  error_message: string | null;
  retry_count: number;
  schedule_followup_days: number | null;
  created_at: string;
  updated_at: string;
  organization_name?: string | null;
  contact_name?: string | null;
}

export interface FollowUpItem {
  id: number;
  thread_id: number;
  contact_id: number | null;
  organization_id: number | null;
  due_at: string;
  status: 'scheduled' | 'due' | 'draft_ready' | 'completed' | 'cancelled' | 'snoozed';
  reason: string;
  ai_suggested_angle: string;
  draft_id: number | null;
  completed_at: string | null;
  thread_subject?: string;
  contact_name?: string | null;
  contact_email?: string | null;
  organization_name?: string | null;
}

export interface OrganizationItem {
  id: number;
  name: string;
  domain: string | null;
  category: string;
  website: string | null;
  communication_status: string;
  notes: string;
  contact_count: number;
  thread_count: number;
  updated_at: string;
}

export interface ContactItem {
  id: number;
  organization_id: number | null;
  organization_name: string | null;
  name: string;
  email: string;
  role: string;
  phone: string;
  communication_status: string;
  last_contacted_at: string | null;
  last_replied_at: string | null;
  notes: string;
}

export interface AuditLogItem {
  id: number;
  timestamp: string;
  category: string;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  status: 'success' | 'failure' | 'warning' | 'info';
  message: string;
  details_json: string;
  error_code: string | null;
  duration_ms: number | null;
}

export interface ThreadDetailResponse {
  thread: ThreadSummary;
  messages: InboxMessage[];
  drafts: DraftItem[];
  followUps: FollowUpItem[];
  organization: OrganizationItem | null;
  contact: ContactItem | null;
}

export interface SheetVerificationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface SheetContactItem {
  id: number;
  sheet_url: string;
  sheet_row_num: string;
  organization_name: string;
  category: string;
  contact_name: string;
  role: string;
  email: string;
  normalized_email: string;
  phone: string;
  website: string;
  contact_form_url: string;
  sheet_date_sent: string;
  sheet_status: string;
  sheet_next_followup: string;
  interest_area: string;
  notes: string;
  verification_status: 'pending' | 'eligible' | 'needs_review' | 'blocked';
  mx_valid: number | null;
  already_sent: number;
  already_sent_source: string;
  verification_issues_json: string;
  human_verified: number;
  draft_id: number | null;
  campaign_status: 'synced' | 'drafted' | 'sent' | 'skipped';
  verified_at: string | null;
}

export interface SheetSummary {
  total: number;
  eligible: number;
  needsReview: number;
  blocked: number;
  alreadySent: number;
  drafted: number;
  sent: number;
  sheetUrl: string | null;
  defaultSheetUrl: string;
}
