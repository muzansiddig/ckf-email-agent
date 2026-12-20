import React, { useState } from 'react';
import { CheckCircle2, XCircle, Send, Save, Trash2, ShieldAlert, ExternalLink } from 'lucide-react';
import { api } from '../lib/api';
import { DraftItem } from '../types';

interface ApprovalsPanelProps {
  drafts: DraftItem[];
  adminName: string;
  mode: 'approvals' | 'drafts';
  onRefresh: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onOpenThread: (threadId: number) => void;
}

export const ApprovalsPanel: React.FC<ApprovalsPanelProps> = ({
  drafts,
  adminName,
  mode,
  onRefresh,
  onNotify,
  onOpenThread,
}) => {
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const pageSize = 25;

  const filteredDrafts = drafts.filter((d) => {
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (
      d.to_email.toLowerCase().includes(q) ||
      d.subject.toLowerCase().includes(q) ||
      (d.organization_name ?? '').toLowerCase().includes(q) ||
      (d.contact_name ?? '').toLowerCase().includes(q)
    );
  });
  const totalPages = Math.max(1, Math.ceil(filteredDrafts.length / pageSize));
  const currentPage = Math.min(page, totalPages - 1);
  const visibleDrafts = filteredDrafts.slice(currentPage * pageSize, (currentPage + 1) * pageSize);

  const startEdit = (d: DraftItem) => {
    setEditingId(d.id);
    setEditSubject(d.subject);
    setEditBody(d.text_body);
  };

  const saveEdit = async (id: number) => {
    setBusyId(id);
    try {
      await api.updateDraft(id, { subject: editSubject, textBody: editBody });
      setEditingId(null);
      onNotify(`Saved updates to Draft #${id}.`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  };

  const handleApproveAndSend = async (d: DraftItem) => {
    setBusyId(d.id);
    try {
      if (editingId === d.id) {
        await api.updateDraft(d.id, { subject: editSubject, textBody: editBody });
        setEditingId(null);
      }
      const res = await api.approveAndSendDraft(d.id, adminName);
      onNotify(`Sent via SMTP! Message-ID: ${res.delivery.messageId}`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
      onRefresh();
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async (d: DraftItem) => {
    const reason = window.prompt('Reason for rejecting this draft:', 'Needs revision') ?? '';
    if (!reason.trim()) return;
    setBusyId(d.id);
    try {
      await api.rejectDraft(d.id, reason.trim());
      onNotify(`Draft #${d.id} rejected.`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  };

  const handleSubmitForApproval = async (d: DraftItem) => {
    setBusyId(d.id);
    try {
      await api.updateDraft(d.id, { approvalStatus: 'pending_approval' });
      onNotify(`Draft #${d.id} moved to Pending Approvals.`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (d: DraftItem) => {
    setBusyId(d.id);
    try {
      await api.deleteDraft(d.id);
      onNotify(`Draft #${d.id} deleted.`);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  };

  if (drafts.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-slate-300 bg-white p-12 text-center">
        <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-500" />
        <h3 className="mt-3 text-base font-semibold text-slate-900">
          {mode === 'approvals' ? 'No pending approvals' : 'No drafts in queue'}
        </h3>
        <p className="mt-1 text-sm text-slate-500">
          {mode === 'approvals'
            ? 'All AI-generated replies, outbound drafts, and follow-ups have been reviewed.'
            : 'Use Compose Outbound or Generate AI Reply on any inbox thread to create a draft.'}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3">
        <input
          type="text"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
          placeholder="Search drafts by organization, recipient email, or subject..."
          className="w-full max-w-md rounded-lg border border-slate-300 px-3 py-1.5 text-xs focus:border-indigo-500 focus:outline-none"
        />
        <div className="flex items-center gap-2 text-xs text-slate-600">
          <span>
            Showing {filteredDrafts.length === 0 ? 0 : currentPage * pageSize + 1}–
            {Math.min((currentPage + 1) * pageSize, filteredDrafts.length)} of {filteredDrafts.length}
          </span>
          <button
            disabled={currentPage === 0}
            onClick={() => setPage(Math.max(0, currentPage - 1))}
            className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
          >
            Prev
          </button>
          <button
            disabled={currentPage + 1 >= totalPages}
            onClick={() => setPage(Math.min(totalPages - 1, currentPage + 1))}
            className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40"
          >
            Next
          </button>
        </div>
      </div>

      {visibleDrafts.map((d) => {
        const isEditing = editingId === d.id;
        const isBusy = busyId === d.id;
        return (
          <div key={d.id} className="rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-indigo-50 px-2 py-0.5 text-xs font-semibold uppercase text-indigo-700">
                    {d.draft_type}
                  </span>
                  <span
                    className={`rounded px-2 py-0.5 text-xs font-semibold uppercase ${
                      d.approval_status === 'pending_approval'
                        ? 'bg-amber-100 text-amber-800'
                        : d.approval_status === 'failed'
                        ? 'bg-rose-100 text-rose-800'
                        : d.approval_status === 'rejected'
                        ? 'bg-slate-200 text-slate-700'
                        : 'bg-sky-100 text-sky-800'
                    }`}
                  >
                    {d.approval_status.replace('_', ' ')}
                  </span>
                  <span className="text-xs text-slate-500">Draft #{d.id}</span>
                  {d.thread_id && (
                    <button
                      onClick={() => onOpenThread(d.thread_id!)}
                      className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 hover:underline"
                    >
                      View Thread #{d.thread_id} <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </div>
                <div className="mt-1 text-sm text-slate-700">
                  <span className="font-medium">To:</span> {d.to_email}
                  {d.organization_name && (
                    <span className="ml-2 text-xs text-slate-500">({d.organization_name})</span>
                  )}
                </div>
              </div>
              <div className="text-right text-xs text-slate-400">
                <div>Updated {new Date(d.updated_at).toLocaleString()}</div>
                {d.schedule_followup_days && (
                  <div className="text-amber-600">Auto follow-up in {d.schedule_followup_days}d</div>
                )}
              </div>
            </div>

            {d.ai_reasoning && (
              <div className="mt-3 rounded-lg bg-indigo-50/60 px-3 py-2 text-xs text-indigo-900">
                <span className="font-semibold">Gemini Strategy:</span> {d.ai_reasoning}
              </div>
            )}

            {d.error_message && (
              <div className="mt-3 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <span className="font-semibold">Last Error:</span> {d.error_message}
                </div>
              </div>
            )}

            <div className="mt-3">
              {isEditing ? (
                <div className="space-y-3">
                  <input
                    type="text"
                    value={editSubject}
                    onChange={(e) => setEditSubject(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium focus:border-indigo-500 focus:outline-none"
                  />
                  <textarea
                    rows={8}
                    value={editBody}
                    onChange={(e) => setEditBody(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 font-sans text-sm focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              ) : (
                <>
                  <div className="text-sm font-semibold text-slate-900">{d.subject}</div>
                  <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-slate-50 p-3 font-sans text-sm leading-relaxed text-slate-800">
                    {d.text_body}
                  </pre>
                </>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
              <div className="flex gap-2">
                {isEditing ? (
                  <>
                    <button
                      onClick={() => saveEdit(d.id)}
                      disabled={isBusy}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-900"
                    >
                      <Save className="h-3.5 w-3.5" /> Save Changes
                    </button>
                    <button
                      onClick={() => setEditingId(null)}
                      className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    onClick={() => startEdit(d)}
                    disabled={isBusy}
                    className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    Edit Draft
                  </button>
                )}

                {d.approval_status === 'draft' && (
                  <button
                    onClick={() => handleSubmitForApproval(d)}
                    disabled={isBusy}
                    className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100"
                  >
                    Submit for Approval
                  </button>
                )}

                <button
                  onClick={() => handleDelete(d)}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-500 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              </div>

              <div className="flex gap-2">
                {d.approval_status !== 'rejected' && (
                  <button
                    onClick={() => handleReject(d)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
                  >
                    <XCircle className="h-3.5 w-3.5" /> Reject
                  </button>
                )}
                {(d.approval_status === 'pending_approval' ||
                  d.approval_status === 'draft' ||
                  d.approval_status === 'failed') && (
                  <button
                    onClick={() => handleApproveAndSend(d)}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                  >
                    <Send className="h-3.5 w-3.5" />
                    {isBusy ? 'Sending via SMTP...' : 'Approve & Send via SMTP'}
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
};
