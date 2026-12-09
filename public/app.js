const cart = [];

async function loadProducts() {
  const res = await fetch('/api/products');
  const products = await res.json();
  const container = document.getElementById('products');
  container.innerHTML = '';

  for (const product of products) {
    const div = document.createElement('div');
    div.className = 'product';
    const variantOptions = product.variants
      .map(
        (v) =>
          `<option value="${v.id}" data-price="${v.price_cents}">${v.name} — AED ${(v.price_cents / 100).toFixed(2)}</option>`
      )
      .join('');

    div.innerHTML = `
      <h3>${product.name}</h3>
      <p>${product.description ?? ''}</p>
      <select class="variant-select">${variantOptions}</select>
      <input type="number" class="qty" value="1" min="1" style="width:60px" />
      <button class="add-btn">Add to cart</button>
    `;

    div.querySelector('.add-btn').addEventListener('click', () => {
      const select = div.querySelector('.variant-select');
      const qty = Number(div.querySelector('.qty').value) || 1;
      const variantId = Number(select.value);
      const priceCents = Number(select.selectedOptions[0].dataset.price);
      const label = `${product.name} — ${select.selectedOptions[0].textContent}`;
      addToCart(variantId, qty, priceCents, label);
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

function renderCart() {
  const list = document.getElementById('cart-items');
  list.innerHTML = '';
  let total = 0;
  for (const item of cart) {
    total += item.priceCents * item.quantity;
    const li = document.createElement('li');
    li.textContent = `${item.label} × ${item.quantity}`;
    list.appendChild(li);
  }
  document.getElementById('cart-total').textContent = `AED ${(total / 100).toFixed(2)}`;
  document.getElementById('checkout-btn').disabled = cart.length === 0;
}

document.getElementById('checkout-btn').addEventListener('click', async () => {
  const res = await fetch('/api/checkout', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items: cart.map(({ variantId, quantity }) => ({ variantId, quantity })) }),
  });
  const data = await res.json();
  if (data.url) {
    window.location.href = data.url;
  } else {
    alert(data.error || 'Something went wrong starting checkout.');
  }
});

loadProducts();
