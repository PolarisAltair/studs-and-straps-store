import PDFDocument from 'pdfkit';
import type { Response } from 'express';

// Business/bank details that belong on a real invoice PDF going out to real
// customers. These are never fabricated or hardcoded here -- they're read
// from the environment (see .env.example) so the actual values live only on
// Emil's own server/.env, the same place STRIPE_SECRET_KEY etc. already
// live, not committed to the repo. A field left unset renders as a visible
// placeholder rather than silently blank, so a half-configured server is
// obvious on the PDF itself rather than quietly wrong. Phone is the one
// exception -- the real invoice this layout is modeled on doesn't carry
// one, so it's simply omitted when unset rather than forced.
function envOr(name: string, placeholder: string): string {
  return process.env[name] || placeholder;
}

const ISSUER = {
  name: envOr('INVOICE_ISSUER_NAME', 'Polaris Altair FZE LLC'),
  address: envOr('INVOICE_ISSUER_ADDRESS', '[Set INVOICE_ISSUER_ADDRESS in .env]'),
  phone: process.env.INVOICE_ISSUER_PHONE || null,
  email: envOr('INVOICE_ISSUER_EMAIL', '[Set INVOICE_ISSUER_EMAIL in .env]'),
  agentLine: envOr(
    'INVOICE_AGENT_LINE',
    `${envOr('INVOICE_ISSUER_NAME', 'Polaris Altair FZE LLC')} is the Authorised Agent for Taurus Tape in the United Arab Emirates.`
  ),
};

const BANK = {
  accountHolder: envOr('INVOICE_BANK_ACCOUNT_NAME', '[Set INVOICE_BANK_ACCOUNT_NAME in .env]'),
  iban: envOr('INVOICE_BANK_IBAN', '[Set INVOICE_BANK_IBAN in .env]'),
  bic: envOr('INVOICE_BANK_SWIFT', '[Set INVOICE_BANK_SWIFT in .env]'),
  address: envOr('INVOICE_BANK_ADDRESS', '[Set INVOICE_BANK_ADDRESS in .env]'),
};

const NAVY = '#1E293B';
const GRAY = '#6B7280';
const LIGHT_BG = '#F3F4F6';
const GREEN = '#16A34A';
const AMBER = '#D97706';
const RED = '#B91C1C';

const PAGE_LEFT = 50;
const PAGE_RIGHT = 545;
const CONTENT_WIDTH = PAGE_RIGHT - PAGE_LEFT;

export type InvoiceItem = { description: string; quantity: number; price_cents: number };

export type InvoiceData = {
  invoiceNumber: string;
  issuedDate: string; // YYYY-MM-DD or a datetime string; only the date part is shown
  void: boolean;
  voidReason: string | null;
  order: {
    status: string; // 'pending' | 'paid'
    customerName: string | null;
    customerAddress: string | null;
    customerPhone: string | null;
    email: string | null;
    paymentMethod: string;
    subtotalCents: number;
    discountCents: number;
    discountSource: string | null;
    discountLabel: string | null; // e.g. "Discount (15%)" when known, else a generic "Discount"
    deliveryFeeCents: number;
    serviceChargeCents: number; // 10% pitch-side service charge (Phase D) -- 0 for every non-pitch-side order
    totalCents: number;
    notes: string | null;
    quoteNumber: string | null;
    deliveredAt: string | null;
    paidAt: string | null;
    paymentReference: string | null;
  };
  items: InvoiceItem[];
  // Rule 15a: "the invoice PDF can carry a 'PAY ONLINE' box linking to...
  // checkout, above the bank-transfer details." Only ever set by the caller
  // for an unpaid, non-void invoice -- see GET /api/orders/:orderId/pay in
  // server.ts for what this URL actually does (creates a fresh Stripe
  // Checkout session for the order's current balance and redirects to it).
  payOnlineUrl?: string | null;
};

function money(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Mirrors finance/invoice-numbering-system.md rules 8 and 10: which status
// badge/colour an invoice carries depends only on whether the order is paid
// and/or delivered -- there's no separately-tracked invoice status, so this
// always reflects the order's current, real state rather than a stale
// snapshot.
function statusInfo(
  order: InvoiceData['order'],
  isVoid: boolean
): { badge: string; color: string; statusLine: string } {
  if (isVoid) return { badge: 'VOID', color: RED, statusLine: 'Voided' };
  if (order.status === 'paid' && order.deliveredAt) {
    return { badge: 'PAID & DELIVERED', color: GREEN, statusLine: `Paid ${order.paidAt?.slice(0, 10) ?? ''}` };
  }
  if (order.status === 'paid') {
    return { badge: 'PAID', color: GREEN, statusLine: `Paid ${order.paidAt?.slice(0, 10) ?? ''}` };
  }
  if (order.deliveredAt) {
    return { badge: 'DELIVERED · PAYMENT PENDING', color: AMBER, statusLine: 'Payment pending' };
  }
  return { badge: 'PAYMENT DUE', color: AMBER, statusLine: 'Due on receipt' };
}

// Streams the invoice PDF straight to the HTTP response (pdfkit's
// PDFDocument is itself a readable stream). Always renders from live data
// passed in by the caller -- there's no cached/stored PDF, so regenerating
// after e.g. marking an order paid immediately reflects it.
export function renderInvoicePdf(res: Response, data: InvoiceData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${data.invoiceNumber}.pdf"`);
  doc.pipe(res);

  const { order } = data;
  const { badge, color, statusLine } = statusInfo(order, data.void);
  const paid = order.status === 'paid';

  // --- Header: company name + INVOICE title on one line ---
  doc.font('Helvetica-Bold').fontSize(18).fillColor(NAVY).text(ISSUER.name, PAGE_LEFT, 50);
  doc.font('Helvetica-Bold').fontSize(26).fillColor(NAVY).text('INVOICE', PAGE_LEFT, 46, { width: CONTENT_WIDTH, align: 'right' });

  // --- Address/email (left) and status badge (right), same row ---
  const subY = 72;
  doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(ISSUER.address, PAGE_LEFT, subY, { width: 300 });
  if (ISSUER.phone) doc.text(ISSUER.phone, PAGE_LEFT, doc.y);
  doc.text(ISSUER.email, PAGE_LEFT, doc.y);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(color).text(badge, PAGE_LEFT, subY, { width: CONTENT_WIDTH, align: 'right' });
  doc.fillColor('#000000');

  // --- Divider ---
  const dividerY = 110;
  doc.moveTo(PAGE_LEFT, dividerY).lineTo(PAGE_RIGHT, dividerY).strokeColor('#D1D5DB').stroke();

  // --- Bill to (left) / metadata table (right) ---
  const billY = dividerY + 18;
  doc.font('Helvetica').fontSize(8).fillColor(GRAY).text('BILL TO', PAGE_LEFT, billY);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(order.customerName || '(no customer name on file)', PAGE_LEFT, billY + 12);
  let leftY = billY + 26;
  doc.font('Helvetica').fontSize(9).fillColor(GRAY);
  if (order.customerAddress) {
    doc.text(order.customerAddress, PAGE_LEFT, leftY, { width: 280 });
    leftY = doc.y;
  }
  if (order.customerPhone) {
    doc.text(order.customerPhone, PAGE_LEFT, leftY);
    leftY = doc.y;
  }
  if (order.email) {
    doc.text(order.email, PAGE_LEFT, leftY);
    leftY = doc.y;
  }
  if (order.quoteNumber) {
    doc.text(`From quote: ${order.quoteNumber}`, PAGE_LEFT, leftY);
    leftY = doc.y;
  }

  const metaLabelX = 350;
  const metaValueW = PAGE_RIGHT - metaLabelX;
  doc.font('Helvetica').fontSize(8).fillColor(GRAY).text('Invoice No.', metaLabelX, billY, { width: metaValueW, align: 'left' });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(data.invoiceNumber, metaLabelX, billY, { width: metaValueW, align: 'right' });

  const metaRow = (y: number, label: string, value: string) => {
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(label, metaLabelX, y, { width: 100 });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000000').text(value, metaLabelX, y, { width: metaValueW, align: 'right' });
  };
  metaRow(billY + 16, 'Invoice Date', data.issuedDate.slice(0, 10));
  metaRow(billY + 30, 'Status', statusLine);
  metaRow(billY + 44, 'Currency', 'AED');
  const rightY = billY + 44 + 14;

  // --- Line items table ---
  let y = Math.max(leftY, rightY) + 20;
  const col = { desc: PAGE_LEFT + 8, qty: 350, price: 400, total: 470 };

  doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, 20).fill(NAVY);
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#FFFFFF');
  doc.text('Description', col.desc, y + 6);
  doc.text('Qty', col.qty, y + 6, { width: 40, align: 'right' });
  doc.text('Unit Price', col.price, y + 6, { width: 60, align: 'right' });
  doc.text('Amount', col.total, y + 6, { width: 75, align: 'right' });
  y += 20;
  doc.fillColor('#000000');

  for (const item of data.items) {
    const lineTotal = item.quantity * item.price_cents;
    const rowHeight = 20;
    doc.font('Helvetica').fontSize(9);
    doc.text(item.description, col.desc, y + 6, { width: 290 });
    doc.text(String(item.quantity), col.qty, y + 6, { width: 40, align: 'right' });
    doc.text(money(item.price_cents), col.price, y + 6, { width: 60, align: 'right' });
    doc.text(money(lineTotal), col.total, y + 6, { width: 75, align: 'right' });
    doc.moveTo(PAGE_LEFT, y + rowHeight).lineTo(PAGE_RIGHT, y + rowHeight).strokeColor('#E5E7EB').stroke();
    y += rowHeight;
  }
  y += 14;

  // --- Totals (right-aligned) ---
  const totalsLabelX = 350;
  // Label width is 160, not the metadata table's 100 -- long labels here
  // ("Pitch-side service charge", "Discount (Taurus-approved)") wrapped to a
  // second line at 100 and silently overlapped the row below it, since y
  // only ever advances by a fixed single-line 15. 160 comfortably fits every
  // label this invoice actually uses (the longest is ~111pt wide at this
  // font/size) without crowding the right-aligned value, which stays short.
  const totalsRow = (label: string, value: string, bold = false) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(9).fillColor('#000000');
    doc.text(label, totalsLabelX, y, { width: 160 });
    doc.text(value, totalsLabelX, y, { width: metaValueW, align: 'right' });
    y += 15;
  };
  totalsRow('Subtotal', money(order.subtotalCents));
  if (order.discountCents > 0) {
    totalsRow(order.discountLabel || 'Discount', `-${money(order.discountCents)}`);
  }
  if (order.deliveryFeeCents > 0) {
    totalsRow('Delivery', money(order.deliveryFeeCents));
  }
  if (order.serviceChargeCents > 0) {
    totalsRow('Pitch-side service charge', money(order.serviceChargeCents));
  }
  doc.font('Helvetica').fontSize(8).fillColor(GRAY);
  doc.text('VAT', totalsLabelX, y, { width: 100 });
  doc.text('Not applicable', totalsLabelX, y, { width: metaValueW, align: 'right' });
  y += 16;
  doc.fillColor('#000000');
  totalsRow('Invoice Total (AED)', money(order.totalCents), true);
  totalsRow('Balance Due (AED)', paid ? money(0) : money(order.totalCents), true);
  y += 10;

  // --- PAY ONLINE box (rule 15a), above the bank-transfer details, only for
  // an unpaid, non-void invoice with a link actually supplied ---
  if (!paid && !data.void && data.payOnlineUrl) {
    const payBoxHeight = 36;
    doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, payBoxHeight).fill(GREEN);
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#FFFFFF').text('PAY ONLINE', PAGE_LEFT + 12, y + 8);
    doc
      .font('Helvetica').fontSize(9).fillColor('#FFFFFF')
      .text(data.payOnlineUrl, PAGE_LEFT + 12, y + 22, { width: CONTENT_WIDTH - 24, link: data.payOnlineUrl, underline: true });
    y += payBoxHeight + 14;
    doc.fillColor('#000000');
  }

  // --- Payment details / payment received panel ---
  const panelTop = y;
  const panelRows: [string, string][] = paid
    ? [
        ['Amount received', `AED ${money(order.totalCents)}`],
        ['Date', order.paidAt?.slice(0, 10) ?? '—'],
        ['Method', order.paymentMethod],
        ...(order.paymentReference ? ([['Reference', order.paymentReference]] as [string, string][]) : []),
      ]
    : [
        ['Account holder', BANK.accountHolder],
        ['IBAN', BANK.iban],
        ['BIC', BANK.bic],
        ['Bank address', BANK.address],
        ['Reference', data.invoiceNumber],
        ...(order.deliveredAt ? ([['Delivery', `Completed ${order.deliveredAt.slice(0, 10)}`]] as [string, string][]) : []),
      ];

  const panelHeight = 14 + panelRows.length * 16 + 10;
  doc.rect(PAGE_LEFT, panelTop, CONTENT_WIDTH, panelHeight).fill(LIGHT_BG);
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#000000').text(
    paid ? 'PAYMENT RECEIVED' : 'PAYMENT DETAILS',
    PAGE_LEFT + 10,
    panelTop + 10
  );
  let panelY = panelTop + 26;
  for (const [label, value] of panelRows) {
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(label, PAGE_LEFT + 10, panelY, { width: 140 });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000000').text(value, PAGE_LEFT + 160, panelY, { width: CONTENT_WIDTH - 170 });
    panelY += 16;
  }
  y = panelTop + panelHeight + 20;

  if (order.paymentMethod === 'paypal' && !paid) {
    doc.font('Helvetica').fontSize(8).fillColor(GRAY).text(
      'PayPal charges USD 15 per transfer — bank transfer or card preferred.',
      PAGE_LEFT,
      y,
      { width: CONTENT_WIDTH }
    );
    y = doc.y + 10;
  }

  if (order.notes) {
    doc.font('Helvetica-Oblique').fontSize(8).fillColor(GRAY).text(order.notes, PAGE_LEFT, y, { width: CONTENT_WIDTH });
    y = doc.y + 10;
  }
  if (data.void && data.voidReason) {
    doc.font('Helvetica-Oblique').fontSize(8).fillColor(RED).text(`Void reason: ${data.voidReason}`, PAGE_LEFT, y, { width: CONTENT_WIDTH });
    y = doc.y + 10;
  }

  doc.font('Helvetica-Bold').fontSize(9).fillColor(NAVY).text(ISSUER.agentLine, PAGE_LEFT, 770, { width: CONTENT_WIDTH, align: 'center' });

  doc.end();
}
