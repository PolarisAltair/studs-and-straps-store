const cart = [];

// Standard UAE delivery, included on every order placed through the main
// store (finance/invoice-numbering-system.md: "Store shipping: UAE only;
// 'Standard' AED 25 on every order"). There's no collection option here
// (that's only on the pitch-side page) -- the server forces this same
// amount server-side regardless of what's sent, so this is just what's
// shown to the customer before checkout.
const DELIVERY_FEE_CENTS = 2500;

function money(cents) {
  return `AED ${(cents / 100).toFixed(2)}`;
}

async function loadProducts() {
  const res = await fetch('/api/products');
  const products = await res.json();
  const container = document.getElementById('products');
  container.innerHTML = '';

  for (const product of products) {
    const div = document.createElement('div');
    div.className = 'product';
    const variantOptions = product.variants
      .map((v) => `<option value="${v.id}" data-price="${v.price_cents}">${v.name} — ${money(v.price_cents)}</option>`)
      .join('');

    const thumb = product.image_url
      ? `<img class="product-thumb" src="${product.image_url}" alt="${product.name}" loading="lazy" onerror="this.remove()" />`
      : '';

    div.innerHTML = `
      ${thumb}
      <div class="product-info">
        <h3>${product.name}</h3>
        <div class="product-description">${product.description ?? ''}</div>
        <select class="variant-select">${variantOptions}</select>
        <input type="number" class="qty" value="1" min="1" />
        <button class="add-btn">Add to cart</button>
      </div>
    `;

    div.querySelector('.add-btn').addEventListener('click', () => {
      const select = div.querySelector('.variant-select');
      const qty = Number(div.querySelector('.qty').value) || 1;
      const variantId = Number(select.value);
      const option = select.selectedOptions[0];
      const priceCents = Number(option.dataset.price);
      const variantName = option.textContent.split(' — AED')[0];
      addToCart(variantId, qty, priceCents, `${product.name} — ${variantName}`);
    });

    container.appendChild(div);
  }
}

function addToCart(variantId, quantity, priceCents, label) {
  const existing = cart.find((i) => i.variantId === variantId);
  if (existing) {
    existing.quantity += quantity;
  } else {
    cart.push({ variantId, quantity, priceCents, label });
  }
  renderCart();
}

function removeFromCart(variantId) {
  const idx = cart.findIndex((i) => i.variantId === variantId);
  if (idx >= 0) cart.splice(idx, 1);
  renderCart();
}

function renderCart() {
  const list = document.getElementById('cart-items');
  list.innerHTML = '';
  let subtotalCents = 0;
  for (const item of cart) {
    const lineTotal = item.priceCents * item.quantity;
    subtotalCents += lineTotal;
    const li = document.createElement('li');
    li.className = 'cart-item';
    li.innerHTML = `
      <span class="cart-item-label">${item.label} × ${item.quantity}</span>
      <span class="cart-item-price">${money(lineTotal)}</span>
    `;
    const removeBtn = document.createElement('button');
    removeBtn.className = 'cart-item-remove';
    removeBtn.textContent = 'Remove';
    removeBtn.addEventListener('click', () => removeFromCart(item.variantId));
    li.appendChild(removeBtn);
    list.appendChild(li);
  }

  const deliveryCents = cart.length > 0 ? DELIVERY_FEE_CENTS : 0;
  document.getElementById('cart-subtotal').textContent = money(subtotalCents);
  document.getElementById('cart-delivery').textContent = money(deliveryCents);
  document.getElementById('cart-total').textContent = money(subtotalCents + deliveryCents);
  document.getElementById('checkout-btn').disabled = cart.length === 0;
  const paypalContainer = document.getElementById('paypal-button-container');
  if (paypalContainer) paypalContainer.style.display = cart.length === 0 ? 'none' : '';
}

document.getElementById('checkout-btn').addEventListener('click', async () => {
  const checkoutBtn = document.getElementById('checkout-btn');
  checkoutBtn.disabled = true;
  checkoutBtn.textContent = 'Starting checkout…';
  try {
    const res = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: cart.map(({ variantId, quantity }) => ({ variantId, quantity })),
        deliveryFeeCents: DELIVERY_FEE_CENTS,
      }),
    });
    const data = await res.json();
    if (data.url) {
      window.location.href = data.url;
    } else {
      alert(data.error || 'Something went wrong starting checkout.');
      checkoutBtn.disabled = false;
      checkoutBtn.textContent = 'Checkout';
    }
  } catch (err) {
    alert('Could not reach the server. Please try again.');
    checkoutBtn.disabled = false;
    checkoutBtn.textContent = 'Checkout';
  }
});

loadProducts();

renderPaypalButton('paypal-button-container', () => ({
  items: cart.map(({ variantId, quantity }) => ({ variantId, quantity })),
  deliveryFeeCents: DELIVERY_FEE_CENTS,
}));
