// Shared basket logic for the pitch-side and medics order-form pages
// (Phase D) -- public/pitch-side.js and public/medics-order.js each create
// one of these per independently checkout-able basket. Keeps the fetch /
// render / add-to-cart / checkout plumbing in one place since pitch-side.html
// needs two of these (in-stock, order-in) and medics-order.html needs one.
//
// Every amount shown here (subtotal, service charge, delivery, total) is a
// client-side preview only -- the server recomputes and enforces all of it
// from scratch in POST /api/checkout (stock, channel eligibility, the 10%
// service charge, the forced AED 25 delivery -- waived via MEDICSDELIVERY on
// pitch_side_order_in, but compulsory and actually charged on
// medics_order_form), so nothing here is trusted for the actual charge.
function createBasket(options) {
  const {
    channel,
    productsContainerId,
    cartListId,
    subtotalId,
    serviceChargeRowId,
    serviceChargeId,
    deliveryRowId,
    deliveryId,
    totalId,
    checkoutBtnId,
    paypalButtonContainerId,
    errorId,
    getDeliveryFeeCents, // () => number
    getCustomer, // () => { email, customerName, customerPhone, customerAddress }
    validateBeforeCheckout, // optional: () => string | null (error message, or null if OK)
  } = options;

  const cart = []; // { variantId, quantity, priceCents, label, maxStock }

  function money(cents) {
    return `AED ${(cents / 100).toFixed(2)}`;
  }

  function computeServiceChargeCents(subtotalCents) {
    return Math.round((subtotalCents * 0.1) / 100) * 100;
  }

  // One card per product with a variant dropdown (like the main store's
  // public/app.js), not one card per variant -- the "order in" list alone is
  // ~150 variants across ~19 products (sales/order-forms.md: "49 lines / 136
  // pack options"), and a flat per-variant list makes for an unusable,
  // extremely long page. A sold-out variant stays in its product's dropdown
  // (shown, disabled) rather than disappearing, so it's still visible that
  // it's out of stock rather than just missing; a product where every
  // variant is sold out is shown collapsed/disabled as a whole.
  async function loadProducts() {
    const res = await fetch(`/api/products?channel=${encodeURIComponent(channel)}`);
    const products = await res.json();
    const container = document.getElementById(productsContainerId);
    container.innerHTML = '';

    if (products.length === 0) {
      container.innerHTML = '<p>Nothing currently listed on this form.</p>';
      return;
    }

    for (const product of products) {
      const allSoldOut = product.variants.every((v) => v.stock <= 0);
      const div = document.createElement('div');
      div.className = allSoldOut ? 'product out-of-stock' : 'product';

      const variantOptions = product.variants
        .map((v) => {
          const soldOut = v.stock <= 0;
          const label = `${v.name} — AED ${(v.price_cents / 100).toFixed(2)}${soldOut ? ' (sold out)' : ` (${v.stock} available)`}`;
          return `<option value="${v.id}" data-price="${v.price_cents}" data-stock="${v.stock}" ${soldOut ? 'disabled' : ''}>${label}</option>`;
        })
        .join('');

      const thumb = product.image_url
        ? `<img class="product-thumb" src="${product.image_url}" alt="${product.name}" loading="lazy" onerror="this.remove()" />`
        : '';

      div.innerHTML = `
        ${thumb}
        <div class="product-info">
          <h3>${product.name}${allSoldOut ? '<span class="sold-out-tag">SOLD OUT</span>' : ''}</h3>
          <select class="variant-select" ${allSoldOut ? 'disabled' : ''}>${variantOptions}</select>
          <input type="number" class="qty" value="1" min="1" style="width:60px" ${allSoldOut ? 'disabled' : ''} />
          <button class="add-btn" ${allSoldOut ? 'disabled' : ''}>${allSoldOut ? 'Sold out' : 'Add to basket'}</button>
        </div>
      `;

      if (!allSoldOut) {
        div.querySelector('.add-btn').addEventListener('click', () => {
          const select = div.querySelector('.variant-select');
          const option = select.selectedOptions[0];
          const stock = Number(option.dataset.stock);
          if (stock <= 0) return; // guards a disabled option somehow being selected
          const qty = Number(div.querySelector('.qty').value) || 1;
          addToCart(Number(select.value), qty, Number(option.dataset.price), `${product.name} — ${option.textContent.split(' — AED')[0]}`, stock);
        });
      }

      container.appendChild(div);
    }
  }

  function addToCart(variantId, quantity, priceCents, label, maxStock) {
    const existing = cart.find((i) => i.variantId === variantId);
    if (existing) {
      existing.quantity = Math.min(existing.quantity + quantity, maxStock);
    } else {
      cart.push({ variantId, quantity: Math.min(quantity, maxStock), priceCents, label, maxStock });
    }
    renderCart();
  }

  function removeFromCart(variantId) {
    const idx = cart.findIndex((i) => i.variantId === variantId);
    if (idx >= 0) cart.splice(idx, 1);
    renderCart();
  }

  function renderCart() {
    const list = document.getElementById(cartListId);
    list.innerHTML = '';
    let subtotalCents = 0;
    for (const item of cart) {
      subtotalCents += item.priceCents * item.quantity;
      const li = document.createElement('li');
      li.className = 'cart-item';
      li.innerHTML = `
        <span class="cart-item-label">${item.label} × ${item.quantity}</span>
        <span class="cart-item-price">${money(item.priceCents * item.quantity)}</span>
      `;
      const removeBtn = document.createElement('button');
      removeBtn.className = 'cart-item-remove';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => removeFromCart(item.variantId));
      li.appendChild(removeBtn);
      list.appendChild(li);
    }

    document.getElementById(subtotalId).textContent = money(subtotalCents);

    let serviceChargeCents = 0;
    if (serviceChargeId) {
      serviceChargeCents = subtotalCents > 0 ? computeServiceChargeCents(subtotalCents) : 0;
      document.getElementById(serviceChargeId).textContent = money(serviceChargeCents);
      if (serviceChargeRowId) {
        document.getElementById(serviceChargeRowId).style.display = subtotalCents > 0 ? '' : 'none';
      }
    }

    const deliveryFeeCents = getDeliveryFeeCents ? getDeliveryFeeCents() : 0;
    if (deliveryId) {
      document.getElementById(deliveryId).textContent = money(deliveryFeeCents);
      if (deliveryRowId) {
        document.getElementById(deliveryRowId).style.display = deliveryFeeCents > 0 ? '' : 'none';
      }
    }

    const totalCents = subtotalCents + serviceChargeCents + deliveryFeeCents;
    document.getElementById(totalId).textContent = money(totalCents);
    document.getElementById(checkoutBtnId).disabled = cart.length === 0;
    if (paypalButtonContainerId) {
      const paypalContainer = document.getElementById(paypalButtonContainerId);
      if (paypalContainer) paypalContainer.style.display = cart.length === 0 ? 'none' : '';
    }
  }

  document.getElementById(checkoutBtnId).addEventListener('click', async () => {
    const errorEl = errorId ? document.getElementById(errorId) : null;
    if (errorEl) errorEl.textContent = '';

    if (validateBeforeCheckout) {
      const problem = validateBeforeCheckout();
      if (problem) {
        if (errorEl) errorEl.textContent = problem;
        else alert(problem);
        return;
      }
    }

    const customer = getCustomer ? getCustomer() : {};
    const checkoutBtn = document.getElementById(checkoutBtnId);
    checkoutBtn.disabled = true;
    checkoutBtn.textContent = 'Starting checkout…';

    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: cart.map(({ variantId, quantity }) => ({ variantId, quantity })),
          channel,
          deliveryFeeCents: getDeliveryFeeCents ? getDeliveryFeeCents() : 0,
          ...customer,
        }),
      });
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      } else {
        if (errorEl) errorEl.textContent = data.error || 'Something went wrong starting checkout.';
        else alert(data.error || 'Something went wrong starting checkout.');
        checkoutBtn.disabled = false;
        checkoutBtn.textContent = 'Checkout this basket';
      }
    } catch (err) {
      if (errorEl) errorEl.textContent = 'Could not reach the server. Please try again.';
      checkoutBtn.disabled = false;
      checkoutBtn.textContent = 'Checkout this basket';
    }
  });

  loadProducts();

  if (paypalButtonContainerId) {
    renderPaypalButton(
      paypalButtonContainerId,
      () => ({
        items: cart.map(({ variantId, quantity }) => ({ variantId, quantity })),
        channel,
        deliveryFeeCents: getDeliveryFeeCents ? getDeliveryFeeCents() : 0,
        ...(getCustomer ? getCustomer() : {}),
      }),
      { errorId, validateBeforeCheckout }
    );
  }

  return { renderCart };
}
