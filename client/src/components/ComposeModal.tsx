import React, { useState } from 'react';
import { Sparkles, X, Send } from 'lucide-react';
import { api } from '../lib/api';

interface ComposeModalProps {
  initialTo?: string;
  initialContactName?: string;
  initialOrgName?: string;
  onClose: () => void;
  onCreated: (message: string) => void;
}

export const ComposeModal: React.FC<ComposeModalProps> = ({
  initialTo = '',
  initialContactName = '',
  initialOrgName = '',
  onClose,
  onCreated,
}) => {
  const [mode, setMode] = useState<'ai' | 'manual'>('ai');
  const [toEmail, setToEmail] = useState(initialTo);
  const [ccText, setCcText] = useState('');
  const [contactName, setContactName] = useState(initialContactName);
  const [organizationName, setOrganizationName] = useState(initialOrgName);
  const [subject, setSubject] = useState('');
  const [textBody, setTextBody] = useState('');
  const [aiGoal, setAiGoal] = useState('');
  const [followupDays, setFollowupDays] = useState<string>('5');
  const [saveAsDraftOnly, setSaveAsDraftOnly] = useState(true);
  const [syncToImapDrafts, setSyncToImapDrafts] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const ccEmails = ccText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const parsedDays = followupDays.trim() ? Number(followupDays) : null;

      const { draft } = await api.createDraft({
        toEmail: toEmail.trim(),
        ccEmails,
        contactName: contactName.trim() || undefined,
        organizationName: organizationName.trim() || undefined,
        subject: subject.trim() || undefined,
        textBody: mode === 'manual' ? textBody : undefined,
        useAi: mode === 'ai',
        aiGoal: mode === 'ai' ? aiGoal.trim() : undefined,
        scheduleFollowupDays: parsedDays && parsedDays > 0 ? parsedDays : null,
        submitForApproval: !saveAsDraftOnly,
        syncToImapDrafts,
      });

      onCreated(
        saveAsDraftOnly
          ? `Draft #${draft.id} written and saved in Drafts${syncToImapDrafts ? ' (+ cPanel INBOX.Drafts)' : ''}.`
          : `Draft #${draft.id} created and queued in Pending Approvals for human review before sending.`
      );
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs">
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Compose Outbound Email</h2>
            <p className="text-xs text-slate-500">
              All outbound emails enter Pending Approvals for human verification prior to SMTP delivery.
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-6">
          <div className="flex gap-2 rounded-lg bg-slate-100 p-1">
            <button
              type="button"
              onClick={() => setMode('ai')}
              className={`flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition ${
                mode === 'ai' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Sparkles className="h-4 w-4" />
              Draft with Gemini AI
            </button>
            <button
              type="button"
              onClick={() => setMode('manual')}
              className={`flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition ${
                mode === 'manual' ? 'bg-white text-indigo-700 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Send className="h-4 w-4" />
              Write Manually
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Recipient Email *</label>
              <input
                type="email"
                required
                value={toEmail}
                onChange={(e) => setToEmail(e.target.value)}
                placeholder="director@organization.ca"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">CC (comma-separated)</label>
              <input
                type="text"
                value={ccText}
                onChange={(e) => setCcText(e.target.value)}
                placeholder="optional@organization.ca"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Contact Name</label>
              <input
                type="text"
                value={contactName}
                onChange={(e) => setContactName(e.target.value)}
                placeholder="Jane Smith"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Organization Name</label>
              <input
                type="text"
                value={organizationName}
                onChange={(e) => setOrganizationName(e.target.value)}
                placeholder="Maple Leaf Youth Arts"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Subject {mode === 'ai' ? '(optional — Gemini will propose one)' : '*'}
              </label>
              <input
                type="text"
                required={mode === 'manual'}
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Partnership Opportunity — Canada Kids Festival"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Auto Follow-Up (days)</label>
              <input
                type="number"
                min={1}
                max={90}
                value={followupDays}
                onChange={(e) => setFollowupDays(e.target.value)}
                placeholder="5"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
          </div>

          {mode === 'ai' ? (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">
                Outreach Goal & Key Points for Gemini AI *
              </label>
              <textarea
                required
                rows={4}
                value={aiGoal}
                onChange={(e) => setAiGoal(e.target.value)}
                placeholder="Invite this community organization to host a family workshop booth at Canada Kids Festival, ask about preferred booth size, and propose a 15-minute intro call next week."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-xs font-medium text-slate-700">Message Body *</label>
              <textarea
                required
                rows={6}
                value={textBody}
                onChange={(e) => setTextBody(e.target.value)}
                placeholder="Write your professional message..."
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-indigo-500 focus:outline-none"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-700">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={saveAsDraftOnly}
                onChange={(e) => setSaveAsDraftOnly(e.target.checked)}
                className="rounded border-slate-300"
              />
              Save in Drafts first (instead of Pending Approvals)
            </label>
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={syncToImapDrafts}
                onChange={(e) => setSyncToImapDrafts(e.target.checked)}
                className="rounded border-slate-300"
              />
              Sync copy to cPanel Webmail Drafts (INBOX.Drafts)
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
            >
              {mode === 'ai' ? <Sparkles className="h-4 w-4" /> : <Send className="h-4 w-4" />}
              {loading
                ? 'Generating Draft...'
                : saveAsDraftOnly
                ? 'Write & Save to Drafts'
                : 'Queue for Human Approval'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
