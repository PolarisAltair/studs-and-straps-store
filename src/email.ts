// Order confirmation emails (Phase H). Deliberately provider-agnostic --
// plain SMTP via nodemailer rather than one transactional-email vendor's
// own API, so this works with whatever Emil already has or picks later
// (a Gmail app password to start, a real provider's SMTP endpoint once he
// has one) without a second rewrite. Same pattern as ADMIN_KEY/Stripe: all
// configured by env vars on the server, nothing hardcoded or committed.
//
// Unset SMTP_* env vars make this a no-op (sendOrderConfirmationEmail
// resolves with { sent: false, error: 'SMTP not configured' } rather than
// throwing) -- exactly like requireAdminKey's companion pattern elsewhere
// in this app: a half-configured server degrades to "feature quietly does
// nothing" instead of crashing the request that triggered it (a webhook,
// a checkout, an admin mark-paid call). None of those call sites should
// ever fail or stall because mail happens to be down or unset.
import nodemailer from 'nodemailer';

function envOr(name: string, placeholder: string): string {
  return process.env[name] || placeholder;
}

const ORG_NAME = process.env.ORG_NAME || 'Studs & Straps';
const ISSUER_NAME = envOr('INVOICE_ISSUER_NAME', 'Polaris Altair FZE LLC');
const ISSUER_EMAIL = process.env.INVOICE_ISSUER_EMAIL || null;
const AGENT_LINE = envOr(
  'INVOICE_AGENT_LINE',
  `${ISSUER_NAME} is the Authorised Agent for Taurus Tape in the United Arab Emirates.`
);

// Seller/admin copy (Phase H follow-up): nobody at the business got notified
// of a paid order at all until now -- only the customer did. Defaults to the
// same address invoices are issued from (ISSUER_EMAIL) since that's already
// configured and is the obvious inbox for this, but ADMIN_NOTIFICATION_EMAIL
// lets it be pointed somewhere else (a shared orders@ inbox, say) without
// code changes later.
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || ISSUER_EMAIL || '';

const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT) || 587;
// Default secure=true only for the conventional implicit-TLS port (465);
// 587/25 etc. use STARTTLS instead, which nodemailer negotiates on its own
// when secure is false. SMTP_SECURE can still override this explicitly.
const SMTP_SECURE = process.env.SMTP_SECURE != null ? process.env.SMTP_SECURE === 'true' : SMTP_PORT === 465;
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || (ISSUER_EMAIL ? `${ORG_NAME} <${ISSUER_EMAIL}>` : '');

export function emailConfigured(): boolean {
  return !!(SMTP_HOST && SMTP_FROM);
}

let cachedTransporter: ReturnType<typeof nodemailer.createTransport> | null = null;
function getTransporter() {
  if (!emailConfigured()) return null;
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      // Auth is optional -- some local/relay setups (and this app's own
      // local SMTP-catcher test) take mail with no login at all.
      auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
    });
  }
  return cachedTransporter;
}

export type OrderConfirmationItem = { description: string; quantity: number; priceCents: number };

export type OrderConfirmationData = {
  orderId: number;
  customerName: string | null;
  email: string;
  items: OrderConfirmationItem[];
  subtotalCents: number;
  discountCents: number;
  discountLabel: string | null;
  deliveryFeeCents: number;
  serviceChargeCents: number;
  totalCents: number;
  paymentMethod: string;
  invoiceNumber: string | null;
  quoteNumber: string | null;
  notes: string | null;
};

function money(cents: number): string {
  return `AED ${(cents / 100).toFixed(2)}`;
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  card: 'Card',
  bank_transfer: 'Bank transfer',
  cash: 'Cash',
  paypal: 'PayPal',
};

// Pure and easily testable in isolation from the SMTP plumbing -- exported
// so a test (or, if it's ever useful, a future "resend confirmation" admin
// action) can build the exact same content without actually sending mail.
export function buildOrderConfirmationEmail(data: OrderConfirmationData): { subject: string; text: string; html: string } {
  const greetingName = data.customerName ? data.customerName.split(/\s+/)[0] : null;
  const paymentLabel = PAYMENT_METHOD_LABELS[data.paymentMethod] || data.paymentMethod;

  const lines: string[] = [];
  for (const item of data.items) {
    lines.push(`  ${item.quantity} x ${item.description} — ${money(item.priceCents * item.quantity)}`);
  }

  const totalsLines = [`Subtotal: ${money(data.subtotalCents)}`];
  if (data.discountCents > 0) totalsLines.push(`${data.discountLabel || 'Discount'}: -${money(data.discountCents)}`);
  if (data.deliveryFeeCents > 0) totalsLines.push(`Delivery: ${money(data.deliveryFeeCents)}`);
  if (data.serviceChargeCents > 0) totalsLines.push(`Service charge: ${money(data.serviceChargeCents)}`);
  totalsLines.push(`Total: ${money(data.totalCents)}`);

  const subject = `${ORG_NAME} — order confirmation${data.invoiceNumber ? ` (${data.invoiceNumber})` : ` #${data.orderId}`}`;

  const text = [
    `${greetingName ? `Hi ${greetingName},` : 'Hi,'}`,
    '',
    `Thanks for your order${data.invoiceNumber ? `, invoice ${data.invoiceNumber}` : ` (order #${data.orderId})`} — here's a summary.`,
    '',
    'Items:',
    ...lines,
    '',
    ...totalsLines,
    '',
    `Payment method: ${paymentLabel}`,
    data.quoteNumber ? `From quote: ${data.quoteNumber}` : null,
    data.notes ? `Notes: ${data.notes}` : null,
    '',
    'Any questions, just reply to this email.',
    '',
    `${ISSUER_NAME}`,
    AGENT_LINE,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');

  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const itemRows = data.items
    .map(
      (item) =>
        `<tr><td style="padding:4px 8px 4px 0;">${escape(item.description)}</td><td style="padding:4px 8px;text-align:right;">${item.quantity}</td><td style="padding:4px 0;text-align:right;">${money(item.priceCents * item.quantity)}</td></tr>`
    )
    .join('');
  const totalsRows = totalsLines
    .map((l) => {
      const [label, value] = l.includes(': -') ? l.split(': -').map((p, i) => (i === 1 ? `-${p}` : p)) : l.split(': ');
      const isTotal = label === 'Total';
      return `<tr><td style="padding:2px 16px 2px 0;${isTotal ? 'font-weight:bold;border-top:1px solid #ccc;padding-top:6px;' : ''}">${escape(label)}</td><td style="padding:2px 0;text-align:right;${isTotal ? 'font-weight:bold;border-top:1px solid #ccc;padding-top:6px;' : ''}">${escape(value)}</td></tr>`;
    })
    .join('');

  const html = `
    <div style="font-family: system-ui, sans-serif; color: #1F1F21; max-width: 520px;">
      <p>${greetingName ? `Hi ${escape(greetingName)},` : 'Hi,'}</p>
      <p>Thanks for your order${data.invoiceNumber ? `, invoice <strong>${escape(data.invoiceNumber)}</strong>` : ` (order #${data.orderId})`} — here's a summary.</p>
      <table style="border-collapse:collapse;width:100%;margin:12px 0;">
        <thead><tr style="text-align:left;color:#666;font-size:12px;"><th>Item</th><th style="text-align:right;">Qty</th><th style="text-align:right;">Amount</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      <table style="border-collapse:collapse;margin:0 0 16px;">${totalsRows}</table>
      <p style="font-size:14px;color:#444;">
        Payment method: ${escape(paymentLabel)}<br/>
        ${data.quoteNumber ? `From quote: ${escape(data.quoteNumber)}<br/>` : ''}
        ${data.notes ? `Notes: ${escape(data.notes)}<br/>` : ''}
      </p>
      <p>Any questions, just reply to this email.</p>
      <p style="font-size:12px;color:#888;margin-top:24px;">${escape(ISSUER_NAME)}<br/>${escape(AGENT_LINE)}</p>
    </div>
  `;

  return { subject, text, html };
}

export async function sendOrderConfirmationEmail(data: OrderConfirmationData): Promise<{ sent: boolean; error?: string }> {
  const transporter = getTransporter();
  if (!transporter) return { sent: false, error: 'SMTP not configured' };
  if (!data.email) return { sent: false, error: 'Order has no email address' };

  const { subject, text, html } = buildOrderConfirmationEmail(data);
  try {
    await transporter.sendMail({ from: SMTP_FROM, to: data.email, subject, text, html });
    return { sent: true };
  } catch (err) {
    return { sent: false, error: (err as Error).message };
  }
}

// Plain, internal-facing notification to the business itself -- not a
// restyled version of the customer email. The customer copy is addressed to
// them and never states their own email back to them; this one exists
// specifically so whoever reads info@ knows who placed the order and how to
// reach them, so the customer's name/email/phone are the first things in it.
export function buildAdminOrderNotificationEmail(data: OrderConfirmationData): { subject: string; text: string; html: string } {
  const paymentLabel = PAYMENT_METHOD_LABELS[data.paymentMethod] || data.paymentMethod;

  const lines: string[] = [];
  for (const item of data.items) {
    lines.push(`  ${item.quantity} x ${item.description} — ${money(item.priceCents * item.quantity)}`);
  }

  const totalsLines = [`Subtotal: ${money(data.subtotalCents)}`];
  if (data.discountCents > 0) totalsLines.push(`${data.discountLabel || 'Discount'}: -${money(data.discountCents)}`);
  if (data.deliveryFeeCents > 0) totalsLines.push(`Delivery: ${money(data.deliveryFeeCents)}`);
  if (data.serviceChargeCents > 0) totalsLines.push(`Service charge: ${money(data.serviceChargeCents)}`);
  totalsLines.push(`Total: ${money(data.totalCents)}`);

  const subject = `New order${data.invoiceNumber ? ` (${data.invoiceNumber})` : ` #${data.orderId}`} — ${money(data.totalCents)}, ${paymentLabel}`;

  const text = [
    `New paid order #${data.orderId}${data.invoiceNumber ? ` (invoice ${data.invoiceNumber})` : ''}.`,
    '',
    `Customer: ${data.customerName || '(no name given)'}`,
    `Email: ${data.email || '(none on file)'}`,
    '',
    'Items:',
    ...lines,
    '',
    ...totalsLines,
    '',
    `Payment method: ${paymentLabel}`,
    data.quoteNumber ? `From quote: ${data.quoteNumber}` : null,
    data.notes ? `Notes: ${data.notes}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');

  const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const itemRows = data.items
    .map(
      (item) =>
        `<tr><td style="padding:4px 8px 4px 0;">${escape(item.description)}</td><td style="padding:4px 8px;text-align:right;">${item.quantity}</td><td style="padding:4px 0;text-align:right;">${money(item.priceCents * item.quantity)}</td></tr>`
    )
    .join('');
  const totalsRows = totalsLines
    .map((l) => {
      const [label, value] = l.includes(': -') ? l.split(': -').map((p, i) => (i === 1 ? `-${p}` : p)) : l.split(': ');
      const isTotal = label === 'Total';
      return `<tr><td style="padding:2px 16px 2px 0;${isTotal ? 'font-weight:bold;border-top:1px solid #ccc;padding-top:6px;' : ''}">${escape(label)}</td><td style="padding:2px 0;text-align:right;${isTotal ? 'font-weight:bold;border-top:1px solid #ccc;padding-top:6px;' : ''}">${escape(value)}</td></tr>`;
    })
    .join('');

  const html = `
    <div style="font-family: system-ui, sans-serif; color: #1F1F21; max-width: 520px;">
      <p><strong>New paid order #${data.orderId}${data.invoiceNumber ? ` (invoice ${escape(data.invoiceNumber)})` : ''}</strong></p>
      <p style="font-size:14px;color:#444;">
        Customer: ${escape(data.customerName || '(no name given)')}<br/>
        Email: ${data.email ? escape(data.email) : '(none on file)'}
      </p>
      <table style="border-collapse:collapse;width:100%;margin:12px 0;">
        <thead><tr style="text-align:left;color:#666;font-size:12px;"><th>Item</th><th style="text-align:right;">Qty</th><th style="text-align:right;">Amount</th></tr></thead>
        <tbody>${itemRows}</tbody>
      </table>
      <table style="border-collapse:collapse;margin:0 0 16px;">${totalsRows}</table>
      <p style="font-size:14px;color:#444;">
        Payment method: ${escape(paymentLabel)}<br/>
        ${data.quoteNumber ? `From quote: ${escape(data.quoteNumber)}<br/>` : ''}
        ${data.notes ? `Notes: ${escape(data.notes)}<br/>` : ''}
      </p>
    </div>
  `;

  return { subject, text, html };
}

export async function sendAdminOrderNotificationEmail(data: OrderConfirmationData): Promise<{ sent: boolean; error?: string }> {
  const transporter = getTransporter();
  if (!transporter) return { sent: false, error: 'SMTP not configured' };
  if (!ADMIN_NOTIFICATION_EMAIL) return { sent: false, error: 'Admin notification email not configured' };

  const { subject, text, html } = buildAdminOrderNotificationEmail(data);
  try {
    await transporter.sendMail({ from: SMTP_FROM, to: ADMIN_NOTIFICATION_EMAIL, subject, text, html });
    return { sent: true };
  } catch (err) {
    return { sent: false, error: (err as Error).message };
  }
}
