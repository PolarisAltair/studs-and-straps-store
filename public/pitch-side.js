// Phase D: public/pitch-side.html -- two independent baskets sharing one
// "your details" panel (sales/order-forms.md: the page was restructured
// 11 Nov 2026 into two separately-paid sections so in-stock sales and
// items-to-order are always on separate orders/invoices).
function getCustomer() {
  return {
    customerName: document.getElementById('cust-name').value.trim() || undefined,
    email: document.getElementById('cust-email').value.trim() || undefined,
    customerPhone: document.getElementById('cust-phone').value.trim() || undefined,
    customerAddress: document.getElementById('cust-address').value.trim() || undefined,
  };
}

function needsName() {
  if (!document.getElementById('cust-name').value.trim() && !document.getElementById('cust-email').value.trim()) {
    return 'Please enter at least a name or email before checking out.';
  }
  return null;
}

const needsDeliveryCheckbox = document.getElementById('in-stock-needs-delivery');

const inStockBasket = createBasket({
  channel: 'pitch_side_in_stock',
  productsContainerId: 'in-stock-products',
  cartListId: 'in-stock-cart',
  subtotalId: 'in-stock-subtotal',
  serviceChargeRowId: 'in-stock-service-row',
  serviceChargeId: 'in-stock-service-charge',
  deliveryRowId: 'in-stock-delivery-row',
  deliveryId: 'in-stock-delivery',
  totalId: 'in-stock-total',
  checkoutBtnId: 'in-stock-checkout',
  paypalButtonContainerId: 'in-stock-paypal-button-container',
  errorId: 'in-stock-error',
  getDeliveryFeeCents: () => (needsDeliveryCheckbox.checked ? 2500 : 0),
  getCustomer,
  validateBeforeCheckout: () => {
    const nameProblem = needsName();
    if (nameProblem) return nameProblem;
    if (needsDeliveryCheckbox.checked && !document.getElementById('cust-address').value.trim()) {
      return 'Please enter a delivery address, or untick "needs delivery" to collect pitch-side.';
    }
    return null;
  },
});

needsDeliveryCheckbox.addEventListener('change', () => inStockBasket.renderCart());

createBasket({
  channel: 'pitch_side_order_in',
  productsContainerId: 'order-in-products',
  cartListId: 'order-in-cart',
  subtotalId: 'order-in-subtotal',
  totalId: 'order-in-total',
  checkoutBtnId: 'order-in-checkout',
  paypalButtonContainerId: 'order-in-paypal-button-container',
  errorId: 'order-in-error',
  // AED 25 is always charged then waived server-side (MEDICSDELIVERY) so the
  // customer's total is unaffected either way -- shown here as 0 since
  // that's what they actually pay.
  getDeliveryFeeCents: () => 0,
  getCustomer,
  validateBeforeCheckout: () => {
    const nameProblem = needsName();
    if (nameProblem) return nameProblem;
    if (!document.getElementById('cust-address').value.trim()) {
      return 'Please enter a delivery address — these items are ordered in and delivered to you.';
    }
    return null;
  },
});
