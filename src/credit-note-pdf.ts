import PDFDocument from 'pdfkit';
import type { Response } from 'express';

// Same issuer details as invoice-pdf.ts (kept duplicated rather than shared
// across a tiny handful of consts -- see that file's own comment for why
// these come from env vars rather than being hardcoded).
function envOr(name: string, placeholder: string): string {
  return process.env[name] || placeholder;
}

const ISSUER = {
  name: envOr('INVOICE_ISSUER_NAME', 'Polaris Altair FZE LLC'),
  address: envOr('INVOICE_ISSUER_ADDRESS', '[Set INVOICE_ISSUER_ADDRESS in .env]'),
  email: envOr('INVOICE_ISSUER_EMAIL', '[Set INVOICE_ISSUER_EMAIL in .env]'),
};

const NAVY = '#1E293B';
const GRAY = '#6B7280';
const LIGHT_BG = '#F3F4F6';
const RED = '#B91C1C';

const PAGE_LEFT = 50;
const PAGE_RIGHT = 545;
const CONTENT_WIDTH = PAGE_RIGHT - PAGE_LEFT;

export type CreditNoteData = {
  creditNoteNumber: string;
  issuedDate: string;
  reason: string;
  amountCents: number;
  invoice: {
    invoiceNumber: string;
    customerName: string | null;
    customerAddress: string | null;
  };
};

function money(cents: number): string {
  return (cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// A credit note is deliberately much simpler than the invoice PDF -- rule 2
// just says "own sequence, reference the original invoice" -- so this isn't
// modeled on a full line-itemized document, just the amount being credited
// and why.
export function renderCreditNotePdf(res: Response, data: CreditNoteData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${data.creditNoteNumber}.pdf"`);
  doc.pipe(res);

  doc.font('Helvetica-Bold').fontSize(18).fillColor(NAVY).text(ISSUER.name, PAGE_LEFT, 50);
  doc.font('Helvetica-Bold').fontSize(24).fillColor(RED).text('CREDIT NOTE', PAGE_LEFT, 46, { width: CONTENT_WIDTH, align: 'right' });

  doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(ISSUER.address, PAGE_LEFT, 72, { width: 300 });
  doc.text(ISSUER.email, PAGE_LEFT, doc.y);

  const dividerY = 110;
  doc.moveTo(PAGE_LEFT, dividerY).lineTo(PAGE_RIGHT, dividerY).strokeColor('#D1D5DB').stroke();

  const billY = dividerY + 18;
  doc.font('Helvetica').fontSize(8).fillColor(GRAY).text('ISSUED TO', PAGE_LEFT, billY);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(
    data.invoice.customerName || '(no customer name on file)',
    PAGE_LEFT,
    billY + 12
  );
  let leftY = billY + 26;
  if (data.invoice.customerAddress) {
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(data.invoice.customerAddress, PAGE_LEFT, leftY, { width: 280 });
    leftY = doc.y;
  }

  const metaLabelX = 350;
  const metaValueW = PAGE_RIGHT - metaLabelX;
  doc.font('Helvetica').fontSize(8).fillColor(GRAY).text('Credit Note No.', metaLabelX, billY, { width: metaValueW });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(data.creditNoteNumber, metaLabelX, billY, {
    width: metaValueW,
    align: 'right',
  });
  const metaRow = (y: number, label: string, value: string) => {
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(label, metaLabelX, y, { width: 100 });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000000').text(value, metaLabelX, y, { width: metaValueW, align: 'right' });
  };
  metaRow(billY + 16, 'Date', data.issuedDate.slice(0, 10));
  metaRow(billY + 30, 'Against Invoice', data.invoice.invoiceNumber);

  let y = Math.max(leftY, billY + 30 + 14) + 30;

  doc.font('Helvetica').fontSize(9).fillColor(GRAY).text('Reason', PAGE_LEFT, y);
  y += 12;
  doc.font('Helvetica').fontSize(10).fillColor('#000000').text(data.reason, PAGE_LEFT, y, { width: CONTENT_WIDTH });
  y = doc.y + 24;

  const panelHeight = 44;
  doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, panelHeight).fill(LIGHT_BG);
  doc.font('Helvetica-Bold').fontSize(11).fillColor('#000000').text('Amount Credited (AED)', PAGE_LEFT + 12, y + 14);
  doc.font('Helvetica-Bold').fontSize(14).fillColor(RED).text(money(data.amountCents), PAGE_LEFT, y + 12, {
    width: CONTENT_WIDTH - 12,
    align: 'right',
  });

  doc.end();
}
