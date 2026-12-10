import PDFDocument from 'pdfkit';
import type { Response } from 'express';

// Business/bank details that belong on a real invoice PDF going out to real
// customers. These are never fabricated or hardcoded here -- they're read
// from the environment (see .env.example) so the actual values live only on
// Emil's own server/.env, the same place STRIPE_SECRET_KEY etc. already
// live, not committed to the repo. A field left unset renders as a visible
// placeholder rather than silently blank, so a half-configured server is
// obvious on the PDF itself rather than quietly wrong.
function envOr(name: string, placeholder: string): string {
  return process.env[name] || placeholder;
}

const ISSUER = {
  name: envOr('INVOICE_ISSUER_NAME', 'Polaris Altair FZE LLC'),
  address: envOr('INVOICE_ISSUER_ADDRESS', '[Set INVOICE_ISSUER_ADDRESS in .env]'),
  phone: envOr('INVOICE_ISSUER_PHONE', '[Set INVOICE_ISSUER_PHONE in .env]'),
  email: envOr('INVOICE_ISSUER_EMAIL', '[Set INVOICE_ISSUER_EMAIL in .env]'),
  agentLine: envOr('INVOICE_AGENT_LINE', 'Authorised Agent for Taurus Tape in the UAE'),
};

const BANK = {
  accountName: envOr('INVOICE_BANK_ACCOUNT_NAME', '[Set INVOICE_BANK_ACCOUNT_NAME in .env]'),
  bankName: envOr('INVOICE_BANK_NAME', '[Set INVOICE_BANK_NAME in .env]'),
  iban: envOr('INVOICE_BANK_IBAN', '[Set INVOICE_BANK_IBAN in .env]'),
  accountNumber: envOr('INVOICE_BANK_ACCOUNT_NUMBER', '[Set INVOICE_BANK_ACCOUNT_NUMBER in .env]'),
  swift: envOr('INVOICE_BANK_SWIFT', '[Set INVOICE_BANK_SWIFT in .env]'),
};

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
    deliveryFeeCents: number;
    totalCents: number;
    notes: string | null;
    quoteNumber: string | null;
    deliveredAt: string | null;
    paidAt: string | null;
    paymentReference: string | null;
  };
  items: InvoiceItem[];
};

function money(cents: number): string {
  return `AED ${(cents / 100).toFixed(2)}`;
}

// Mirrors finance/invoice-numbering-system.md rules 8 and 10: which status
// mark an invoice carries depends only on whether the order is paid and/or
// delivered -- there's no separately-tracked invoice status, so this always
// reflects the order's current, real state rather than a stale snapshot.
function statusMark(order: InvoiceData['order'], isVoid: boolean): { mark: string; line: string } {
  if (isVoid) return { mark: 'VOID', line: 'This invoice has been voided.' };
  if (order.status === 'paid' && order.deliveredAt) {
    return { mark: 'PAID & DELIVERED', line: `Paid ${order.paidAt?.slice(0, 10) ?? ''}` };
  }
  if (order.status === 'paid') {
    return { mark: 'PAID', line: `Paid ${order.paidAt?.slice(0, 10) ?? ''}` };
  }
  if (order.deliveredAt) {
    return { mark: 'DELIVERED · PAYMENT PENDING', line: 'Status: Payment pending' };
  }
  return { mark: 'PAYMENT DUE', line: 'Status: Due on receipt' };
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
  const { mark, line } = statusMark(order, data.void);

  // --- Header ---
  doc.fontSize(16).text(ISSUER.name, { continued: false });
  doc.fontSize(9).text(ISSUER.address);
  doc.text(`${ISSUER.phone} · ${ISSUER.email}`);
  doc.moveDown(1.5);

  doc.fontSize(20).text('INVOICE', 50, doc.y, { continued: true });
  doc.fontSize(20).text(`  ${data.invoiceNumber}`, { align: 'left' });
  doc.fontSize(10).text(`Invoice date: ${data.issuedDate.slice(0, 10)}`);
  if (order.quoteNumber) doc.text(`From quote: ${order.quoteNumber}`);
  doc.moveDown(1);

  // --- Status banner ---
  doc.fontSize(13).fillColor(data.void ? '#b91c1c' : '#111827').text(mark);
  doc.fontSize(10).fillColor('#374151').text(line);
  doc.fillColor('#000000');
  doc.moveDown(1);

  // --- Bill to ---
  doc.fontSize(11).text('Bill to', { underline: true });
  doc.fontSize(10).text(order.customerName || '(no customer name on file)');
  if (order.customerAddress) doc.text(order.customerAddress);
  if (order.customerPhone) doc.text(order.customerPhone);
  if (order.email) doc.text(order.email);
  doc.moveDown(1);

  // --- Line items table ---
  const tableTop = doc.y;
  const col = { desc: 50, qty: 330, price: 390, total: 470 };
  doc.fontSize(10).font('Helvetica-Bold');
  doc.text('Description', col.desc, tableTop);
  doc.text('Qty', col.qty, tableTop, { width: 50, align: 'right' });
  doc.text('Price', col.price, tableTop, { width: 70, align: 'right' });
  doc.text('Total', col.total, tableTop, { width: 80, align: 'right' });
  doc.font('Helvetica');
  doc.moveDown(0.5);
  doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor('#cccccc').stroke();
  doc.moveDown(0.3);

  for (const item of data.items) {
    const y = doc.y;
    const lineTotal = item.quantity * item.price_cents;
    doc.fontSize(9).text(item.description, col.desc, y, { width: 270 });
    doc.text(String(item.quantity), col.qty, y, { width: 50, align: 'right' });
    doc.text(money(item.price_cents), col.price, y, { width: 70, align: 'right' });
    doc.text(money(lineTotal), col.total, y, { width: 80, align: 'right' });
    doc.moveDown(0.6);
  }

  doc.moveTo(50, doc.y).lineTo(550, doc.y).strokeColor('#cccccc').stroke();
  doc.moveDown(0.5);

  // --- Totals ---
  const totalsX = 390;
  // Tracked by hand rather than relying on doc.y/doc.x auto-advance across
  // two side-by-side text() calls per row -- pdfkit's cursor state after an
  // explicit-x call isn't reliable enough to chain onto, and left doc.x
  // sitting mid-page for everything that followed (payment box, notes,
  // footer all inheriting a narrow wrap width from the last totals column).
  let totalsY = doc.y;
  const row = (label: string, value: string, bold = false) => {
    if (bold) doc.font('Helvetica-Bold');
    doc.fontSize(10).text(label, totalsX, totalsY, { width: 80 });
    doc.fontSize(10).text(value, totalsX + 80, totalsY, { width: 80, align: 'right' });
    if (bold) doc.font('Helvetica');
    totalsY += 15;
  };
  row('Subtotal', money(order.subtotalCents));
  if (order.discountCents > 0) {
    const label = order.discountSource === 'taurus_approved' ? 'Discount (Taurus-approved)' : 'Discount';
    row(label, `-${money(order.discountCents)}`);
  }
  row('Delivery', money(order.deliveryFeeCents));
  doc.fontSize(8).fillColor('#6b7280').text('VAT: Not applicable', totalsX, totalsY, { width: 160 });
  doc.fillColor('#000000');
  totalsY += 12;
  row('Total', money(order.totalCents), true);
  row('Balance due', order.status === 'paid' ? money(0) : money(order.totalCents), true);

  // Re-sync pdfkit's own cursor to below the totals block, pinned back to
  // the left margin, before anything else writes relative to doc.y/doc.x.
  doc.x = 50;
  doc.y = totalsY + 15;

  // --- Payment box ---
  if (order.status === 'paid') {
    doc.fontSize(11).text('Payment received', 50, doc.y, { underline: true });
    doc.fontSize(10).text(`Amount: ${money(order.totalCents)}`, 50, doc.y);
    doc.text(`Date: ${order.paidAt?.slice(0, 10) ?? '—'}`, 50, doc.y);
    doc.text(`Method: ${order.paymentMethod}`, 50, doc.y);
    if (order.paymentReference) doc.text(`Reference: ${order.paymentReference}`, 50, doc.y);
  } else {
    doc.fontSize(11).text('Payment details', 50, doc.y, { underline: true });
    doc.fontSize(10).text(`Bank: ${BANK.bankName}`, 50, doc.y);
    doc.text(`Account name: ${BANK.accountName}`, 50, doc.y);
    doc.text(`IBAN: ${BANK.iban}`, 50, doc.y);
    doc.text(`Account number: ${BANK.accountNumber}`, 50, doc.y);
    doc.text(`SWIFT: ${BANK.swift}`, 50, doc.y);
    if (order.paymentMethod === 'paypal') {
      doc.fontSize(8).fillColor('#6b7280').text(
        'PayPal charges USD 15 per transfer — bank transfer or card preferred.',
        50,
        doc.y,
        { width: 500 }
      );
      doc.fillColor('#000000');
    }
  }
  doc.moveDown(1.5);
  doc.x = 50;

  if (order.notes) {
    doc.fontSize(9).fillColor('#6b7280').text(order.notes, 50, doc.y, { width: 500 });
    doc.fillColor('#000000');
    doc.moveDown(1);
    doc.x = 50;
  }
  if (data.void && data.voidReason) {
    doc.fontSize(9).fillColor('#b91c1c').text(`Void reason: ${data.voidReason}`, 50, doc.y, { width: 500 });
    doc.fillColor('#000000');
    doc.moveDown(1);
  }

  doc.fontSize(9).fillColor('#374151').text(ISSUER.agentLine, 50, 760, { width: 500, align: 'center' });

  doc.end();
}
