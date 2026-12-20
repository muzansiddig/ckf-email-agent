import React, { useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  X,
  Send,
  FileEdit,
  CheckCircle2,
  AlertCircle,
  Trash2,
  Loader2,
  Wrench,
} from 'lucide-react';
import { api } from '../lib/api';
import { DraftItem } from '../types';

interface ChatAction {
  tool: string;
  ok: boolean;
  summary: string;
  draft?: DraftItem;
  delivery?: { messageId: string; response: string };
}

interface ChatTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  actions?: ChatAction[];
  createdDrafts?: DraftItem[];
}

interface GeminiChatWidgetProps {
  adminName: string;
  onGlobalRefresh: () => void;
  onOpenDraftsTab: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

const STARTER_PROMPTS = [
  'ابحث عن 3 جهات موثقة في الشيت لم نراسلها بعد واكتب لكل منها إيميل مخصص في الدريفت',
  'اعرض لي المسودات الجاهزة حالياً',
  'لخّص الرسائل الواردة في الصندوق',
  'Write a personalized outreach email to Holland Bloorview and save it in Drafts',
];

export const GeminiChatWidget: React.FC<GeminiChatWidgetProps> = ({
  adminName,
  onGlobalRefresh,
  onOpenDraftsTab,
  onNotify,
}) => {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [sendingDraftId, setSendingDraftId] = useState<number | null>(null);
  const [sentDraftIds, setSentDraftIds] = useState<Set<number>>(new Set());
  const [messages, setMessages] = useState<ChatTurn[]>([
    {
      id: 'welcome',
      role: 'assistant',
      content:
        'مرحباً! أنا مساعد Gemini المدمج لإدارة بريد Canada Kids Festival.\nأستطيع البحث في جهات الشيت والتحقق منها، كتابة إيميلات مخصصة وحفظها مباشرة في المسودات (Drafts + cPanel INBOX.Drafts)، وإرسال أي مسودة بموافقتك.\n\nكيف أساعدك الآن؟',
    },
  ]);

  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, open, loading]);

  const sendMessage = async (textOverride?: string) => {
    const text = (textOverride ?? input).trim();
    if (!text || loading) return;

    const userTurn: ChatTurn = { id: `u-${Date.now()}`, role: 'user', content: text };
    const nextMessages = [...messages, userTurn];
    setMessages(nextMessages);
    if (!textOverride) setInput('');
    setLoading(true);

    try {
      const history = nextMessages
        .filter((m) => m.id !== 'welcome')
        .slice(0, -1)
        .map((m) => ({ role: m.role, content: m.content }));

      const res = await api.chatWithGemini({ message: text, history });

      const assistantTurn: ChatTurn = {
        id: `a-${Date.now()}`,
        role: 'assistant',
        content: res.reply,
        actions: res.actions,
        createdDrafts: res.createdDrafts,
      };
      setMessages((prev) => [...prev, assistantTurn]);

      if (res.actions.length > 0 || res.createdDrafts.length > 0) {
        onGlobalRefresh();
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      setMessages((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: 'assistant',
          content: `حدث خطأ أثناء تنفيذ الطلب: ${errMsg}`,
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  const handleQuickApproveAndSend = async (draft: DraftItem) => {
    setSendingDraftId(draft.id);
    try {
      const res = await api.approveAndSendDraft(draft.id, `${adminName} (via Gemini Chat)`);
      setSentDraftIds((prev) => new Set(prev).add(draft.id));
      onNotify(`Sent Draft #${draft.id} via SMTP! Message-ID: ${res.delivery.messageId}`);
      setMessages((prev) => [
        ...prev,
        {
          id: `sent-${Date.now()}`,
          role: 'assistant',
          content: `تمت الموافقة وإرسال المسودة #${draft.id} إلى ${draft.to_email} بنجاح.\nMessage-ID: ${res.delivery.messageId}`,
        },
      ]);
      onGlobalRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSendingDraftId(null);
    }
  };

  const handleReset = () => {
    setMessages([
      {
        id: 'welcome',
        role: 'assistant',
        content:
          'تم بدء محادثة جديدة. أخبرني بأي جهة تريد مراسلتها أو أي مسودة تريد كتابتها أو إرسالها.',
      },
    ]);
  };

  return (
    <div className="fixed bottom-6 right-6 z-50 flex flex-col items-end">
      {open && (
        <div className="mb-3 flex h-[600px] max-h-[calc(100vh-7rem)] w-[430px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
          {/* Header */}
          <div className="flex items-center justify-between bg-gradient-to-r from-indigo-600 via-violet-600 to-purple-600 px-4 py-3.5 text-white">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-white/15 backdrop-blur-xs">
                <Sparkles className="h-5 w-5 text-white" />
              </div>
              <div>
                <div className="flex items-center gap-1.5 text-sm font-bold">
                  <span>Gemini AI Copilot</span>
                  <span className="h-2 w-2 rounded-full bg-emerald-300" />
                </div>
                <div className="text-[11px] text-indigo-100">
                  Write · Save Drafts (+ cPanel) · Send · CRM
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={handleReset}
                title="Clear conversation"
                className="rounded-lg p-1.5 text-indigo-100 hover:bg-white/15 hover:text-white"
              >
                <Trash2 className="h-4 w-4" />
              </button>
              <button
                onClick={() => setOpen(false)}
                title="Minimize"
                className="rounded-lg p-1.5 text-indigo-100 hover:bg-white/15 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
          </div>

          {/* Messages */}
          <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto bg-slate-50 p-4">
            {messages.map((m) => (
              <div
                key={m.id}
                className={`flex flex-col ${m.role === 'user' ? 'items-end' : 'items-start'}`}
              >
                <div
                  dir="auto"
                  className={`max-w-[88%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-xs leading-relaxed shadow-xs ${
                    m.role === 'user'
                      ? 'rounded-br-xs bg-indigo-600 text-white'
                      : 'rounded-bl-xs border border-slate-200 bg-white text-slate-800'
                  }`}
                >
                  {m.content}
                </div>

                {/* Tool actions executed */}
                {m.actions && m.actions.length > 0 && (
                  <div className="mt-1.5 max-w-[92%] space-y-1">
                    {m.actions.map((a, idx) => (
                      <div
                        key={idx}
                        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] ${
                          a.ok
                            ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                            : 'border-rose-200 bg-rose-50 text-rose-800'
                        }`}
                      >
                        {a.ok ? (
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                        )}
                        <span className="truncate">{a.summary}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Interactive Draft Cards with 1-click Approve & Send */}
                {m.createdDrafts && m.createdDrafts.length > 0 && (
                  <div className="mt-2 w-[94%] space-y-2">
                    {m.createdDrafts.map((d) => {
                      const alreadySent = sentDraftIds.has(d.id) || d.approval_status === 'sent';
                      const isSending = sendingDraftId === d.id;
                      return (
                        <div
                          key={d.id}
                          className="rounded-xl border border-indigo-200 bg-white p-3 text-xs shadow-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1 font-bold text-indigo-700">
                              <FileEdit className="h-3.5 w-3.5" /> Draft #{d.id}
                            </span>
                            <span className="truncate text-[11px] text-slate-500">{d.to_email}</span>
                          </div>
                          <div className="mt-1 font-semibold text-slate-900">{d.subject}</div>
                          <div className="mt-1 line-clamp-3 whitespace-pre-wrap rounded bg-slate-50 p-2 text-[11px] text-slate-600">
                            {d.text_body}
                          </div>
                          <div className="mt-2.5 flex items-center justify-end gap-2">
                            <button
                              onClick={() => {
                                onOpenDraftsTab();
                              }}
                              className="rounded-lg border border-slate-300 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                            >
                              Open in Drafts
                            </button>
                            {alreadySent ? (
                              <span className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 px-2.5 py-1 text-[11px] font-semibold text-emerald-800">
                                <CheckCircle2 className="h-3.5 w-3.5" /> Sent
                              </span>
                            ) : (
                              <button
                                disabled={isSending}
                                onClick={() => handleQuickApproveAndSend(d)}
                                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                              >
                                <Send className="h-3 w-3" />
                                {isSending ? 'Sending...' : 'Approve & Send Now'}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}

            {loading && (
              <div className="flex items-center gap-2 text-xs text-indigo-600">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Gemini is thinking & executing tools...</span>
              </div>
            )}

            {/* Quick starters on initial empty chat */}
            {messages.length === 1 && !loading && (
              <div className="pt-2">
                <div className="mb-1.5 flex items-center gap-1 text-[11px] font-semibold text-slate-500">
                  <Wrench className="h-3 w-3" /> أوامر سريعة:
                </div>
                <div className="flex flex-col gap-1.5">
                  {STARTER_PROMPTS.map((p) => (
                    <button
                      key={p}
                      dir="auto"
                      onClick={() => void sendMessage(p)}
                      className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-start text-[11px] text-slate-700 transition hover:border-indigo-300 hover:bg-indigo-50/50"
                    >
                      {p}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Input */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void sendMessage();
            }}
            className="border-t border-slate-200 bg-white p-3"
          >
            <div className="flex items-end gap-2">
              <textarea
                dir="auto"
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void sendMessage();
                  }
                }}
                placeholder="اطلب من Gemini كتابة إيميل، حفظه في الدريفت، أو إرساله..."
                className="flex-1 resize-none rounded-xl border border-slate-300 px-3 py-2 text-xs focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={loading || !input.trim()}
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-xs transition hover:bg-indigo-700 disabled:opacity-50"
                title="Send"
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Floating Circular Launcher Button */}
      <button
        onClick={() => setOpen((prev) => !prev)}
        className="group relative flex h-14 w-14 items-center justify-center rounded-full bg-gradient-to-br from-indigo-600 via-violet-600 to-purple-600 text-white shadow-xl transition hover:scale-105 hover:shadow-2xl focus:outline-none"
        title="Gemini AI Email Assistant"
      >
        {open ? <X className="h-6 w-6" /> : <Sparkles className="h-6 w-6" />}
        {!open && (
          <span className="absolute -top-0.5 -right-0.5 flex h-3.5 w-3.5">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-3.5 w-3.5 rounded-full border-2 border-white bg-emerald-500" />
          </span>
        )}
      </button>
    </div>
  );
};
