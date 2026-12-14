// Studs & Straps internal admin dashboard (Phase G). A single static page
// over the existing admin API -- every endpoint it calls already existed
// (or was added alongside this file: GET /api/orders, GET /api/orders/:id)
// and is gated the same way the curl workflow always has been, with the
// x-admin-key header. This file just supplies that header from a value
// typed in once per browser tab (sessionStorage, never sent anywhere except
// this same origin) instead of a terminal.
//
// No build step / framework, consistent with the rest of public/*.js --
// plain DOM + fetch.

const KEY_STORAGE = 'ssAdminKey';
let adminKey = sessionStorage.getItem(KEY_STORAGE) || '';
let currentTab = 'orders';
let productsCache = null; // flattened variant list, loaded lazily for item pickers

// --- small helpers ----------------------------------------------------------

function money(cents) {
  return `AED ${((cents || 0) / 100).toFixed(2)}`;
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso.replace(' ', 'T') + 'Z').toLocaleString();
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(message, type = 'success') {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = `toast ${type}`;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, 4000);
}

function showModal(html) {
  const backdrop = document.getElementById('modal-backdrop');
  document.getElementById('modal').innerHTML = html;
  backdrop.hidden = false;
}
function closeModal() {
  document.getElementById('modal-backdrop').hidden = true;
  document.getElementById('modal').innerHTML = '';
}
document.getElementById('modal-backdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') closeModal();
});

// --- fetch wrapper ------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'x-admin-key': adminKey,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401) {
    sessionStorage.removeItem(KEY_STORAGE);
    adminKey = '';
    renderKeyGate('That admin key was rejected by the server.');
    throw new Error('Unauthorized');
  }
  const contentType = res.headers.get('content-type') || '';
  const body = contentType.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const message = (body && body.error) || `Request failed (${res.status})`;
    throw new Error(message);
  }
  return body;
}

// Every PDF/CSV route is gated behind the same x-admin-key header a plain
// <a href> can't send, so these fetch as a blob and save it client-side
// instead. Deliberately always a download, never window.open(blobUrl) --
// a PDF blob opened that way is at the mercy of whether this browser (or
// this corporate install of it) renders PDFs inline or treats the
// navigation as a download anyway, and testing this surfaced real
// browsers that just silently drop it. A plain download works everywhere
// and matches how the curl-based workflow already handed files to Emil.
async function downloadBlob(path, filename) {
  const res = await fetch(path, { headers: { 'x-admin-key': adminKey } });
  if (res.status === 401) {
    sessionStorage.removeItem(KEY_STORAGE);
    adminKey = '';
    renderKeyGate('That admin key was rejected by the server.');
    return;
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      if (body?.error) message = body.error;
    } catch {}
    toast(message, 'error');
    return;
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function loadProducts() {
  if (productsCache) return productsCache;
  const products = await api('/api/products');
  const flat = [];
  for (const p of products) {
    for (const v of p.variants || []) {
      flat.push({
        variantId: v.id,
        label: `${p.name} — ${v.name}`,
        priceCents: v.price_cents,
        stock: v.stock,
      });
    }
  }
  productsCache = flat;
  return flat;
}

function variantPickerOptions(variants) {
  return variants
    .map((v) => `<option value="${v.variantId}">${escapeHtml(v.label)} (${money(v.priceCents)}, stock ${v.stock})</option>`)
    .join('');
}

// --- key gate -------------------------------------------------------------

function renderKeyGate(error) {
  document.getElementById('tabs').hidden = true;
  document.getElementById('key-status').textContent = '';
  document.getElementById('panel').innerHTML = `
    <div class="key-gate">
      <h2>Admin key</h2>
      <p>Enter the <code>ADMIN_KEY</code> for this store (same value used in the curl workflow / the server's <code>.env</code>). It's kept only in this browser tab's session storage, never sent anywhere except this site.</p>
      <input id="key-input" type="password" placeholder="Admin key" autofocus />
      ${error ? `<div class="error-text">${escapeHtml(error)}</div>` : ''}
      <button id="key-submit">Continue</button>
    </div>
  `;
  const input = document.getElementById('key-input');
  const submit = () => {
    const val = input.value.trim();
    if (!val) return;
    adminKey = val;
    sessionStorage.setItem(KEY_STORAGE, val);
    init();
  };
  document.getElementById('key-submit').addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
}

function renderKeyStatus() {
  document.getElementById('tabs').hidden = false;
  document.getElementById('key-status').innerHTML = `Signed in <button id="sign-out" class="secondary">Sign out</button>`;
  document.getElementById('sign-out').addEventListener('click', () => {
    sessionStorage.removeItem(KEY_STORAGE);
    adminKey = '';
    renderKeyGate();
  });
}

// --- tabs -------------------------------------------------------------

const TAB_RENDERERS = {
  orders: renderOrdersTab,
  'new-order': renderNewOrderTab,
  quotes: renderQuotesTab,
  invoices: renderInvoicesTab,
  'credit-notes': renderCreditNotesTab,
  'delivery-notes': renderDeliveryNotesTab,
  taurus: renderTaurusTab,
  links: renderLinksTab,
};

function switchTab(tab) {
  currentTab = tab;
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  }
  TAB_RENDERERS[tab]();
}

for (const btn of document.querySelectorAll('.tab-btn')) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
}

function init() {
  if (!adminKey) {
    renderKeyGate();
    return;
  }
  renderKeyStatus();
  switchTab(currentTab);
}

// =====================================================================
// Orders tab
// =====================================================================

let orderFilters = { status: '', channel: '', q: '' };

async function renderOrdersTab() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <h2>Orders</h2>
    <div class="filters">
      <label><span class="field-label">Status</span>
        <select id="f-status">
          <option value="">All</option>
          <option value="pending">Pending</option>
          <option value="paid">Paid</option>
        </select>
      </label>
      <label><span class="field-label">Channel</span>
        <select id="f-channel">
          <option value="">All</option>
          <option value="pitch_side_in_stock">Pitch-side (in stock)</option>
          <option value="pitch_side_order_in">Pitch-side (order in)</option>
          <option value="medics_order_form">Medics order form</option>
        </select>
      </label>
      <label><span class="field-label">Search (name / email / phone / notes)</span>
        <input id="f-q" type="text" placeholder="e.g. Mediclinic" />
      </label>
      <button id="f-apply">Filter</button>
      <button id="f-refresh" class="secondary">Refresh</button>
    </div>
    <div id="orders-table"><p class="empty-state">Loading…</p></div>
  `;
  document.getElementById('f-status').value = orderFilters.status;
  document.getElementById('f-channel').value = orderFilters.channel;
  document.getElementById('f-q').value = orderFilters.q;
  document.getElementById('f-apply').addEventListener('click', () => {
    orderFilters = {
      status: document.getElementById('f-status').value,
      channel: document.getElementById('f-channel').value,
      q: document.getElementById('f-q').value.trim(),
    };
    loadOrders();
  });
  document.getElementById('f-refresh').addEventListener('click', loadOrders);
  await loadOrders();
}

async function loadOrders() {
  const container = document.getElementById('orders-table');
  container.innerHTML = '<p class="empty-state">Loading…</p>';
  const params = new URLSearchParams();
  if (orderFilters.status) params.set('status', orderFilters.status);
  if (orderFilters.channel) params.set('channel', orderFilters.channel);
  if (orderFilters.q) params.set('q', orderFilters.q);
  let rows;
  try {
    rows = await api(`/api/orders?${params.toString()}`);
  } catch (err) {
    container.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty-state">No orders match.</p>';
    return;
  }
  container.innerHTML = `
    <table>
      <thead><tr>
        <th>ID</th><th>Date</th><th>Customer</th><th>Channel</th><th>Status</th>
        <th>Payment</th><th class="num">Total</th><th>Invoice</th>
      </tr></thead>
      <tbody>
        ${rows.map((o) => `
          <tr class="clickable" data-id="${o.id}">
            <td>#${o.id}</td>
            <td>${fmtDateTime(o.created_at)}</td>
            <td>${escapeHtml(o.customer_name || o.email || '—')}</td>
            <td>${escapeHtml(o.channel || 'main store')}</td>
            <td>${statusBadge(o)}</td>
            <td>${escapeHtml(o.payment_method)}</td>
            <td class="num">${money(o.total_cents)}</td>
            <td>${o.invoice_number ? escapeHtml(o.invoice_number) + (o.invoice_void ? ' <span class="badge badge-void">VOID</span>' : '') : '—'}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  for (const row of container.querySelectorAll('tr[data-id]')) {
    row.addEventListener('click', () => openOrderDetail(Number(row.dataset.id)));
  }
}

function statusBadge(o) {
  if (o.status === 'paid') return '<span class="badge badge-paid">Paid</span>';
  return '<span class="badge badge-pending">Pending</span>';
}

async function openOrderDetail(orderId) {
  let data;
  try {
    data = await api(`/api/orders/${orderId}`);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  renderOrderDetailModal(data);
}

function renderOrderDetailModal(data) {
  const { order, items, invoice, creditNotes, deliveryNotes } = data;

  const itemsHtml = items.map((it) => `
    <tr><td>${escapeHtml(it.description)}</td><td class="num">${it.quantity}</td><td class="num">${money(it.price_cents)}</td></tr>
  `).join('');

  const totalsHtml = `
    <div class="totals-box">
      <div class="totals-line"><span>Subtotal</span><span>${money(order.subtotal_cents)}</span></div>
      ${order.discount_cents ? `<div class="totals-line"><span>Discount${order.discount_code ? ' (' + escapeHtml(order.discount_code) + ')' : ''}</span><span>-${money(order.discount_cents)}</span></div>` : ''}
      ${order.delivery_fee_cents ? `<div class="totals-line"><span>Delivery</span><span>${money(order.delivery_fee_cents)}</span></div>` : ''}
      ${order.service_charge_cents ? `<div class="totals-line"><span>Service charge</span><span>${money(order.service_charge_cents)}</span></div>` : ''}
      <div class="totals-line total"><span>Total</span><span>${money(order.total_cents)}</span></div>
    </div>
  `;

  const customerHtml = `
    <p>
      <strong>${escapeHtml(order.customer_name || '(no name)')}</strong><br/>
      ${order.email ? escapeHtml(order.email) + '<br/>' : ''}
      ${order.customer_phone ? escapeHtml(order.customer_phone) + '<br/>' : ''}
      ${order.customer_address ? escapeHtml(order.customer_address) + '<br/>' : ''}
    </p>
    ${order.notes ? `<p class="hint">Notes: ${escapeHtml(order.notes)}</p>` : ''}
    ${order.quote_number ? `<p class="hint">From quote ${escapeHtml(order.quote_number)}</p>` : ''}
    ${order.payment_reference ? `<p class="hint">Payment reference: ${escapeHtml(order.payment_reference)}</p>` : ''}
  `;

  const invoiceHtml = invoice
    ? `<p>Invoice <strong>${escapeHtml(invoice.invoiceNumber)}</strong> issued ${fmtDateTime(invoice.createdAt)}
        ${invoice.void ? `<span class="badge badge-void">VOID — ${escapeHtml(invoice.voidReason || '')}</span>` : ''}
       </p>`
    : `<p class="hint">Not invoiced yet.</p>`;

  const creditNotesHtml = creditNotes.length
    ? `<ul>${creditNotes.map((cn) => `<li>${escapeHtml(cn.credit_note_number)} — ${money(cn.amount_cents)} (${escapeHtml(cn.reason)}) <button class="link-btn" data-cn="${encodeURIComponent(cn.credit_note_number)}">PDF</button></li>`).join('')}</ul>`
    : '';

  const deliveryNotesHtml = deliveryNotes.length
    ? `<ul>${deliveryNotes.map((dn) => `<li>${escapeHtml(dn.dn_number)} — ${dn.items.length} item(s) — ${fmtDateTime(dn.created_at)} <button class="link-btn" data-dn="${encodeURIComponent(dn.dn_number)}">PDF</button></li>`).join('')}</ul>`
    : '';

  const actions = [];
  if (!invoice) {
    actions.push(`<button data-action="invoice">Create invoice</button>`);
  } else {
    actions.push(`<button data-action="view-invoice" class="secondary">Download invoice PDF</button>`);
    if (!invoice.void) actions.push(`<button data-action="void-invoice" class="danger">Void invoice</button>`);
    if (!invoice.void) actions.push(`<button data-action="credit-note" class="secondary">Issue credit note</button>`);
  }
  if (order.status !== 'paid') actions.push(`<button data-action="mark-paid">Mark paid</button>`);
  if (!order.delivered_at) actions.push(`<button data-action="delivered" class="secondary">Mark delivered</button>`);
  actions.push(`<button data-action="delivery-note" class="secondary">Create delivery note</button>`);

  showModal(`
    <button class="modal-close secondary" id="modal-close">Close</button>
    <h2>Order #${order.id}</h2>
    <div class="panel-section">
      <h3>Customer</h3>
      ${customerHtml}
    </div>
    <div class="panel-section">
      <h3>Items</h3>
      <table><thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Price</th></tr></thead>
        <tbody>${itemsHtml}</tbody></table>
      ${totalsHtml}
    </div>
    <div class="panel-section">
      <h3>Invoice</h3>
      ${invoiceHtml}
      ${creditNotesHtml}
    </div>
    <div class="panel-section">
      <h3>Delivery notes</h3>
      ${deliveryNotesHtml || '<p class="hint">None yet.</p>'}
    </div>
    <div class="action-row">${actions.join('')}</div>
    <div id="order-action-error" class="error-text"></div>
  `);

  document.getElementById('modal-close').addEventListener('click', closeModal);
  for (const btn of document.querySelectorAll('[data-cn]')) {
    btn.addEventListener('click', () => downloadBlob(`/api/credit-notes/${btn.dataset.cn}/pdf`, `credit-note-${decodeURIComponent(btn.dataset.cn)}.pdf`));
  }
  for (const btn of document.querySelectorAll('[data-dn]')) {
    btn.addEventListener('click', () => downloadBlob(`/api/delivery-notes/${btn.dataset.dn}/pdf`, `delivery-note-${decodeURIComponent(btn.dataset.dn)}.pdf`));
  }
  wireOrderActions(order, invoice);
}

function wireOrderActions(order, invoice) {
  const errEl = document.getElementById('order-action-error');
  const setErr = (msg) => { errEl.textContent = msg || ''; };

  const btn = (action) => document.querySelector(`[data-action="${action}"]`);

  btn('invoice')?.addEventListener('click', async () => {
    try {
      await api(`/api/orders/${order.id}/invoice`, { method: 'POST', body: '{}' });
      toast('Invoice created.');
      openOrderDetail(order.id);
    } catch (err) { setErr(err.message); }
  });

  btn('view-invoice')?.addEventListener('click', () => downloadBlob(`/api/orders/${order.id}/invoice.pdf`, `invoice-order-${order.id}.pdf`));

  btn('void-invoice')?.addEventListener('click', () => {
    showModal(`
      <button class="modal-close secondary" id="modal-close">Cancel</button>
      <h2>Void invoice ${escapeHtml(invoice.invoiceNumber)}</h2>
      <label><span>Reason</span><textarea id="void-reason" rows="3"></textarea></label>
      <div id="void-error" class="error-text"></div>
      <button id="void-confirm" class="danger">Void invoice</button>
    `);
    document.getElementById('modal-close').addEventListener('click', () => openOrderDetail(order.id));
    document.getElementById('void-confirm').addEventListener('click', async () => {
      const reason = document.getElementById('void-reason').value.trim();
      if (!reason) { document.getElementById('void-error').textContent = 'Reason is required.'; return; }
      try {
        await api(`/api/invoices/${encodeURIComponent(invoice.invoiceNumber)}/void`, { method: 'POST', body: JSON.stringify({ reason }) });
        toast('Invoice voided.');
        openOrderDetail(order.id);
      } catch (err) { document.getElementById('void-error').textContent = err.message; }
    });
  });

  btn('credit-note')?.addEventListener('click', () => {
    showModal(`
      <button class="modal-close secondary" id="modal-close">Cancel</button>
      <h2>Issue credit note against ${escapeHtml(invoice.invoiceNumber)}</h2>
      <label><span>Amount credited (AED)</span><input id="cn-amount" type="number" min="0.01" step="0.01" /></label>
      <label><span>Reason</span><textarea id="cn-reason" rows="3"></textarea></label>
      <div id="cn-error" class="error-text"></div>
      <button id="cn-confirm">Issue credit note</button>
    `);
    document.getElementById('modal-close').addEventListener('click', () => openOrderDetail(order.id));
    document.getElementById('cn-confirm').addEventListener('click', async () => {
      const amount = Math.round(parseFloat(document.getElementById('cn-amount').value) * 100);
      const reason = document.getElementById('cn-reason').value.trim();
      if (!amount || amount <= 0) { document.getElementById('cn-error').textContent = 'Enter a positive amount.'; return; }
      if (!reason) { document.getElementById('cn-error').textContent = 'Reason is required.'; return; }
      try {
        await api(`/api/invoices/${encodeURIComponent(invoice.invoiceNumber)}/credit-notes`, {
          method: 'POST',
          body: JSON.stringify({ amountCents: amount, reason }),
        });
        toast('Credit note issued.');
        openOrderDetail(order.id);
      } catch (err) { document.getElementById('cn-error').textContent = err.message; }
    });
  });

  btn('mark-paid')?.addEventListener('click', () => {
    showModal(`
      <button class="modal-close secondary" id="modal-close">Cancel</button>
      <h2>Mark order #${order.id} paid</h2>
      <label><span>Payment method</span>
        <select id="mp-method">
          <option value="bank_transfer">Bank transfer</option>
          <option value="cash">Cash</option>
          <option value="paypal">PayPal</option>
          <option value="card">Card</option>
        </select>
      </label>
      <label><span>Payment reference (optional)</span><input id="mp-ref" type="text" /></label>
      <div id="mp-error" class="error-text"></div>
      <button id="mp-confirm">Mark paid</button>
    `);
    document.getElementById('modal-close').addEventListener('click', () => openOrderDetail(order.id));
    document.getElementById('mp-confirm').addEventListener('click', async () => {
      const paymentMethod = document.getElementById('mp-method').value;
      const paymentReference = document.getElementById('mp-ref').value.trim() || undefined;
      try {
        await api(`/api/orders/${order.id}/mark-paid`, { method: 'POST', body: JSON.stringify({ paymentMethod, paymentReference }) });
        toast('Order marked paid.');
        openOrderDetail(order.id);
      } catch (err) { document.getElementById('mp-error').textContent = err.message; }
    });
  });

  btn('delivered')?.addEventListener('click', async () => {
    try {
      await api(`/api/orders/${order.id}/delivered`, { method: 'POST', body: '{}' });
      toast('Order marked delivered.');
      openOrderDetail(order.id);
    } catch (err) { setErr(err.message); }
  });

  btn('delivery-note')?.addEventListener('click', () => {
    showModal(`
      <button class="modal-close secondary" id="modal-close">Cancel</button>
      <h2>Create delivery note for order #${order.id}</h2>
      <p class="hint">Leave notes blank to use the order's own items at their full quantity, or add a note (e.g. a partial delivery) below.</p>
      <label><span>Notes (optional)</span><textarea id="dn-notes" rows="2"></textarea></label>
      <div id="dn-error" class="error-text"></div>
      <button id="dn-confirm">Create delivery note</button>
    `);
    document.getElementById('modal-close').addEventListener('click', () => openOrderDetail(order.id));
    document.getElementById('dn-confirm').addEventListener('click', async () => {
      const notes = document.getElementById('dn-notes').value.trim() || undefined;
      try {
        const result = await api(`/api/orders/${order.id}/delivery-notes`, { method: 'POST', body: JSON.stringify({ notes }) });
        toast(`Delivery note ${result.dnNumber || ''} created.`);
        openOrderDetail(order.id);
      } catch (err) { document.getElementById('dn-error').textContent = err.message; }
    });
  });
}

// =====================================================================
// New manual order tab
// =====================================================================

async function renderNewOrderTab() {
  const panel = document.getElementById('panel');
  panel.innerHTML = '<p class="empty-state">Loading product list…</p>';
  let variants;
  try {
    variants = await loadProducts();
  } catch (err) {
    panel.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }

  panel.innerHTML = `
    <h2>New manual order</h2>
    <p class="hint">For a sale paid outside the cart checkout (bank transfer, cash, PayPal) -- e.g. a B2B / institutional order. Stock is checked and decremented the same as a normal checkout.</p>
    <div class="panel-section">
      <h3>Items</h3>
      <div id="item-rows"></div>
      <button type="button" id="add-item" class="secondary">+ Add item</button>
    </div>
    <div class="panel-section">
      <h3>Customer &amp; payment</h3>
      <label><span>Payment method</span>
        <select id="no-payment">
          <option value="bank_transfer">Bank transfer</option>
          <option value="cash">Cash</option>
          <option value="paypal">PayPal</option>
        </select>
      </label>
      <label><span>Customer name</span><input id="no-name" type="text" /></label>
      <label><span>Email (optional)</span><input id="no-email" type="email" /></label>
      <label><span>Phone (optional)</span><input id="no-phone" type="text" /></label>
      <label><span>Address (optional)</span><input id="no-address" type="text" /></label>
      <label><span>Notes (optional)</span><textarea id="no-notes" rows="2"></textarea></label>
    </div>
    <div class="panel-section">
      <h3>Delivery &amp; discount</h3>
      <label><span>Delivery fee (AED, optional)</span><input id="no-delivery" type="number" min="0" step="0.01" value="0" /></label>
      <label><span>Discount code (optional)</span><input id="no-discount-code" type="text" placeholder="e.g. EMIL15" /></label>
      <p class="hint">Or, for an ad-hoc discount with no code (an agreed price reduction), fill these instead:</p>
      <label><span>Ad-hoc discount amount (AED, optional)</span><input id="no-discount-amount" type="number" min="0" step="0.01" /></label>
      <label><span>Discount source</span>
        <select id="no-discount-source">
          <option value="">—</option>
          <option value="taurus_approved">Taurus-approved</option>
          <option value="polaris_discretionary">Polaris discretionary</option>
        </select>
      </label>
    </div>
    <div id="no-error" class="error-text"></div>
    <button id="no-submit">Create order</button>
  `;

  const rowsEl = document.getElementById('item-rows');
  function addRow() {
    const row = document.createElement('div');
    row.className = 'item-row';
    row.innerHTML = `
      <select class="no-variant">${variantPickerOptions(variants)}</select>
      <input class="no-qty" type="number" min="1" value="1" />
      <button type="button" class="secondary remove-row">✕</button>
    `;
    row.querySelector('.remove-row').addEventListener('click', () => row.remove());
    rowsEl.appendChild(row);
  }
  addRow();
  document.getElementById('add-item').addEventListener('click', addRow);

  document.getElementById('no-submit').addEventListener('click', async () => {
    const errEl = document.getElementById('no-error');
    errEl.textContent = '';
    const items = [...rowsEl.querySelectorAll('.item-row')].map((row) => ({
      variantId: Number(row.querySelector('.no-variant').value),
      quantity: Number(row.querySelector('.no-qty').value) || 0,
    }));
    if (items.length === 0) { errEl.textContent = 'Add at least one item.'; return; }

    const body = {
      paymentMethod: document.getElementById('no-payment').value,
      items,
      customerName: document.getElementById('no-name').value.trim() || undefined,
      email: document.getElementById('no-email').value.trim() || undefined,
      customerPhone: document.getElementById('no-phone').value.trim() || undefined,
      customerAddress: document.getElementById('no-address').value.trim() || undefined,
      notes: document.getElementById('no-notes').value.trim() || undefined,
      deliveryFeeCents: Math.round((parseFloat(document.getElementById('no-delivery').value) || 0) * 100),
    };
    const discountCode = document.getElementById('no-discount-code').value.trim();
    const discountAmountRaw = document.getElementById('no-discount-amount').value;
    if (discountCode) {
      body.discountCode = discountCode;
    } else if (discountAmountRaw) {
      body.discountCents = Math.round(parseFloat(discountAmountRaw) * 100);
      body.discountSource = document.getElementById('no-discount-source').value || undefined;
    }

    try {
      const result = await api('/api/orders/manual', { method: 'POST', body: JSON.stringify(body) });
      toast(`Order #${result.orderId} created — total ${money(result.totalCents)}.`);
      productsCache = null; // stock changed
      switchTab('orders');
      openOrderDetail(result.orderId);
    } catch (err) {
      errEl.textContent = err.message;
    }
  });
}

// =====================================================================
// Quotes tab
// =====================================================================

let quoteStatusFilter = '';

async function renderQuotesTab() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <h2>Quotes</h2>
    <div class="filters">
      <label><span class="field-label">Status</span>
        <select id="qf-status">
          <option value="">All</option>
          <option value="draft">Draft</option>
          <option value="sent">Sent</option>
          <option value="accepted">Accepted</option>
          <option value="declined">Declined</option>
          <option value="expired">Expired</option>
          <option value="superseded">Superseded</option>
        </select>
      </label>
      <button id="qf-apply">Filter</button>
      <button id="new-quote" class="secondary">+ New quote</button>
    </div>
    <div id="quotes-table"><p class="empty-state">Loading…</p></div>
  `;
  document.getElementById('qf-status').value = quoteStatusFilter;
  document.getElementById('qf-apply').addEventListener('click', () => {
    quoteStatusFilter = document.getElementById('qf-status').value;
    loadQuotes();
  });
  document.getElementById('new-quote').addEventListener('click', openNewQuoteForm);
  await loadQuotes();
}

async function loadQuotes() {
  const container = document.getElementById('quotes-table');
  container.innerHTML = '<p class="empty-state">Loading…</p>';
  const params = new URLSearchParams();
  if (quoteStatusFilter) params.set('status', quoteStatusFilter);
  let rows;
  try {
    rows = await api(`/api/quotes?${params.toString()}`);
  } catch (err) {
    container.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty-state">No quotes match.</p>';
    return;
  }
  container.innerHTML = `
    <table>
      <thead><tr><th>Quote #</th><th>Customer</th><th>Status</th><th class="num">Total</th><th>Valid until</th><th>Created</th></tr></thead>
      <tbody>
        ${rows.map((q) => `
          <tr class="clickable" data-qn="${encodeURIComponent(q.quote_number)}">
            <td>${escapeHtml(q.quote_number)}</td>
            <td>${escapeHtml(q.customer_name || q.customer_email || '—')}</td>
            <td>${escapeHtml(q.status)}</td>
            <td class="num">${money(q.total_cents)}</td>
            <td>${escapeHtml(q.valid_until || '—')}</td>
            <td>${fmtDateTime(q.created_at)}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  for (const row of container.querySelectorAll('tr[data-qn]')) {
    row.addEventListener('click', () => openQuoteDetail(decodeURIComponent(row.dataset.qn)));
  }
}

async function openQuoteDetail(quoteNumber) {
  let quote;
  try {
    quote = await api(`/api/quotes/${encodeURIComponent(quoteNumber)}`);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }

  const itemsHtml = (quote.items || []).map((it) => `
    <tr><td>${escapeHtml(it.description)}${it.availability ? ` <span class="hint">(${escapeHtml(it.availability)})</span>` : ''}</td>
        <td class="num">${it.quantity}</td><td class="num">${money(it.unit_price_cents)}</td></tr>
  `).join('');

  const nextStatuses = { draft: ['sent'], sent: ['accepted', 'declined', 'expired'], accepted: [], declined: [], expired: [], superseded: [] };
  const statusActions = (nextStatuses[quote.status] || [])
    .map((s) => `<button data-status="${s}" class="secondary">Mark ${s}</button>`).join('');

  const convertAction = quote.status === 'accepted'
    ? `<button data-action="convert">Convert to order</button>`
    : '';

  showModal(`
    <button class="modal-close secondary" id="modal-close">Close</button>
    <h2>Quote ${escapeHtml(quote.quote_number)}</h2>
    <p>Status: <strong>${escapeHtml(quote.status)}</strong> · Valid until ${escapeHtml(quote.valid_until)}</p>
    <div class="panel-section">
      <h3>Customer</h3>
      <p>
        ${escapeHtml(quote.customer_name || '(no name)')}<br/>
        ${quote.customer_email ? escapeHtml(quote.customer_email) + '<br/>' : ''}
        ${quote.customer_phone ? escapeHtml(quote.customer_phone) + '<br/>' : ''}
        ${quote.customer_address ? escapeHtml(quote.customer_address) + '<br/>' : ''}
      </p>
      ${quote.enquiry_ref ? `<p class="hint">Enquiry ref: ${escapeHtml(quote.enquiry_ref)}</p>` : ''}
      ${quote.notes ? `<p class="hint">Notes: ${escapeHtml(quote.notes)}</p>` : ''}
      ${quote.supersedes ? `<p class="hint">Supersedes: ${escapeHtml(quote.supersedes)}</p>` : ''}
    </div>
    <div class="panel-section">
      <h3>Items</h3>
      <table><thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th></tr></thead>
        <tbody>${itemsHtml}</tbody></table>
      <div class="totals-box">
        <div class="totals-line"><span>Subtotal</span><span>${money(quote.subtotal_cents)}</span></div>
        ${quote.delivery_fee_cents ? `<div class="totals-line"><span>Delivery</span><span>${money(quote.delivery_fee_cents)}</span></div>` : ''}
        <div class="totals-line total"><span>Total</span><span>${money(quote.total_cents)}</span></div>
      </div>
    </div>
    <div class="action-row">
      ${statusActions}
      <button data-action="revise" class="secondary">Revise</button>
      ${convertAction}
    </div>
    <div id="quote-action-error" class="error-text"></div>
  `);

  document.getElementById('modal-close').addEventListener('click', closeModal);
  for (const b of document.querySelectorAll('[data-status]')) {
    b.addEventListener('click', async () => {
      try {
        await api(`/api/quotes/${encodeURIComponent(quote.quote_number)}/status`, { method: 'POST', body: JSON.stringify({ status: b.dataset.status }) });
        toast(`Quote marked ${b.dataset.status}.`);
        openQuoteDetail(quote.quote_number);
        loadQuotes();
      } catch (err) { document.getElementById('quote-action-error').textContent = err.message; }
    });
  }
  document.querySelector('[data-action="revise"]')?.addEventListener('click', () => openReviseQuoteForm(quote));
  document.querySelector('[data-action="convert"]')?.addEventListener('click', () => openConvertQuoteForm(quote));
}

function quoteItemRowsHtml(variants) {
  return `
    <div id="qi-rows"></div>
    <button type="button" id="qi-add" class="secondary">+ Add item</button>
    <p class="hint">Pick a catalog item, or leave "Freeform" selected and type a description — quotes can include non-catalog lines (e.g. a custom logo print).</p>
  `;
}

function buildQuoteItemRow(rowsEl, variants) {
  const row = document.createElement('div');
  row.className = 'item-row';
  row.style.flexWrap = 'wrap';
  row.innerHTML = `
    <select class="qi-variant">
      <option value="">Freeform (no catalog item)</option>
      ${variantPickerOptions(variants)}
    </select>
    <input class="qi-desc" type="text" placeholder="Description (required if freeform)" style="flex:2" />
    <input class="qi-qty" type="number" min="1" value="1" placeholder="Qty" />
    <input class="qi-price" type="number" min="0" step="0.01" placeholder="Unit price AED" />
    <select class="qi-avail">
      <option value="">Availability —</option>
      <option value="in_stock">In stock</option>
      <option value="on_order">On order</option>
      <option value="subject_to_availability">Subject to availability</option>
    </select>
    <button type="button" class="secondary remove-row">✕</button>
  `;
  row.querySelector('.remove-row').addEventListener('click', () => row.remove());
  rowsEl.appendChild(row);
}

function collectQuoteItems(rowsEl) {
  return [...rowsEl.querySelectorAll('.item-row')].map((row) => {
    const variantId = row.querySelector('.qi-variant').value;
    const item = {
      quantity: Number(row.querySelector('.qi-qty').value) || 0,
    };
    if (variantId) item.variantId = Number(variantId);
    const desc = row.querySelector('.qi-desc').value.trim();
    if (desc) item.description = desc;
    const price = row.querySelector('.qi-price').value;
    if (price) item.unitPriceCents = Math.round(parseFloat(price) * 100);
    const avail = row.querySelector('.qi-avail').value;
    if (avail) item.availability = avail;
    return item;
  });
}

async function openNewQuoteForm() {
  let variants;
  try {
    variants = await loadProducts();
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  showModal(`
    <button class="modal-close secondary" id="modal-close">Cancel</button>
    <h2>New quote</h2>
    <label><span>Customer name</span><input id="nq-name" type="text" /></label>
    <label><span>Email (optional)</span><input id="nq-email" type="email" /></label>
    <label><span>Phone (optional)</span><input id="nq-phone" type="text" /></label>
    <label><span>Address (optional)</span><input id="nq-address" type="text" /></label>
    <label><span>Enquiry ref (optional)</span><input id="nq-enquiry" type="text" /></label>
    <label><span>Valid for (days)</span><input id="nq-valid-days" type="number" min="1" value="30" /></label>
    <label><span>Delivery fee (AED, optional)</span><input id="nq-delivery" type="number" min="0" step="0.01" value="0" /></label>
    <label><span>Notes (optional)</span><textarea id="nq-notes" rows="2"></textarea></label>
    <h3>Items</h3>
    ${quoteItemRowsHtml(variants)}
    <div id="nq-error" class="error-text"></div>
    <button id="nq-submit">Create quote</button>
  `);
  const rowsEl = document.getElementById('qi-rows');
  buildQuoteItemRow(rowsEl, variants);
  document.getElementById('qi-add').addEventListener('click', () => buildQuoteItemRow(rowsEl, variants));
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('nq-submit').addEventListener('click', async () => {
    const items = collectQuoteItems(rowsEl);
    const body = {
      customerName: document.getElementById('nq-name').value.trim() || undefined,
      customerEmail: document.getElementById('nq-email').value.trim() || undefined,
      customerPhone: document.getElementById('nq-phone').value.trim() || undefined,
      customerAddress: document.getElementById('nq-address').value.trim() || undefined,
      enquiryRef: document.getElementById('nq-enquiry').value.trim() || undefined,
      validDays: Number(document.getElementById('nq-valid-days').value) || 30,
      deliveryFeeCents: Math.round((parseFloat(document.getElementById('nq-delivery').value) || 0) * 100),
      notes: document.getElementById('nq-notes').value.trim() || undefined,
      items,
    };
    try {
      const result = await api('/api/quotes', { method: 'POST', body: JSON.stringify(body) });
      toast(`Quote ${result.quoteNumber} created.`);
      closeModal();
      loadQuotes();
    } catch (err) {
      document.getElementById('nq-error').textContent = err.message;
    }
  });
}

async function openReviseQuoteForm(quote) {
  let variants;
  try {
    variants = await loadProducts();
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  showModal(`
    <button class="modal-close secondary" id="modal-close">Cancel</button>
    <h2>Revise quote ${escapeHtml(quote.quote_number)}</h2>
    <p class="hint">Creates the next revision (a new -R suffix). Fields are blank by default — only what you fill in here is used; anything left blank falls back to the request's own defaults, not the previous revision's values, so re-enter anything you want to keep.</p>
    <label><span>Customer name</span><input id="rq-name" type="text" value="${escapeHtml(quote.customer_name || '')}" /></label>
    <label><span>Email</span><input id="rq-email" type="email" value="${escapeHtml(quote.customer_email || '')}" /></label>
    <label><span>Phone</span><input id="rq-phone" type="text" value="${escapeHtml(quote.customer_phone || '')}" /></label>
    <label><span>Address</span><input id="rq-address" type="text" value="${escapeHtml(quote.customer_address || '')}" /></label>
    <label><span>Valid for (days)</span><input id="rq-valid-days" type="number" min="1" value="30" /></label>
    <label><span>Delivery fee (AED)</span><input id="rq-delivery" type="number" min="0" step="0.01" value="${(quote.delivery_fee_cents / 100).toFixed(2)}" /></label>
    <label><span>Notes</span><textarea id="rq-notes" rows="2">${escapeHtml(quote.notes || '')}</textarea></label>
    <h3>Items</h3>
    ${quoteItemRowsHtml(variants)}
    <div id="rq-error" class="error-text"></div>
    <button id="rq-submit">Create revision</button>
  `);
  const rowsEl = document.getElementById('qi-rows');
  for (const it of quote.items || []) {
    buildQuoteItemRow(rowsEl, variants);
    const row = rowsEl.lastElementChild;
    if (it.variant_id) row.querySelector('.qi-variant').value = String(it.variant_id);
    row.querySelector('.qi-desc').value = it.description || '';
    row.querySelector('.qi-qty').value = it.quantity;
    row.querySelector('.qi-price').value = (it.unit_price_cents / 100).toFixed(2);
    if (it.availability) row.querySelector('.qi-avail').value = it.availability;
  }
  if ((quote.items || []).length === 0) buildQuoteItemRow(rowsEl, variants);

  document.getElementById('modal-close').addEventListener('click', () => openQuoteDetail(quote.quote_number));
  document.getElementById('rq-submit').addEventListener('click', async () => {
    const items = collectQuoteItems(rowsEl);
    const body = {
      customerName: document.getElementById('rq-name').value.trim() || undefined,
      customerEmail: document.getElementById('rq-email').value.trim() || undefined,
      customerPhone: document.getElementById('rq-phone').value.trim() || undefined,
      customerAddress: document.getElementById('rq-address').value.trim() || undefined,
      validDays: Number(document.getElementById('rq-valid-days').value) || 30,
      deliveryFeeCents: Math.round((parseFloat(document.getElementById('rq-delivery').value) || 0) * 100),
      notes: document.getElementById('rq-notes').value.trim() || undefined,
      items,
    };
    try {
      const result = await api(`/api/quotes/${encodeURIComponent(quote.quote_number)}/revise`, { method: 'POST', body: JSON.stringify(body) });
      toast(`Revision ${result.quoteNumber} created.`);
      closeModal();
      loadQuotes();
    } catch (err) {
      document.getElementById('rq-error').textContent = err.message;
    }
  });
}

function openConvertQuoteForm(quote) {
  showModal(`
    <button class="modal-close secondary" id="modal-close">Cancel</button>
    <h2>Convert ${escapeHtml(quote.quote_number)} to an order</h2>
    <label><span>Payment method</span>
      <select id="cq-method">
        <option value="bank_transfer">Bank transfer</option>
        <option value="cash">Cash</option>
        <option value="paypal">PayPal</option>
      </select>
    </label>
    <p class="hint">Stock is not deducted yet — it's committed when the order is later marked delivered. An invoice number is not assigned here either; create one from the order's own detail view once it exists.</p>
    <div id="cq-error" class="error-text"></div>
    <button id="cq-submit">Convert</button>
  `);
  document.getElementById('modal-close').addEventListener('click', () => openQuoteDetail(quote.quote_number));
  document.getElementById('cq-submit').addEventListener('click', async () => {
    try {
      const result = await api(`/api/quotes/${encodeURIComponent(quote.quote_number)}/order`, {
        method: 'POST',
        body: JSON.stringify({ paymentMethod: document.getElementById('cq-method').value }),
      });
      toast(result.alreadyExisted ? `Order #${result.orderId} already existed.` : `Order #${result.orderId} created.`);
      closeModal();
      switchTab('orders');
      openOrderDetail(result.orderId);
    } catch (err) {
      document.getElementById('cq-error').textContent = err.message;
    }
  });
}

// =====================================================================
// Invoices tab
// =====================================================================

async function renderInvoicesTab() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `
    <h2>Invoices</h2>
    <div class="action-row">
      <button id="export-zoho" class="secondary">Export Zoho Books CSV</button>
    </div>
    <div id="invoices-table"><p class="empty-state">Loading…</p></div>
  `;
  document.getElementById('export-zoho').addEventListener('click', () =>
    downloadBlob('/api/invoices/export.csv', 'invoices-zoho.csv')
  );
  const container = document.getElementById('invoices-table');
  let rows;
  try {
    rows = await api('/api/invoices');
  } catch (err) {
    container.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty-state">No invoices yet.</p>';
    return;
  }
  container.innerHTML = `
    <table>
      <thead><tr><th>Invoice #</th><th>Order</th><th>Issued</th><th>Status</th><th></th></tr></thead>
      <tbody>
        ${rows.map((i) => `
          <tr>
            <td>${escapeHtml(i.invoice_number)}</td>
            <td><button class="link-btn" data-order="${i.order_id}">#${i.order_id}</button></td>
            <td>${fmtDateTime(i.created_at)}</td>
            <td>${i.void ? `<span class="badge badge-void">VOID</span>` : '<span class="badge badge-paid">Active</span>'}</td>
            <td><button class="link-btn" data-pdf="${i.order_id}">PDF</button></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  for (const b of container.querySelectorAll('[data-order]')) {
    b.addEventListener('click', () => { switchTab('orders'); openOrderDetail(Number(b.dataset.order)); });
  }
  for (const b of container.querySelectorAll('[data-pdf]')) {
    b.addEventListener('click', () => downloadBlob(`/api/orders/${b.dataset.pdf}/invoice.pdf`, `invoice-order-${b.dataset.pdf}.pdf`));
  }
}

// =====================================================================
// Credit notes tab
// =====================================================================

async function renderCreditNotesTab() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `<h2>Credit notes</h2><p class="hint">Issued from an order's invoice detail (Orders tab).</p><div id="cn-table"><p class="empty-state">Loading…</p></div>`;
  const container = document.getElementById('cn-table');
  let rows;
  try {
    rows = await api('/api/credit-notes');
  } catch (err) {
    container.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty-state">No credit notes yet.</p>';
    return;
  }
  container.innerHTML = `
    <table>
      <thead><tr><th>Credit note #</th><th>Against invoice</th><th>Reason</th><th class="num">Amount</th><th>Issued</th><th></th></tr></thead>
      <tbody>
        ${rows.map((cn) => `
          <tr>
            <td>${escapeHtml(cn.credit_note_number)}</td>
            <td><button class="link-btn" data-order="${cn.order_id}">${escapeHtml(cn.invoice_number)}</button></td>
            <td>${escapeHtml(cn.reason)}</td>
            <td class="num">${money(cn.amount_cents)}</td>
            <td>${fmtDateTime(cn.created_at)}</td>
            <td><button class="link-btn" data-pdf="${encodeURIComponent(cn.credit_note_number)}">PDF</button></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  for (const b of container.querySelectorAll('[data-order]')) {
    b.addEventListener('click', () => { switchTab('orders'); openOrderDetail(Number(b.dataset.order)); });
  }
  for (const b of container.querySelectorAll('[data-pdf]')) {
    b.addEventListener('click', () => downloadBlob(`/api/credit-notes/${b.dataset.pdf}/pdf`, `credit-note-${decodeURIComponent(b.dataset.pdf)}.pdf`));
  }
}

// =====================================================================
// Delivery notes tab
// =====================================================================

async function renderDeliveryNotesTab() {
  const panel = document.getElementById('panel');
  panel.innerHTML = `<h2>Delivery notes</h2><p class="hint">Created from an order's detail view (Orders tab).</p><div id="dn-table"><p class="empty-state">Loading…</p></div>`;
  const container = document.getElementById('dn-table');
  let rows;
  try {
    rows = await api('/api/delivery-notes');
  } catch (err) {
    container.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty-state">No delivery notes yet.</p>';
    return;
  }
  container.innerHTML = `
    <table>
      <thead><tr><th>DN #</th><th>Order</th><th>Notes</th><th>Created</th><th></th></tr></thead>
      <tbody>
        ${rows.map((dn) => `
          <tr>
            <td>${escapeHtml(dn.dn_number)}</td>
            <td><button class="link-btn" data-order="${dn.order_id}">#${dn.order_id}</button></td>
            <td>${escapeHtml(dn.notes || '—')}</td>
            <td>${fmtDateTime(dn.created_at)}</td>
            <td><button class="link-btn" data-pdf="${encodeURIComponent(dn.dn_number)}">PDF</button></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  for (const b of container.querySelectorAll('[data-order]')) {
    b.addEventListener('click', () => { switchTab('orders'); openOrderDetail(Number(b.dataset.order)); });
  }
  for (const b of container.querySelectorAll('[data-pdf]')) {
    b.addEventListener('click', () => downloadBlob(`/api/delivery-notes/${b.dataset.pdf}/pdf`, `delivery-note-${decodeURIComponent(b.dataset.pdf)}.pdf`));
  }
}

// =====================================================================
// Order form links tab
// =====================================================================
//
// Pitch-side and the medics order form are deliberately NOT linked from the
// main store or from each other (each is for a specific circumstance --
// an event, a medics WhatsApp order -- not general browsing), so this tab
// exists purely so Emil can always find/copy/open the current URLs without
// digging through the HTML. Built from window.location.origin + the known
// static path, so it automatically shows the right domain whether this is
// loaded from beta.studsandstraps.com today or studsandstraps.com after
// the DNS cutover -- nothing here needs updating when that happens.

const ORDER_FORM_LINKS = [
  {
    title: 'Pitch-side sales',
    path: '/pitch-side.html',
    note: "In-stock sales (10% pitch-side charge) plus ordering Taurus stock in, for use at events. This is the URL behind the printed QR banner.",
  },
  {
    title: 'Medics order form',
    path: '/medics-order.html',
    note: 'Full-box-only ordering for medics/first-aiders, shared directly (e.g. WhatsApp).',
  },
];

function renderLinksTab() {
  const panel = document.getElementById('panel');
  const origin = window.location.origin;
  panel.innerHTML = `
    <h2>Order form links</h2>
    <p class="hint">Neither page below is linked from the main store or from each other -- they're only reached by sharing the URL directly for the specific circumstance it's meant for.</p>
    ${ORDER_FORM_LINKS.map((l, i) => `
      <div class="panel-section">
        <h3>${escapeHtml(l.title)}</h3>
        <p class="hint">${escapeHtml(l.note)}</p>
        <div class="link-row">
          <code>${escapeHtml(origin + l.path)}</code>
          <button class="secondary" type="button" data-copy-idx="${i}">Copy</button>
          <a href="${l.path}" target="_blank" rel="noopener"><button class="secondary" type="button">Open</button></a>
        </div>
      </div>
    `).join('')}
  `;
  for (const b of panel.querySelectorAll('[data-copy-idx]')) {
    b.addEventListener('click', async () => {
      const url = origin + ORDER_FORM_LINKS[Number(b.dataset.copyIdx)].path;
      try {
        await navigator.clipboard.writeText(url);
        toast('Link copied');
      } catch {
        toast('Could not copy automatically -- select and copy the URL above', 'error');
      }
    });
  }
}

// =====================================================================
// Taurus commission report tab
// =====================================================================

async function renderTaurusTab() {
  const panel = document.getElementById('panel');
  const now = new Date();
  panel.innerHTML = `
    <h2>Taurus monthly commission report</h2>
    <div class="filters">
      <label><span class="field-label">Year</span><input id="tr-year" type="number" value="${now.getUTCFullYear()}" /></label>
      <label><span class="field-label">Month</span><input id="tr-month" type="number" min="1" max="12" value="${now.getUTCMonth() + 1}" /></label>
      <button id="tr-run">Run report</button>
      <button id="tr-csv" class="secondary">Download CSV</button>
    </div>
    <div id="tr-results"></div>
  `;
  document.getElementById('tr-run').addEventListener('click', runTaurusReport);
  document.getElementById('tr-csv').addEventListener('click', () => {
    const year = document.getElementById('tr-year').value;
    const month = document.getElementById('tr-month').value;
    downloadBlob(`/api/reports/taurus-commission.csv?year=${year}&month=${month}`, `taurus-commission-${year}-${String(month).padStart(2, '0')}.csv`);
  });
  await runTaurusReport();
}

async function runTaurusReport() {
  const container = document.getElementById('tr-results');
  container.innerHTML = '<p class="empty-state">Loading…</p>';
  const year = document.getElementById('tr-year').value;
  const month = document.getElementById('tr-month').value;
  let data;
  try {
    data = await api(`/api/reports/taurus-commission?year=${year}&month=${month}`);
  } catch (err) {
    container.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    return;
  }
  const t = data.totals;
  container.innerHTML = `
    <div class="report-totals">
      <div class="report-tile"><div class="label">Orders</div><div class="value">${t.orderCount}</div></div>
      <div class="report-tile"><div class="label">Commission</div><div class="value">${money(t.commissionCents)}</div></div>
      <div class="report-tile"><div class="label">Taurus share</div><div class="value">${money(t.taurusShareCents)}</div></div>
      <div class="report-tile"><div class="label">Delivery fees</div><div class="value">${money(t.deliveryFeeCents)}</div></div>
      <div class="report-tile"><div class="label">Cash collected</div><div class="value">${money(t.cashCollectedCents)}</div></div>
      <div class="report-tile"><div class="label">Due to Polaris</div><div class="value ${t.dueToPolarisCents < 0 ? 'negative' : ''}">${money(t.dueToPolarisCents)}</div></div>
      <div class="report-tile"><div class="label">Due to Taurus</div><div class="value">${money(t.dueToTaurusCents)}</div></div>
    </div>
    ${data.orders.length ? `
      <table>
        <thead><tr><th>Order</th><th>Invoice</th><th>Paid</th><th>Customer</th><th class="num">Subtotal</th><th class="num">Discount</th><th class="num">Commission</th><th class="num">Taurus share</th></tr></thead>
        <tbody>
          ${data.orders.map((o) => `
            <tr>
              <td><button class="link-btn" data-order="${o.orderId}">#${o.orderId}</button></td>
              <td>${escapeHtml(o.invoiceNumber || '—')}</td>
              <td>${fmtDateTime(o.paidAt)}</td>
              <td>${escapeHtml(o.customerName || '—')}</td>
              <td class="num">${money(o.subtotalCents)}</td>
              <td class="num">${o.discountCents ? money(o.discountCents) : '—'}</td>
              <td class="num">${money(o.commissionCents)}</td>
              <td class="num">${money(o.taurusShareCents)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    ` : '<p class="empty-state">No paid orders in this period.</p>'}
    <div class="panel-section">
      <h3>Notes</h3>
      ${data.notes.map((n) => `<p class="hint">${escapeHtml(n)}</p>`).join('')}
    </div>
  `;
  for (const b of container.querySelectorAll('[data-order]')) {
    b.addEventListener('click', () => { switchTab('orders'); openOrderDetail(Number(b.dataset.order)); });
  }
}

// --- boot -------------------------------------------------------------

init();
