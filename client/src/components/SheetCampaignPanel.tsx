import React, { useCallback, useEffect, useState } from 'react';
import {
  FileSpreadsheet,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Ban,
  Sparkles,
  Calendar,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { api } from '../lib/api';
import { SheetContactItem, SheetSummary, SheetVerificationIssue } from '../types';

interface SheetCampaignPanelProps {
  onNotify: (msg: string, isError?: boolean) => void;
  onGoToDrafts: () => void;
  onGlobalRefresh: () => void;
}

function parseIssues(raw: string): SheetVerificationIssue[] {
  try {
    return JSON.parse(raw) as SheetVerificationIssue[];
  } catch {
    return [];
  }
}

export const SheetCampaignPanel: React.FC<SheetCampaignPanelProps> = ({
  onNotify,
  onGoToDrafts,
  onGlobalRefresh,
}) => {
  const [summary, setSummary] = useState<SheetSummary | null>(null);
  const [sheetUrl, setSheetUrl] = useState(
    'https://docs.google.com/spreadsheets/d/1y3__eZPgRMzIOv-bY8hizP8akFHNSXBk7wwJc4f5X_c/edit?gid=0#gid=0'
  );
  const [rows, setRows] = useState<SheetContactItem[]>([]);
  const [totalRows, setTotalRows] = useState(0);
  const [filterStatus, setFilterStatus] = useState<string>('');
  const [filterCampaign, setFilterCampaign] = useState<string>('');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const pageSize = 50;

  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [followupDate, setFollowupDate] = useState(() => {
    const d = new Date(Date.now() + 7 * 86400 * 1000);
    return d.toISOString().slice(0, 10);
  });
  const [campaignInstructions, setCampaignInstructions] = useState(
    'Invite this organization to partner with Canada Kids Film Festival (CKFF 2027), highlighting alignment with their specific mission and youth/community interest area, and offer to share our partnership deck or schedule a short call.'
  );

  const [syncToCpanelDrafts, setSyncToCpanelDrafts] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [verifyingId, setVerifyingId] = useState<number | null>(null);

  const loadData = useCallback(async () => {
    try {
      const [sum, list] = await Promise.all([
        api.getSheetSummary(),
        api.getSheetContacts({
          verificationStatus: filterStatus || undefined,
          campaignStatus: filterCampaign || undefined,
          search: search.trim() || undefined,
          limit: pageSize,
          offset,
        }),
      ]);
      setSummary(sum);
      if (sum.sheetUrl) setSheetUrl(sum.sheetUrl);
      setRows(list.rows);
      setTotalRows(list.total);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  }, [filterStatus, filterCampaign, search, offset, onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSyncSheet = async (e: React.FormEvent) => {
    e.preventDefault();
    setSyncing(true);
    try {
      const res = await api.syncGoogleSheet(sheetUrl);
      const s = res.stats as Record<string, number>;
      onNotify(
        `Synced & verified ${s.imported} rows: ${s.eligible} eligible, ${s.needsReview} need review, ${s.blocked} blocked (${s.alreadySentDetected} already sent, ${s.duplicatesInSheet} duplicates, ${s.mxFailedDomains} MX failures).`
      );
      setSelectedIds([]);
      setOffset(0);
      await loadData();
      onGlobalRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSyncing(false);
    }
  };

  const handleVerifyRow = async (id: number) => {
    setVerifyingId(id);
    try {
      await api.verifySheetRow(id);
      onNotify('Contact verified and marked Eligible for personalized drafting.');
      await loadData();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setVerifyingId(null);
    }
  };

  const handleGenerateDrafts = async (ids: number[]) => {
    if (ids.length === 0) return;
    if (ids.length > 25) {
      onNotify('Please select up to 25 verified contacts per batch so you can carefully review each draft.', true);
      return;
    }
    setDrafting(true);
    try {
      const res = await api.generateSheetDrafts({
        rowIds: ids,
        followupDate: followupDate ? new Date(`${followupDate}T09:00:00`).toISOString() : null,
        campaignInstructions: campaignInstructions.trim() || undefined,
        saveAsDraft: true,
        syncToImapDrafts: syncToCpanelDrafts,
      });
      onNotify(
        `Gemini created ${res.created.length} personalized email(s) in Drafts${syncToCpanelDrafts ? ' (+ cPanel INBOX.Drafts)' : ''} (${res.skipped.length} skipped). Review and approve before sending!`
      );
      setSelectedIds([]);
      await loadData();
      onGlobalRefresh();
      if (res.created.length > 0) {
        onGoToDrafts();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setDrafting(false);
    }
  };

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const selectableOnPage = rows.filter((r) => r.verification_status === 'eligible' && r.campaign_status === 'synced');
  const selectAllOnPage = () => {
    const ids = selectableOnPage.slice(0, 25).map((r) => r.id);
    setSelectedIds(ids);
  };

  return (
    <div className="space-y-5">
      {/* Sync & Verify Bar */}
      <form onSubmit={handleSyncSheet} className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
          <FileSpreadsheet className="h-4 w-4 text-emerald-600" />
          Google Sheets Outreach Source & Live Verification Engine
        </div>
        <p className="mt-1 text-xs text-slate-500">
          Automatically imports organizations, verifies email syntax & live DNS MX mail records, detects duplicates inside the sheet, and cross-checks Sheet Status + CRM + cPanel IMAP Sent history so you never email anyone twice.
        </p>
        <div className="mt-3 flex flex-col gap-2 sm:flex-row">
          <input
            type="url"
            required
            value={sheetUrl}
            onChange={(e) => setSheetUrl(e.target.value)}
            className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
            placeholder="https://docs.google.com/spreadsheets/d/..."
          />
          <button
            type="submit"
            disabled={syncing}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
          >
            <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing & Verifying MX + Sent History...' : 'Sync & Verify Google Sheet'}
          </button>
        </div>
      </form>

      {/* Summary KPIs */}
      {summary && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            { label: 'Total Rows', val: summary.total, tone: 'text-slate-900', onClick: () => { setFilterStatus(''); setFilterCampaign(''); setOffset(0); } },
            { label: 'Verified & Eligible', val: summary.eligible, tone: 'text-emerald-700', onClick: () => { setFilterStatus('eligible'); setFilterCampaign('synced'); setOffset(0); } },
            { label: 'Needs Review', val: summary.needsReview, tone: 'text-amber-700', onClick: () => { setFilterStatus('needs_review'); setFilterCampaign(''); setOffset(0); } },
            { label: 'Blocked (Dup/Sent/Bad)', val: summary.blocked, tone: 'text-rose-700', onClick: () => { setFilterStatus('blocked'); setFilterCampaign(''); setOffset(0); } },
            { label: 'Drafts Queued', val: summary.drafted, tone: 'text-indigo-700', onClick: () => { setFilterStatus(''); setFilterCampaign('drafted'); setOffset(0); } },
            { label: 'Sent / Contacted', val: summary.sent, tone: 'text-sky-700', onClick: () => { setFilterStatus(''); setFilterCampaign('sent'); setOffset(0); } },
          ].map((c) => (
            <button
              key={c.label}
              onClick={c.onClick}
              className="rounded-xl border border-slate-200 bg-white p-3.5 text-left shadow-xs transition hover:border-indigo-300"
            >
              <div className="text-[11px] font-medium text-slate-500">{c.label}</div>
              <div className={`mt-1 text-2xl font-bold ${c.tone}`}>{c.val}</div>
            </button>
          ))}
        </div>
      )}

      {/* Campaign Personalization & Follow-Up Date Controls */}
      <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-4">
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-4">
          <div>
            <label className="mb-1 flex items-center gap-1 text-xs font-semibold text-slate-800">
              <Calendar className="h-3.5 w-3.5 text-indigo-600" />
              Follow-Up After Specific Date
            </label>
            <input
              type="date"
              value={followupDate}
              onChange={(e) => setFollowupDate(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
            />
            <p className="mt-1 text-[11px] text-slate-500">
              Automatically schedules follow-up if no reply arrives by this date.
            </p>
          </div>
          <div className="lg:col-span-3">
            <label className="mb-1 block text-xs font-semibold text-slate-800">
              Gemini Personalization Instructions (combined with each organization's category, contact, interest & notes)
            </label>
            <textarea
              rows={2}
              value={campaignInstructions}
              onChange={(e) => setCampaignInstructions(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-indigo-100 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={selectAllOnPage}
              disabled={selectableOnPage.length === 0}
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Select Up to 25 Eligible on Page ({selectableOnPage.length})
            </button>
            {selectedIds.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds([])}
                className="text-xs text-slate-500 hover:underline"
              >
                Clear ({selectedIds.length})
              </button>
            )}
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={syncToCpanelDrafts}
                onChange={(e) => setSyncToCpanelDrafts(e.target.checked)}
                className="rounded border-slate-300"
              />
              Also save to cPanel Webmail Drafts (INBOX.Drafts)
            </label>
          </div>
          <button
            type="button"
            disabled={selectedIds.length === 0 || drafting}
            onClick={() => handleGenerateDrafts(selectedIds)}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <Sparkles className="h-4 w-4" />
            {drafting
              ? 'Writing Personalized Emails with Gemini...'
              : `Write with Gemini & Save to Drafts (${selectedIds.length})`}
          </button>
        </div>
      </div>

      {/* Filters & Search */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setOffset(0);
              }}
              placeholder="Search org, email, category, interest..."
              className="w-64 rounded-lg border border-slate-300 bg-white py-2 pl-8 pr-3 text-xs focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <select
            value={filterStatus}
            onChange={(e) => {
              setFilterStatus(e.target.value);
              setOffset(0);
            }}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
          >
            <option value="">All Verification States</option>
            <option value="eligible">Eligible (Verified & Safe)</option>
            <option value="needs_review">Needs Review (Warnings)</option>
            <option value="blocked">Blocked (Sent / Dup / Invalid)</option>
          </select>
          <select
            value={filterCampaign}
            onChange={(e) => {
              setFilterCampaign(e.target.value);
              setOffset(0);
            }}
            className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs"
          >
            <option value="">All Campaign States</option>
            <option value="synced">Not Drafted Yet</option>
            <option value="drafted">Draft Queued</option>
            <option value="sent">Sent</option>
          </select>
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-500">
          <span>
            Showing {rows.length === 0 ? 0 : offset + 1}–{Math.min(offset + pageSize, totalRows)} of {totalRows}
          </span>
          <button
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - pageSize))}
            className="rounded border border-slate-300 bg-white px-2 py-1 disabled:opacity-40"
          >
            Prev
          </button>
          <button
            disabled={offset + pageSize >= totalRows}
            onClick={() => setOffset(offset + pageSize)}
            className="rounded border border-slate-300 bg-white px-2 py-1 disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </div>

      {/* Contacts Table */}
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-200 bg-slate-50 uppercase text-slate-500">
            <tr>
              <th className="px-3 py-3 w-8"></th>
              <th className="px-3 py-3">#</th>
              <th className="px-3 py-3">Organization & Alignment</th>
              <th className="px-3 py-3">Contact & Email</th>
              <th className="px-3 py-3">Verification & Safety Check</th>
              <th className="px-3 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-4 py-10 text-center text-slate-500">
                  No sheet rows loaded yet. Click "Sync & Verify Google Sheet" above to import and validate your organizations.
                </td>
              </tr>
            ) : (
              rows.map((r) => {
                const issues = parseIssues(r.verification_issues_json);
                const canDraft = r.verification_status === 'eligible' && r.campaign_status === 'synced';
                const isSelected = selectedIds.includes(r.id);

                return (
                  <tr key={r.id} className="hover:bg-slate-50 align-top">
                    <td className="px-3 py-3">
                      <input
                        type="checkbox"
                        disabled={!canDraft}
                        checked={isSelected}
                        onChange={() => toggleSelect(r.id)}
                        className="rounded border-slate-300"
                      />
                    </td>
                    <td className="px-3 py-3 font-mono text-slate-500">{r.sheet_row_num}</td>
                    <td className="px-3 py-3 max-w-xs">
                      <div className="font-semibold text-slate-900">{r.organization_name}</div>
                      {r.category && <div className="mt-0.5 text-[11px] text-slate-500">{r.category}</div>}
                      {r.interest_area && (
                        <div className="mt-1 inline-block rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                          Interest: {r.interest_area}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <div className="font-medium text-slate-800">{r.contact_name || '—'}</div>
                      <div className="font-mono text-[11px] text-slate-700">{r.email || '(No email)'}</div>
                      {r.mx_valid !== null && (
                        <span
                          className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            r.mx_valid === 1 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                          }`}
                        >
                          {r.mx_valid === 1 ? 'DNS MX Valid' : 'MX Failed'}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 max-w-sm">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {r.verification_status === 'eligible' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                            <CheckCircle2 className="h-3 w-3" /> VERIFIED ELIGIBLE
                          </span>
                        )}
                        {r.verification_status === 'needs_review' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                            <AlertTriangle className="h-3 w-3" /> NEEDS REVIEW
                          </span>
                        )}
                        {r.verification_status === 'blocked' && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800">
                            <Ban className="h-3 w-3" /> BLOCKED
                          </span>
                        )}
                        {r.campaign_status !== 'synced' && (
                          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[10px] font-bold uppercase text-indigo-800">
                            {r.campaign_status}
                          </span>
                        )}
                      </div>
                      {issues.length > 0 && (
                        <ul className="mt-1.5 space-y-0.5 text-[11px]">
                          {issues.map((iss, idx) => (
                            <li
                              key={idx}
                              className={iss.severity === 'error' ? 'text-rose-700' : 'text-amber-700'}
                            >
                              • {iss.message}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className="px-3 py-3 text-right whitespace-nowrap">
                      {r.verification_status === 'needs_review' && (
                        <button
                          disabled={verifyingId === r.id}
                          onClick={() => handleVerifyRow(r.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-100"
                        >
                          <ShieldCheck className="h-3.5 w-3.5" />
                          Verify & Allow
                        </button>
                      )}
                      {canDraft && (
                        <button
                          disabled={drafting}
                          onClick={() => handleGenerateDrafts([r.id])}
                          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
                        >
                          <Sparkles className="h-3 w-3" />
                          Draft AI Email
                        </button>
                      )}
                      {r.campaign_status === 'drafted' && (
                        <button
                          onClick={onGoToDrafts}
                          className="rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100"
                        >
                          Open Draft #{r.draft_id}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
