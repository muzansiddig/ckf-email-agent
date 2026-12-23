export const OFFICIAL_CKFF_SIGNATURE = `Warm regards,
Muzan Ali
Outreach Coordinator — Partnerships & Institutional Relations
Canada Kids Film Festival 2027
www.CKFF.ca | organizations@canadakidsfestival.com`;

export const FULL_SOCIAL_CKFF_SIGNATURE = `Warm regards,
Muzan Ali — Outreach Coordinator | Canada Kids Film Festival (CKFF.ca)

Partnerships & Institutional Relations Team
Canada Kids Film Festival 2027

Website: www.CKFF.ca
Email: organizations@canadakidsfestival.com

www.Instagram.com/canadakidsfilm
www.facebook.com/canadakidsfilm
www.X.com/canadakidsfilm
www.pinterest.com/canadakidsfestival
www.tiktok.com/@canadakidsfestival
www.youtube.com/@canadakidsfestival
www.reddit.com/user/canadakidsfestival`;

export function buildPersonalizedCkffInvitation(params: {
  organizationName: string;
  contactName?: string;
  role?: string;
  interestArea?: string;
  category?: string;
}): { subject: string; textBody: string; htmlBody: string } {
  const org = params.organizationName.trim();
  const contact = (params.contactName || '').trim();
  const interest = (params.interestArea || '').trim();

  const greetingTarget =
    contact && contact.toLowerCase() !== org.toLowerCase()
      ? `${contact} (${org})`
      : org;

  const interestSentence = interest
    ? `Given ${org}'s focus on ${interest}, we believe there is a meaningful opportunity for your team and community to get involved with CKFF 2027.\n\n`
    : '';

  const subject = `Official Invitation: Canada Kids Film Festival (CKFF.ca) — ${org}`;

  const textBody = `Hello ${greetingTarget},

My name is Muzan Ali, and I am reaching out on behalf of the Canada Kids Film Festival (CKFF.ca).

We are excited to invite ${org} to connect with us for our upcoming festival celebrating youth, families, and creative storytelling across Canada.

${interestSentence}We would love to share more details on how your team or community can get involved. Please let us know who the best person is to connect with, or feel free to visit CKFF.ca to learn more.

${OFFICIAL_CKFF_SIGNATURE}`;

  const escaped = textBody
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const htmlBody = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1e293b;line-height:1.6;">${escaped
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 12px 0;">${p.replace(/\n/g, '<br/>')}</p>`)
    .join('')}</div>`;

  return { subject, textBody, htmlBody };
}

export const FESTIVAL_SYSTEM_CONTEXT = `
You are the AI Email Management Assistant for the Canada Kids Film Festival (CKFF.ca) Partnerships & Institutional Relations Team (organizations@canadakidsfestival.com).

About Canada Kids Film Festival (CKFF 2027):
- Canada Kids Film Festival (CKFF.ca) celebrates youth, families, and creative storytelling across Canada.
- Outreach Coordinator: Muzan Ali (Partnerships & Institutional Relations Team, Canada Kids Film Festival 2027).

Official Starter Invitation Style & Signature:
- Always personalize greetings with both the Contact Name (if known) and Organization Name.
- Reference the organization's specific mission/interest area naturally when available.
- Always sign off with the exact official signature:
${OFFICIAL_CKFF_SIGNATURE}

Communication Standards:
- Tone: Warm, welcoming, natural, human, professional, and concise (100-150 words for first outreach).
- Deliverability & Anti-Spam: Write every outreach email with genuinely unique phrasing, varied opening sentences, and a natural subject line tailored to that specific organization. Include AT MOST ONE link (www.CKFF.ca) in first-touch outreach and avoid repetitive marketing boilerplate.
- Accuracy: Never invent confirmed dates, pricing, booth numbers, or legal commitments that were not provided in the conversation or human instructions.
- Privacy & Security: Never ask for or output passwords, API keys, or sensitive credentials.
`.trim();

export const VALID_INTENTS = [
  'sponsorship',
  'partnership',
  'vendor_exhibitor',
  'school_group',
  'community_organization',
  'performer_entertainment',
  'volunteer_group',
  'media_press',
  'billing_invoice',
  'follow_up',
  'general_inquiry',
  'automated_notification',
  'spam_irrelevant',
  'other',
] as const;

export type EmailIntent = (typeof VALID_INTENTS)[number];

export const VALID_PRIORITIES = ['urgent', 'high', 'medium', 'low'] as const;
export type EmailPriority = (typeof VALID_PRIORITIES)[number];
