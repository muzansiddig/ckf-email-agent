import React, { useEffect, useState } from 'react';
import { X, Sparkles, Clock, Mail, Building2, User, Code } from 'lucide-react';
import { api } from '../lib/api';
import { ThreadDetailResponse } from '../types';

interface ThreadDrawerProps {
  threadId: number;
  onClose: () => void;
  onDraftCreated: (msg: string) => void;
}

export const ThreadDrawer: React.FC<ThreadDrawerProps> = ({ threadId, onClose, onDraftCreated }) => {
  const [detail, setDetail] = useState<ThreadDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [aiInstructions, setAiInstructions] = useState('');
  const [generating, setGenerating] = useState(false);
  const [followupReason, setFollowupReason] = useState('');
  const [followupDays, setFollowupDays] = useState('3');
  const [showHeadersFor, setShowHeadersFor] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const data = await api.getThreadDetail(threadId);
      setDetail(data);
      if (data.thread.unread_count > 0) {
        void api.markThreadRead(threadId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [threadId]);

  const handleGenerateReply = async () => {
    setGenerating(true);
    setError(null);
    try {
      const { draft } = await api.generateAiReply(threadId, aiInstructions.trim() || undefined);
      setAiInstructions('');
      onDraftCreated(`AI reply draft #${draft.id} created and sent to Pending Approvals.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  };

  const handleScheduleFollowup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!followupReason.trim()) return;
    try {
      const dueAt = new Date(Date.now() + Number(followupDays || 3) * 86400 * 1000).toISOString();
      await api.createFollowUp(threadId, dueAt, followupReason.trim());
      setFollowupReason('');
      onDraftCreated('Follow-up scheduled on this thread.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-3xl flex-col bg-white shadow-2xl">
        <div className="flex items-start justify-between border-b border-slate-200 px-6 py-4">
          <div className="pr-4">
            <h2 className="text-lg font-semibold text-slate-900">
              {detail?.thread.subject || 'Loading conversation...'}
            </h2>
            {detail && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 font-medium text-indigo-700">
                  {detail.thread.intent}
                </span>
                <span className="rounded-full bg-amber-50 px-2.5 py-0.5 font-medium text-amber-700">
                  Priority: {detail.thread.priority}
                </span>
                <span className="rounded-full bg-slate-100 px-2.5 py-0.5 font-medium text-slate-700">
                  Status: {detail.thread.status}
                </span>
                {detail.organization && (
                  <span className="inline-flex items-center gap-1 text-slate-600">
                    <Building2 className="h-3.5 w-3.5" /> {detail.organization.name}
                  </span>
                )}
                {detail.contact && (
                  <span className="inline-flex items-center gap-1 text-slate-600">
                    <User className="h-3.5 w-3.5" /> {detail.contact.name} ({detail.contact.email})
                  </span>
                )}
              </div>
            )}
          </div>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-6">
          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-700">{error}</div>
          )}

          {loading ? (
            <div className="py-12 text-center text-sm text-slate-500">Loading thread history...</div>
          ) : detail ? (
            <>
              {detail.thread.required_action && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 p-4">
                  <div className="text-xs font-semibold uppercase tracking-wide text-indigo-700">
                    Gemini Intelligence Summary & Required Action
                  </div>
                  <p className="mt-1 text-sm font-medium text-slate-900">{detail.thread.required_action}</p>
                  {detail.thread.summary && <p className="mt-1 text-xs text-slate-600">{detail.thread.summary}</p>}
                </div>
              )}

              <div className="space-y-4">
                {detail.messages.map((m) => (
                  <div
                    key={m.id}
                    className={`rounded-xl border p-4 ${
                      m.direction === 'outbound'
                        ? 'ml-6 border-emerald-200 bg-emerald-50/40'
                        : 'mr-6 border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
                      <div className="flex items-center gap-2 text-xs">
                        <Mail className="h-3.5 w-3.5 text-slate-400" />
                        <span className="font-semibold text-slate-900">
                          {m.from_name ? `${m.from_name} <${m.from_email}>` : m.from_email}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                            m.direction === 'outbound'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-sky-100 text-sky-700'
                          }`}
                        >
                          {m.direction}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-xs text-slate-500">
                        <span>{new Date(m.received_at || m.sent_at || m.created_at).toLocaleString()}</span>
                        <button
                          onClick={() => setShowHeadersFor(showHeadersFor === m.id ? null : m.id)}
                          className="inline-flex items-center gap-1 rounded border border-slate-200 px-1.5 py-0.5 text-[11px] hover:bg-slate-50"
                        >
                          <Code className="h-3 w-3" /> Headers
                        </button>
                      </div>
                    </div>

                    {showHeadersFor === m.id && (
                      <div className="mt-2 rounded-lg bg-slate-900 p-3 font-mono text-[11px] text-slate-200">
                        <div>Message-ID: {m.message_id_header || '(none)'}</div>
                        <div>In-Reply-To: {m.in_reply_to || '(none)'}</div>
                        <div>References: {m.references_header || '(none)'}</div>
                        <div>Delivery Status: {m.delivery_status}</div>
                      </div>
                    )}

                    <pre className="mt-3 whitespace-pre-wrap font-sans text-sm leading-relaxed text-slate-800">
                      {m.text_body || '(Empty plain-text body)'}
                    </pre>
                  </div>
                ))}
              </div>

              {/* Generate AI Reply Box */}
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Sparkles className="h-4 w-4 text-indigo-600" />
                  Generate Personalized Gemini Reply (Queued for Human Approval)
                </h3>
                <textarea
                  rows={2}
                  value={aiInstructions}
                  onChange={(e) => setAiInstructions(e.target.value)}
                  placeholder="Optional guidance for Gemini (e.g., offer Gold sponsorship tier, suggest Tuesday 2 PM call)..."
                  className="mt-2 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                />
                <div className="mt-2 flex justify-end">
                  <button
                    onClick={handleGenerateReply}
                    disabled={generating}
                    className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
                  >
                    <Sparkles className="h-4 w-4" />
                    {generating ? 'Drafting with Gemini...' : 'Generate AI Reply Draft'}
                  </button>
                </div>
              </div>

              {/* Schedule Follow-up Box */}
              <form onSubmit={handleScheduleFollowup} className="rounded-xl border border-slate-200 bg-white p-4">
                <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
                  <Clock className="h-4 w-4 text-amber-600" />
                  Schedule Follow-Up Reminder
                </h3>
                <div className="mt-2 flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    required
                    value={followupReason}
                    onChange={(e) => setFollowupReason(e.target.value)}
                    placeholder="Reason (e.g., Check if sponsorship packet was reviewed)"
                    className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
                  />
                  <input
                    type="number"
                    min={1}
                    max={90}
                    value={followupDays}
                    onChange={(e) => setFollowupDays(e.target.value)}
                    className="w-24 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    title="Days from now"
                  />
                  <button
                    type="submit"
                    className="rounded-lg bg-amber-600 px-4 py-2 text-sm font-medium text-white hover:bg-amber-700"
                  >
                    Schedule
                  </button>
                </div>
              </form>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
};
