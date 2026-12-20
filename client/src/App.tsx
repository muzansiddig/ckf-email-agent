import React, { useCallback, useEffect, useState } from 'react';
import {
  Inbox,
  ShieldCheck,
  FileEdit,
  Send,
  MessageSquareReply,
  Clock,
  Building2,
  Activity,
  RefreshCw,
  Plus,
  LayoutDashboard,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Lock,
  FileSpreadsheet,
} from 'lucide-react';
import { api } from './lib/api';
import {
  AuditLogItem,
  ConnectionDiagnostics,
  ContactItem,
  DraftItem,
  FollowUpItem,
  HealthResponse,
  InboxMessage,
  OrganizationItem,
  ThreadSummary,
} from './types';
import { ComposeModal } from './components/ComposeModal';
import { ThreadDrawer } from './components/ThreadDrawer';
import { ApprovalsPanel } from './components/ApprovalsPanel';
import { CrmPanel } from './components/CrmPanel';
import { SheetCampaignPanel } from './components/SheetCampaignPanel';
import { GeminiChatWidget } from './components/GeminiChatWidget';

type NavTab =
  | 'overview'
  | 'sheet'
  | 'inbox'
  | 'approvals'
  | 'drafts'
  | 'sent'
  | 'replies'
  | 'followups'
  | 'crm'
  | 'logs';

function priorityBadge(priority?: string) {
  switch (priority) {
    case 'urgent':
      return 'bg-rose-100 text-rose-800 border-rose-200';
    case 'high':
      return 'bg-amber-100 text-amber-800 border-amber-200';
    case 'low':
      return 'bg-slate-100 text-slate-600 border-slate-200';
    default:
      return 'bg-sky-100 text-sky-800 border-sky-200';
  }
}

export function App() {
  const [tab, setTab] = useState<NavTab>('overview');
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<ConnectionDiagnostics | null>(null);
  const [inbox, setInbox] = useState<InboxMessage[]>([]);
  const [sent, setSent] = useState<InboxMessage[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<DraftItem[]>([]);
  const [allDrafts, setAllDrafts] = useState<DraftItem[]>([]);
  const [replyThreads, setReplyThreads] = useState<ThreadSummary[]>([]);
  const [followUps, setFollowUps] = useState<FollowUpItem[]>([]);
  const [organizations, setOrganizations] = useState<OrganizationItem[]>([]);
  const [contacts, setContacts] = useState<ContactItem[]>([]);
  const [logs, setLogs] = useState<AuditLogItem[]>([]);

  const [syncing, setSyncing] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [vaultEmailPass, setVaultEmailPass] = useState('');
  const [vaultGeminiKey, setVaultGeminiKey] = useState('');
  const [savingVault, setSavingVault] = useState(false);
  const [e2eRecipient, setE2eRecipient] = useState('');
  const [runningE2e, setRunningE2e] = useState(false);
  const [e2eReport, setE2eReport] = useState<{
    ok: boolean;
    steps: Array<{ step: string; ok: boolean; detail: string }>;
    sentHeaders?: Record<string, string>;
  } | null>(null);
  const [inboxSearch, setInboxSearch] = useState('');
  const [logCategory, setLogCategory] = useState('');
  const [activeThreadId, setActiveThreadId] = useState<number | null>(null);
  const [composePrefill, setComposePrefill] = useState<{
    to?: string;
    name?: string;
    org?: string;
  } | null>(null);
  const [toast, setToast] = useState<{ msg: string; isError: boolean } | null>(null);

  const notify = useCallback((msg: string, isError = false) => {
    setToast({ msg, isError });
    setTimeout(() => setToast(null), 5000);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [h, inb, snt, pend, drf, rep, fu, orgs, cont, lgs] = await Promise.all([
        api.getHealth(),
        api.getInbox({ search: inboxSearch || undefined }),
        api.getSent(),
        api.getDrafts('pending_approval,approved'),
        api.getDrafts('draft,pending_approval,rejected,failed'),
        api.getThreads(true),
        api.getFollowUps(),
        api.getOrganizations(),
        api.getContacts(),
        api.getLogs(logCategory || undefined),
      ]);
      setHealth(h);
      setInbox(inb.messages);
      setSent(snt.messages);
      setPendingApprovals(pend.drafts);
      setAllDrafts(drf.drafts);
      setReplyThreads(rep.threads);
      setFollowUps(fu.followUps);
      setOrganizations(orgs.organizations);
      setContacts(cont.contacts);
      setLogs(lgs.logs);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Failed to reach backend API', true);
    }
  }, [inboxSearch, logCategory, notify]);

  useEffect(() => {
    void refreshAll();
    const id = setInterval(() => void refreshAll(), 30000);
    return () => clearInterval(id);
  }, [refreshAll]);

  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await api.syncInbox(false);
      notify(`IMAP sync complete (${JSON.stringify(res.summary)})`);
      await refreshAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSyncing(false);
    }
  };

  const handleTestConnections = async () => {
    setTestingConn(true);
    try {
      const res = await api.testConnections();
      setDiagnostics(res);
      const allOk = res.imap.ok && res.smtp.ok && res.gemini.ok;
      notify(
        allOk
          ? 'IMAP, SMTP, and Google Gemini API connections all verified!'
          : 'One or more connection checks failed — see Diagnostics panel.',
        !allOk
      );
      await refreshAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTestingConn(false);
    }
  };

  const handleSaveVault = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vaultEmailPass.trim() && !vaultGeminiKey.trim()) return;
    setSavingVault(true);
    try {
      await api.saveCredentials({
        emailPassword: vaultEmailPass.trim() || undefined,
        geminiApiKey: vaultGeminiKey.trim() || undefined,
      });
      setVaultEmailPass('');
      setVaultGeminiKey('');
      notify('Credentials encrypted with AES-256-GCM and stored in local vault.');
      await refreshAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingVault(false);
    }
  };

  const handleRunLiveE2E = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!e2eRecipient.trim()) return;
    setRunningE2e(true);
    setE2eReport(null);
    try {
      const report = await api.runLiveE2E(e2eRecipient.trim());
      setE2eReport(report);
      notify(
        report.ok
          ? 'Live end-to-end IMAP, SMTP, Gemini, Delivery & Dedup test PASSED!'
          : 'Live E2E test encountered a failure — see report below.',
        !report.ok
      );
      await refreshAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRunningE2e(false);
    }
  };

  const handleProcessFollowUps = async () => {
    try {
      const res = await api.processDueFollowUps();
      notify(`Processed ${res.processed} due follow-up(s); prepared ${res.draftsPrepared} AI draft(s) in Pending Approvals.`);
      await refreshAll();
    } catch (err) {
      notify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const navItems: Array<{ id: NavTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'overview', label: 'Overview', icon: <LayoutDashboard className="h-4 w-4" /> },
    {
      id: 'sheet',
      label: 'Sheet Campaign',
      icon: <FileSpreadsheet className="h-4 w-4" />,
      badge: health?.metrics.sheetEligibleCount,
    },
    { id: 'inbox', label: 'Inbox', icon: <Inbox className="h-4 w-4" />, badge: health?.metrics.unreadCount },
    {
      id: 'approvals',
      label: 'Pending Approvals',
      icon: <ShieldCheck className="h-4 w-4" />,
      badge: health?.metrics.pendingApprovalCount,
    },
    { id: 'drafts', label: 'Drafts', icon: <FileEdit className="h-4 w-4" />, badge: health?.metrics.draftCount },
    { id: 'sent', label: 'Sent Messages', icon: <Send className="h-4 w-4" /> },
    {
      id: 'replies',
      label: 'Replies & Threads',
      icon: <MessageSquareReply className="h-4 w-4" />,
      badge: health?.metrics.replyThreadsCount,
    },
    {
      id: 'followups',
      label: 'Follow-Ups',
      icon: <Clock className="h-4 w-4" />,
      badge: health?.metrics.dueFollowupsCount,
    },
    { id: 'crm', label: 'CRM Database', icon: <Building2 className="h-4 w-4" /> },
    { id: 'logs', label: 'Audit & Delivery Logs', icon: <Activity className="h-4 w-4" /> },
  ];

  return (
    <div className="flex min-h-screen bg-slate-50">
      {/* Sidebar */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-slate-200 bg-slate-900 text-slate-200">
        <div className="border-b border-slate-800 px-5 py-5">
          <div className="flex items-center gap-2 text-indigo-400">
            <Sparkles className="h-5 w-5" />
            <span className="text-sm font-bold tracking-wide text-white">Canada Kids Festival</span>
          </div>
          <p className="mt-1 truncate text-xs text-slate-400">
            {health?.account.email || 'organizations@canadakidsfestival.com'}
          </p>
        </div>

        <div className="p-3">
          <button
            onClick={() => setComposePrefill({})}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-indigo-600 px-3 py-2.5 text-sm font-semibold text-white shadow-xs hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> Compose Outbound
          </button>
        </div>

        <nav className="flex-1 space-y-1 px-3 py-1">
          {navItems.map((item) => (
            <button
              key={item.id}
              onClick={() => setTab(item.id)}
              className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition ${
                tab === item.id
                  ? 'bg-indigo-600/20 text-white'
                  : 'text-slate-300 hover:bg-slate-800 hover:text-white'
              }`}
            >
              <span className="flex items-center gap-2.5">
                {item.icon}
                {item.label}
              </span>
              {item.badge !== undefined && item.badge > 0 && (
                <span className="rounded-full bg-indigo-500 px-2 py-0.5 text-[11px] font-bold text-white">
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </nav>
      </aside>

      {/* Main Content */}
      <div className="flex flex-1 flex-col overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">
              {navItems.find((n) => n.id === tab)?.label}
            </h2>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleSync}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? 'Syncing...' : 'Sync Inbox Now'}
            </button>
          </div>
        </header>

        {toast && (
          <div
            className={`mx-6 mt-4 rounded-lg border px-4 py-2.5 text-sm font-medium ${
              toast.isError
                ? 'border-rose-200 bg-rose-50 text-rose-800'
                : 'border-emerald-200 bg-emerald-50 text-emerald-800'
            }`}
          >
            {toast.msg}
          </div>
        )}

        {health?.twoWeekAlerts && health.twoWeekAlerts.length > 0 && (
          <div className="mx-6 mt-4 rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs text-rose-900 shadow-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-bold text-rose-800">
                <AlertTriangle className="h-4 w-4 text-rose-600" />
                <span>
                  تنبيه متابعة (أكثر من أسبوعين بدون رد): {health.twoWeekAlerts.length} إيميل مستلم لم يتم الرد عليه منذ 14 يوماً أو أكثر
                </span>
              </div>
              <button
                onClick={() => setTab('followups')}
                className="rounded-lg bg-rose-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-rose-700"
              >
                عرض تنبيهات المتابعة
              </button>
            </div>
            <div className="mt-2 flex flex-wrap gap-2">
              {health.twoWeekAlerts.slice(0, 4).map((a) => (
                <button
                  key={a.thread_id}
                  onClick={() => setActiveThreadId(a.thread_id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-[11px] text-rose-800 hover:bg-rose-100"
                >
                  <span className="font-bold">{a.days_unanswered}d</span>
                  <span className="max-w-[200px] truncate">{a.organization_name || a.contact_email || a.subject}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <main className="flex-1 overflow-y-auto p-6">
          {/* OVERVIEW */}
          {tab === 'overview' && (
            <div className="space-y-6">
              {health && (!health.secrets.hasEmailPassword || !health.secrets.hasGeminiApiKey) && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-950">
                  <div className="flex items-start gap-3">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
                    <div className="flex-1">
                      <div className="font-semibold">Configure Encrypted Credentials (AES-256-GCM Local Vault)</div>
                      <p className="mt-1 text-xs text-amber-900">
                        Enter your cPanel password for <strong>{health.account.email}</strong> and your Google Gemini API key below. They are encrypted immediately on disk and never exposed to prompts, logs, or frontend code.
                      </p>
                      <form onSubmit={handleSaveVault} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <input
                          type="password"
                          value={vaultEmailPass}
                          onChange={(e) => setVaultEmailPass(e.target.value)}
                          placeholder={health.secrets.hasEmailPassword ? 'Email password saved (leave blank to keep)' : 'cPanel Email Password'}
                          className="rounded-lg border border-amber-300 bg-white px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
                        />
                        <input
                          type="password"
                          value={vaultGeminiKey}
                          onChange={(e) => setVaultGeminiKey(e.target.value)}
                          placeholder={health.secrets.hasGeminiApiKey ? 'Gemini API key saved (leave blank to keep)' : 'Google Gemini API Key'}
                          className="rounded-lg border border-amber-300 bg-white px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={savingVault}
                          className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-60"
                        >
                          <Lock className="h-3.5 w-3.5" />
                          {savingVault ? 'Encrypting...' : 'Encrypt & Save to Vault'}
                        </button>
                      </form>
                    </div>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                {[
                  { label: 'Inbox Messages', val: health?.metrics.inboxCount ?? 0, sub: `${health?.metrics.unreadCount ?? 0} unread`, target: 'inbox' as NavTab },
                  { label: 'Pending Approvals', val: health?.metrics.pendingApprovalCount ?? 0, sub: 'Awaiting human review', target: 'approvals' as NavTab },
                  { label: 'Sent Messages', val: health?.metrics.sentCount ?? 0, sub: `${health?.metrics.replyThreadsCount ?? 0} reply threads`, target: 'sent' as NavTab },
                  { label: 'Follow-Ups Due', val: health?.metrics.dueFollowupsCount ?? 0, sub: `${health?.metrics.scheduledFollowupsCount ?? 0} active total`, target: 'followups' as NavTab },
                ].map((k) => (
                  <button
                    key={k.label}
                    onClick={() => setTab(k.target)}
                    className="rounded-xl border border-slate-200 bg-white p-5 text-left shadow-xs transition hover:border-indigo-300"
                  >
                    <div className="text-xs font-medium text-slate-500">{k.label}</div>
                    <div className="mt-2 text-3xl font-bold text-slate-900">{k.val}</div>
                    <div className="mt-1 text-xs text-slate-500">{k.sub}</div>
                  </button>
                ))}
              </div>

              {/* Live Diagnostics Panel */}
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">Live Integration Diagnostics</h3>
                  <span className="text-xs text-slate-500">
                    Last IMAP Sync:{' '}
                    {health?.sync.last_sync_at ? new Date(health.sync.last_sync_at).toLocaleString() : 'Never'}
                  </span>
                </div>
                {diagnostics ? (
                  <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
                    {[
                      { name: 'cPanel IMAP (993 SSL/TLS)', res: diagnostics.imap },
                      { name: 'cPanel SMTP (465 SSL/TLS)', res: diagnostics.smtp },
                      { name: `Google Gemini (${diagnostics.gemini.model})`, res: diagnostics.gemini },
                    ].map((item) => (
                      <div
                        key={item.name}
                        className={`rounded-lg border p-4 ${
                          item.res.ok ? 'border-emerald-200 bg-emerald-50/50' : 'border-rose-200 bg-rose-50/50'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-semibold text-slate-900">{item.name}</span>
                          {item.res.ok ? (
                            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          ) : (
                            <AlertTriangle className="h-4 w-4 text-rose-600" />
                          )}
                        </div>
                        <div className="mt-2 text-xs text-slate-700">
                          {item.res.ok ? `Connected (${item.res.latencyMs}ms)` : item.res.error}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-slate-500">
                    All mail and AI integrations are active.
                  </p>
                )}

                <form onSubmit={handleRunLiveE2E} className="mt-4 border-t border-slate-100 pt-4">
                  <div className="text-xs font-semibold text-slate-800">
                    Run Live End-to-End Delivery Verification (IMAP + SMTP + Gemini + Approval Gate + Real Send + Dedup)
                  </div>
                  <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                    <input
                      type="email"
                      required
                      value={e2eRecipient}
                      onChange={(e) => setE2eRecipient(e.target.value)}
                      placeholder="Authorized test recipient email (e.g. your-email@domain.com)"
                      className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      disabled={runningE2e}
                      className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                    >
                      {runningE2e ? 'Running Live E2E Test...' : 'Run Live E2E Send Test'}
                    </button>
                  </div>
                  {e2eReport && (
                    <div className="mt-3 space-y-1.5 rounded-lg bg-slate-50 p-3 text-xs">
                      {e2eReport.steps.map((s) => (
                        <div key={s.step} className="flex items-start gap-2">
                          <span className={s.ok ? 'font-bold text-emerald-700' : 'font-bold text-rose-700'}>
                            {s.ok ? 'PASS' : 'FAIL'}
                          </span>
                          <span className="font-semibold text-slate-800">{s.step}:</span>
                          <span className="text-slate-600">{s.detail}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </form>
              </div>

              {/* Recent Audit Activity */}
              <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                <h3 className="mb-3 text-sm font-semibold text-slate-900">Recent Operations</h3>
                <div className="space-y-2">
                  {logs.slice(0, 8).map((l) => (
                    <div key={l.id} className="flex items-center justify-between gap-3 border-b border-slate-100 pb-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 font-semibold uppercase ${
                            l.status === 'success'
                              ? 'bg-emerald-100 text-emerald-700'
                              : l.status === 'failure'
                              ? 'bg-rose-100 text-rose-700'
                              : l.status === 'warning'
                              ? 'bg-amber-100 text-amber-700'
                              : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {l.category}
                        </span>
                        <span className="text-slate-800">{l.message}</span>
                      </div>
                      <span className="shrink-0 text-slate-400">{new Date(l.timestamp).toLocaleTimeString()}</span>
                    </div>
                  ))}
                  {logs.length === 0 && <div className="text-xs text-slate-400">No operations logged yet.</div>}
                </div>
              </div>
            </div>
          )}

          {/* GOOGLE SHEET CAMPAIGN */}
          {tab === 'sheet' && (
            <SheetCampaignPanel
              onNotify={notify}
              onGoToDrafts={() => setTab('drafts')}
              onGlobalRefresh={() => void refreshAll()}
            />
          )}

          {/* INBOX */}
          {tab === 'inbox' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3">
                <input
                  type="text"
                  value={inboxSearch}
                  onChange={(e) => setInboxSearch(e.target.value)}
                  placeholder="Search inbox by sender, subject, or content..."
                  className="w-full max-w-md rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                />
                <span className="text-xs text-slate-500">{inbox.length} incoming message(s)</span>
              </div>

              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                {inbox.length === 0 ? (
                  <div className="p-12 text-center text-sm text-slate-500">
                    Inbox is empty. Configure credentials and click "Sync Inbox Now" to fetch from mail.canadakidsfestival.com.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100">
                    {inbox.map((m) => (
                      <div
                        key={m.id}
                        onClick={() => setActiveThreadId(m.thread_id)}
                        className={`cursor-pointer p-4 transition hover:bg-slate-50 ${
                          m.is_read === 0 ? 'bg-indigo-50/30' : ''
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={`text-sm ${m.is_read === 0 ? 'font-bold text-slate-900' : 'font-medium text-slate-800'}`}>
                              {m.from_name || m.from_email}
                            </span>
                            <span className="text-xs text-slate-500">&lt;{m.from_email}&gt;</span>
                            {m.organization_name && (
                              <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                                {m.organization_name}
                              </span>
                            )}
                          </div>
                          <span className="text-xs text-slate-400">
                            {new Date(m.received_at || m.created_at).toLocaleString()}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-slate-900">{m.subject}</span>
                          {m.thread_priority && (
                            <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${priorityBadge(m.thread_priority)}`}>
                              {m.thread_priority}
                            </span>
                          )}
                          {m.thread_intent && (
                            <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-700">
                              {m.thread_intent}
                            </span>
                          )}
                        </div>
                        {m.thread_required_action && (
                          <div className="mt-1 text-xs font-medium text-indigo-700">
                            Action: {m.thread_required_action}
                          </div>
                        )}
                        <p className="mt-1 line-clamp-2 text-xs text-slate-600">{m.text_body}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* PENDING APPROVALS */}
          {tab === 'approvals' && (
            <ApprovalsPanel
              drafts={pendingApprovals}
              adminName={health?.adminName || 'Canada Kids Festival Team'}
              mode="approvals"
              onRefresh={refreshAll}
              onNotify={notify}
              onOpenThread={(id) => setActiveThreadId(id)}
            />
          )}

          {/* DRAFTS */}
          {tab === 'drafts' && (
            <ApprovalsPanel
              drafts={allDrafts}
              adminName={health?.adminName || 'Canada Kids Festival Team'}
              mode="drafts"
              onRefresh={refreshAll}
              onNotify={notify}
              onOpenThread={(id) => setActiveThreadId(id)}
            />
          )}

          {/* SENT MESSAGES */}
          {tab === 'sent' && (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
              {sent.length === 0 ? (
                <div className="p-12 text-center text-sm text-slate-500">No sent messages recorded yet.</div>
              ) : (
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-3">Recipient</th>
                      <th className="px-4 py-3">Subject</th>
                      <th className="px-4 py-3">Delivery Status</th>
                      <th className="px-4 py-3">Message-ID</th>
                      <th className="px-4 py-3">Sent At</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {sent.map((m) => (
                      <tr
                        key={m.id}
                        onClick={() => setActiveThreadId(m.thread_id)}
                        className="cursor-pointer hover:bg-slate-50"
                      >
                        <td className="px-4 py-3 font-medium text-slate-900">
                          {(() => {
                            try {
                              return (JSON.parse(m.to_emails) as string[]).join(', ');
                            } catch {
                              return m.to_emails;
                            }
                          })()}
                        </td>
                        <td className="px-4 py-3 text-slate-800">{m.subject}</td>
                        <td className="px-4 py-3">
                          <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-800">
                            {m.delivery_status}
                          </span>
                        </td>
                        <td className="max-w-xs truncate px-4 py-3 font-mono text-xs text-slate-500">
                          {m.message_id_header || '—'}
                        </td>
                        <td className="px-4 py-3 text-xs text-slate-500">
                          {new Date(m.sent_at || m.created_at).toLocaleString()}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {/* REPLIES & THREADS */}
          {tab === 'replies' && (
            <div className="space-y-3">
              {replyThreads.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center text-sm text-slate-500">
                  No multi-message threads or replies tracked yet.
                </div>
              ) : (
                replyThreads.map((t) => (
                  <div
                    key={t.id}
                    onClick={() => setActiveThreadId(t.id)}
                    className="cursor-pointer rounded-xl border border-slate-200 bg-white p-4 shadow-xs transition hover:border-indigo-300"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-900">{t.subject}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                            t.status === 'replied'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {t.status}
                        </span>
                        <span className="text-xs text-slate-500">{t.message_count} messages</span>
                      </div>
                      <span className="text-xs text-slate-400">{new Date(t.last_message_at).toLocaleString()}</span>
                    </div>
                    <div className="mt-1 text-xs text-slate-600">
                      {t.organization_name && <span className="font-medium">{t.organization_name} · </span>}
                      {t.contact_name || t.contact_email || 'Unknown contact'}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {/* FOLLOW-UPS */}
          {tab === 'followups' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 p-4">
                <div>
                  <div className="text-sm font-semibold text-amber-950">
                    تنبيهات المتابعة التلقائية بعد أسبوعين (14 يوماً) لكل إيميل مستلم بدون رد
                  </div>
                  <p className="mt-0.5 text-xs text-amber-800">
                    يتم إنشاء تنبيه متابعة تلقائياً بعد 14 يوماً لكل رسالة مستلمة لم يتم الرد عليها، وتُلغى تلقائياً فور الرد.
                    {health?.upcomingTwoWeekReminders && health.upcomingTwoWeekReminders.length > 0
                      ? ` (${health.upcomingTwoWeekReminders.length} إيميل مستلم تحت المراقبة حالياً قبل مرور 14 يوماً)`
                      : ''}
                  </p>
                </div>
                <button
                  onClick={handleProcessFollowUps}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-medium text-white hover:bg-indigo-700"
                >
                  <Sparkles className="h-3.5 w-3.5" /> Process Due Follow-Ups Now
                </button>
              </div>
              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                {followUps.length === 0 ? (
                  <div className="p-12 text-center text-sm text-slate-500">No follow-ups scheduled yet.</div>
                ) : (
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-slate-200 bg-slate-50 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="px-4 py-3">Thread & Contact</th>
                        <th className="px-4 py-3">Reason</th>
                        <th className="px-4 py-3">Due</th>
                        <th className="px-4 py-3">Status</th>
                        <th className="px-4 py-3 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {followUps.map((f) => (
                        <tr key={f.id}>
                          <td className="px-4 py-3">
                            <button
                              onClick={() => setActiveThreadId(f.thread_id)}
                              className="font-semibold text-indigo-700 hover:underline"
                            >
                              {f.thread_subject || `Thread #${f.thread_id}`}
                            </button>
                            <div className="text-xs text-slate-500">
                              {f.contact_name || f.contact_email || '—'} {f.organization_name ? `(${f.organization_name})` : ''}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-700">{f.reason}</td>
                          <td className="px-4 py-3 text-xs text-slate-600">
                            {new Date(f.due_at).toLocaleString()}
                          </td>
                          <td className="px-4 py-3">
                            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-700">
                              {f.status}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-right">
                            {(f.status === 'scheduled' || f.status === 'due' || f.status === 'snoozed') && (
                              <div className="inline-flex gap-1.5">
                                <button
                                  onClick={async () => {
                                    try {
                                      await api.generateFollowUpDraft(f.id);
                                      notify('AI follow-up draft created in Pending Approvals.');
                                      await refreshAll();
                                    } catch (err) {
                                      notify(err instanceof Error ? err.message : String(err), true);
                                    }
                                  }}
                                  className="rounded bg-indigo-50 px-2 py-1 text-xs font-medium text-indigo-700 hover:bg-indigo-100"
                                >
                                  Draft AI Follow-Up
                                </button>
                                <button
                                  onClick={async () => {
                                    await api.updateFollowUp(f.id, { status: 'cancelled' });
                                    await refreshAll();
                                  }}
                                  className="rounded bg-slate-100 px-2 py-1 text-xs text-slate-600 hover:bg-slate-200"
                                >
                                  Cancel
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}

          {/* CRM */}
          {tab === 'crm' && (
            <CrmPanel
              organizations={organizations}
              contacts={contacts}
              onRefresh={refreshAll}
              onNotify={notify}
              onComposeTo={(email, name, org) => setComposePrefill({ to: email, name, org })}
            />
          )}

          {/* AUDIT LOGS */}
          {tab === 'logs' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2">
                <select
                  value={logCategory}
                  onChange={(e) => setLogCategory(e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                >
                  <option value="">All Categories</option>
                  <option value="imap">IMAP</option>
                  <option value="smtp">SMTP</option>
                  <option value="gemini">Gemini AI</option>
                  <option value="workflow">Workflow & Approvals</option>
                  <option value="followup">Follow-Ups</option>
                  <option value="security">Security</option>
                  <option value="system">System</option>
                </select>
                <span className="text-xs text-slate-500">All passwords and API keys are automatically redacted.</span>
              </div>
              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
                    <tr>
                      <th className="px-4 py-2.5">Timestamp</th>
                      <th className="px-4 py-2.5">Category / Action</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">Message</th>
                      <th className="px-4 py-2.5">Duration</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {logs.map((l) => (
                      <tr key={l.id}>
                        <td className="whitespace-nowrap px-4 py-2.5 text-slate-500">
                          {new Date(l.timestamp).toLocaleString()}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-slate-700">
                          {l.category}:{l.action}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`rounded px-2 py-0.5 font-semibold uppercase ${
                              l.status === 'success'
                                ? 'bg-emerald-100 text-emerald-700'
                                : l.status === 'failure'
                                ? 'bg-rose-100 text-rose-700'
                                : l.status === 'warning'
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {l.status}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-slate-800">{l.message}</td>
                        <td className="px-4 py-2.5 text-slate-500">
                          {l.duration_ms !== null ? `${l.duration_ms}ms` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </main>
      </div>

      {composePrefill && (
        <ComposeModal
          initialTo={composePrefill.to}
          initialContactName={composePrefill.name}
          initialOrgName={composePrefill.org}
          onClose={() => setComposePrefill(null)}
          onCreated={(msg) => {
            notify(msg);
            setTab('approvals');
            void refreshAll();
          }}
        />
      )}

      {activeThreadId !== null && (
        <ThreadDrawer
          threadId={activeThreadId}
          onClose={() => setActiveThreadId(null)}
          onDraftCreated={(msg) => {
            notify(msg);
            void refreshAll();
          }}
        />
      )}

      <GeminiChatWidget
        adminName={health?.adminName || 'Canada Kids Festival Team'}
        onGlobalRefresh={() => void refreshAll()}
        onOpenDraftsTab={() => setTab('drafts')}
        onNotify={notify}
      />
    </div>
  );
}
export default App;
