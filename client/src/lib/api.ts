import {
  AuditLogItem,
  ConnectionDiagnostics,
  ContactItem,
  DraftItem,
  FollowUpItem,
  HealthResponse,
  InboxMessage,
  OrganizationItem,
  SheetContactItem,
  SheetSummary,
  ThreadDetailResponse,
  ThreadSummary,
} from '../types';

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers ?? {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  getHealth: () => request<HealthResponse>('/api/health'),
  testConnections: () =>
    request<ConnectionDiagnostics>('/api/diagnostics/test-connections', { method: 'POST' }),
  saveCredentials: (payload: { emailPassword?: string; geminiApiKey?: string }) =>
    request<{ ok: boolean; secrets: HealthResponse['secrets'] }>('/api/setup/credentials', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  runLiveE2E: (testRecipientEmail: string) =>
    request<{
      ok: boolean;
      steps: Array<{ step: string; ok: boolean; detail: string }>;
      sentHeaders?: Record<string, string>;
    }>('/api/diagnostics/run-e2e', {
      method: 'POST',
      body: JSON.stringify({ testRecipientEmail }),
    }),
  syncInbox: (autoDraftReplies = false) =>
    request<{ ok: boolean; summary: Record<string, unknown> }>('/api/sync', {
      method: 'POST',
      body: JSON.stringify({ autoDraftReplies }),
    }),

  getInbox: (params?: { priority?: string; search?: string }) => {
    const qs = new URLSearchParams();
    if (params?.priority) qs.set('priority', params.priority);
    if (params?.search) qs.set('search', params.search);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ messages: InboxMessage[] }>(`/api/inbox${suffix}`);
  },
  getSent: () => request<{ messages: InboxMessage[] }>('/api/sent'),
  getThreads: (onlyReplies = false) =>
    request<{ threads: ThreadSummary[] }>(`/api/threads${onlyReplies ? '?onlyReplies=true' : ''}`),
  getThreadDetail: (id: number) => request<ThreadDetailResponse>(`/api/threads/${id}`),
  markThreadRead: (id: number) => request<{ ok: boolean }>(`/api/threads/${id}/read`, { method: 'POST' }),
  generateAiReply: (threadId: number, instructions?: string) =>
    request<{ draft: DraftItem }>(`/api/threads/${threadId}/ai-reply`, {
      method: 'POST',
      body: JSON.stringify({ instructions }),
    }),

  getDrafts: (status?: string) =>
    request<{ drafts: DraftItem[] }>(`/api/drafts${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  createDraft: (payload: Record<string, unknown>) =>
    request<{ draft: DraftItem }>('/api/drafts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateDraft: (id: number, payload: Record<string, unknown>) =>
    request<{ draft: DraftItem }>(`/api/drafts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteDraft: (id: number) => request<{ ok: boolean }>(`/api/drafts/${id}`, { method: 'DELETE' }),
  approveDraft: (id: number, approvedBy?: string) =>
    request<{ draft: DraftItem }>(`/api/drafts/${id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ approvedBy }),
    }),
  rejectDraft: (id: number, reason: string) =>
    request<{ draft: DraftItem }>(`/api/drafts/${id}/reject`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  approveAndSendDraft: (id: number, approvedBy?: string, allowDuplicateOverride = false) =>
    request<{ ok: boolean; draft: DraftItem; delivery: { messageId: string; response: string } }>(
      `/api/drafts/${id}/approve-and-send`,
      {
        method: 'POST',
        body: JSON.stringify({ approvedBy, allowDuplicateOverride }),
      }
    ),
  sendApprovedDraft: (id: number, allowDuplicateOverride = false) =>
    request<{ ok: boolean; draft: DraftItem; delivery: { messageId: string; response: string } }>(
      `/api/drafts/${id}/send`,
      {
        method: 'POST',
        body: JSON.stringify({ allowDuplicateOverride }),
      }
    ),

  getFollowUps: () => request<{ followUps: FollowUpItem[] }>('/api/followups'),
  createFollowUp: (threadId: number, dueAt: string, reason: string) =>
    request<{ followUp: FollowUpItem }>('/api/followups', {
      method: 'POST',
      body: JSON.stringify({ threadId, dueAt, reason }),
    }),
  updateFollowUp: (id: number, payload: Record<string, unknown>) =>
    request<{ followUp: FollowUpItem }>(`/api/followups/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  generateFollowUpDraft: (id: number) =>
    request<{ draft: DraftItem }>(`/api/followups/${id}/generate-draft`, { method: 'POST' }),
  processDueFollowUps: () =>
    request<{ ok: boolean; processed: number; draftsPrepared: number }>('/api/followups/process-due', {
      method: 'POST',
    }),

  getOrganizations: (search?: string) =>
    request<{ organizations: OrganizationItem[] }>(
      `/api/organizations${search ? `?search=${encodeURIComponent(search)}` : ''}`
    ),
  createOrganization: (payload: Record<string, unknown>) =>
    request<{ organization: OrganizationItem }>('/api/organizations', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getContacts: (search?: string) =>
    request<{ contacts: ContactItem[] }>(
      `/api/contacts${search ? `?search=${encodeURIComponent(search)}` : ''}`
    ),
  createContact: (payload: Record<string, unknown>) =>
    request<{ contact: ContactItem }>('/api/contacts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getLogs: (category?: string) =>
    request<{ logs: AuditLogItem[] }>(
      `/api/logs?limit=150${category ? `&category=${encodeURIComponent(category)}` : ''}`
    ),

  getSheetSummary: () => request<SheetSummary>('/api/sheets/summary'),
  getSheetContacts: (params?: {
    verificationStatus?: string;
    campaignStatus?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.verificationStatus) qs.set('verificationStatus', params.verificationStatus);
    if (params?.campaignStatus) qs.set('campaignStatus', params.campaignStatus);
    if (params?.search) qs.set('search', params.search);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.offset) qs.set('offset', String(params.offset));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ rows: SheetContactItem[]; total: number }>(`/api/sheets/contacts${suffix}`);
  },
  syncGoogleSheet: (sheetUrl: string) =>
    request<{ ok: boolean; stats: Record<string, unknown> }>('/api/sheets/sync', {
      method: 'POST',
      body: JSON.stringify({ sheetUrl, checkImapSent: true, verifyMx: true }),
    }),
  verifySheetRow: (id: number) =>
    request<{ contact: SheetContactItem }>(`/api/sheets/contacts/${id}/verify`, { method: 'POST' }),
  generateSheetDrafts: (payload: {
    rowIds: number[];
    followupDate?: string | null;
    followupDays?: number | null;
    campaignInstructions?: string;
    saveAsDraft?: boolean;
    syncToImapDrafts?: boolean;
  }) =>
    request<{
      ok: boolean;
      created: Array<{ rowId: number; draftId: number; organization: string; email: string; subject: string }>;
      skipped: Array<{ rowId: number; organization: string; reason: string }>;
    }>('/api/sheets/generate-drafts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  chatWithGemini: (payload: {
    message: string;
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  }) =>
    request<{
      reply: string;
      actions: Array<{
        tool: string;
        ok: boolean;
        summary: string;
        draft?: DraftItem;
        delivery?: { messageId: string; response: string };
      }>;
      createdDrafts: DraftItem[];
    }>('/api/chat', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
