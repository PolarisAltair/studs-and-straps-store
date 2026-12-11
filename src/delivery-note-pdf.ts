import PDFDocument from 'pdfkit';
import type { Response } from 'express';

function envOr(name: string, placeholder: string): string {
  return process.env[name] || placeholder;
}

const ISSUER = {
  name: envOr('INVOICE_ISSUER_NAME', 'Polaris Altair FZE LLC'),
  address: envOr('INVOICE_ISSUER_ADDRESS', '[Set INVOICE_ISSUER_ADDRESS in .env]'),
};

const NAVY = '#1E293B';
const GRAY = '#6B7280';

const PAGE_LEFT = 50;
const PAGE_RIGHT = 545;
const CONTENT_WIDTH = PAGE_RIGHT - PAGE_LEFT;
const SPARE_ROWS = 5;

export type DeliveryNoteData = {
  dnNumber: string;
  issuedDate: string;
  notes: string | null;
  order: {
    invoiceNumber: string | null;
    customerName: string | null;
    customerAddress: string | null;
  };
  items: { description: string; quantityDue: number }[];
};

// Rule 7: "tick box + item + qty due + blank 'qty delivered' + notes, spare
// blank rows, and signature blocks (Received by client / Delivered by:
// name, signature, date). No prices." -- this is a goods-movement document,
// not a financial one, so deliberately carries no money figures at all.
export function renderDeliveryNotePdf(res: Response, data: DeliveryNoteData): void {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${data.dnNumber}.pdf"`);
  doc.pipe(res);

  doc.font('Helvetica-Bold').fontSize(18).fillColor(NAVY).text(ISSUER.name, PAGE_LEFT, 50);
  doc.font('Helvetica-Bold').fontSize(22).fillColor(NAVY).text('DELIVERY NOTE', PAGE_LEFT, 48, { width: CONTENT_WIDTH, align: 'right' });

  doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(ISSUER.address, PAGE_LEFT, 72, { width: 300 });

  const dividerY = 100;
  doc.moveTo(PAGE_LEFT, dividerY).lineTo(PAGE_RIGHT, dividerY).strokeColor('#D1D5DB').stroke();

  const billY = dividerY + 18;
  doc.font('Helvetica').fontSize(8).fillColor(GRAY).text('DELIVER TO', PAGE_LEFT, billY);
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(
    data.order.customerName || '(no customer name on file)',
    PAGE_LEFT,
    billY + 12
  );
  let leftY = billY + 26;
  if (data.order.customerAddress) {
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(data.order.customerAddress, PAGE_LEFT, leftY, { width: 280 });
    leftY = doc.y;
  }

  const metaLabelX = 350;
  const metaValueW = PAGE_RIGHT - metaLabelX;
  doc.font('Helvetica').fontSize(8).fillColor(GRAY).text('Delivery Note No.', metaLabelX, billY, { width: metaValueW });
  doc.font('Helvetica-Bold').fontSize(10).fillColor('#000000').text(data.dnNumber, metaLabelX, billY, {
    width: metaValueW,
    align: 'right',
  });
  const metaRow = (y: number, label: string, value: string) => {
    doc.font('Helvetica').fontSize(9).fillColor(GRAY).text(label, metaLabelX, y, { width: 100 });
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000000').text(value, metaLabelX, y, { width: metaValueW, align: 'right' });
  };
  metaRow(billY + 16, 'Date', data.issuedDate.slice(0, 10));
  metaRow(billY + 30, 'Invoice', data.order.invoiceNumber || '(not yet invoiced)');

  let y = Math.max(leftY, billY + 30 + 14) + 20;

  // --- Items table: tick box | item | qty due | qty delivered (blank) | notes (blank) ---
  const col = { tick: PAGE_LEFT + 6, item: PAGE_LEFT + 30, due: 300, delivered: 360, notes: 430 };
  const rowHeight = 22;

  doc.rect(PAGE_LEFT, y, CONTENT_WIDTH, 20).fill(NAVY);
  doc.font('Helvetica-Bold').fontSize(9).fillColor('#FFFFFF');
  doc.text('', col.tick, y + 6, { width: 20 });
  doc.text('Item', col.item, y + 6);
  doc.text('Qty Due', col.due, y + 6, { width: 55, align: 'right' });
  doc.text('Qty Delivered', col.delivered, y + 6, { width: 65, align: 'right' });
  doc.text('Notes', col.notes, y + 6);
  y += 20;
  doc.fillColor('#000000');

  const drawRow = (item: { description: string; quantityDue: number } | null) => {
    doc.rect(col.tick, y + 5, 10, 10).strokeColor('#9CA3AF').stroke();
    doc.font('Helvetica').fontSize(9).fillColor('#000000');
    if (item) {
      doc.text(item.description, col.item, y + 6, { width: col.due - col.item - 6 });
      doc.text(String(item.quantityDue), col.due, y + 6, { width: 55, align: 'right' });
    }
    // Qty-delivered and notes columns are left blank for the delivery driver
    // / client to fill in by hand, per rule 7 -- not pre-filled from any
    // app data.
    doc.moveTo(PAGE_LEFT, y + rowHeight).lineTo(PAGE_RIGHT, y + rowHeight).strokeColor('#E5E7EB').stroke();
    y += rowHeight;
  };

  for (const item of data.items) drawRow(item);
  for (let i = 0; i < SPARE_ROWS; i++) drawRow(null); // blank rows for anything added at the point of delivery

  y += 20;
  if (data.notes) {
    doc.font('Helvetica-Oblique').fontSize(9).fillColor(GRAY).text(data.notes, PAGE_LEFT, y, { width: CONTENT_WIDTH });
    y = doc.y + 20;
  }

  // --- Signature blocks ---
  const sigTop = Math.max(y, 650);
  const sigWidth = (CONTENT_WIDTH - 30) / 2;
  const sigBlock = (x: number, label: string) => {
    doc.font('Helvetica-Bold').fontSize(9).fillColor('#000000').text(label, x, sigTop);
    doc.font('Helvetica').fontSize(9).fillColor(GRAY);
    doc.text('Name:', x, sigTop + 24);
    doc.moveTo(x + 50, sigTop + 32).lineTo(x + sigWidth, sigTop + 32).strokeColor('#9CA3AF').stroke();
    doc.text('Signature:', x, sigTop + 44);
    doc.moveTo(x + 60, sigTop + 52).lineTo(x + sigWidth, sigTop + 52).strokeColor('#9CA3AF').stroke();
    doc.text('Date:', x, sigTop + 64);
    doc.moveTo(x + 50, sigTop + 72).lineTo(x + sigWidth, sigTop + 72).strokeColor('#9CA3AF').stroke();
  };
  sigBlock(PAGE_LEFT, 'Received by (client)');
  sigBlock(PAGE_LEFT + sigWidth + 30, 'Delivered by');

  doc.end();
}
