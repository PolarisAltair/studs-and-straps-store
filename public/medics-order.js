// Phase D: public/medics-order.html -- a single basket, full boxes only
// (the medics_order_form channel tag already restricts the catalog to
// sealed-box lines -- see src/channels.json). AED 25 delivery is compulsory
// and always charged (not waived) -- Emil, 11 Dec 2026 -- enforced
// server-side in POST /api/checkout regardless of what's sent here.
createBasket({
  channel: 'medics_order_form',
  productsContainerId: 'medics-products',
  cartListId: 'medics-cart',
  subtotalId: 'medics-subtotal',
  deliveryId: 'medics-delivery',
  totalId: 'medics-total',
  checkoutBtnId: 'medics-checkout',
  paypalButtonContainerId: 'medics-paypal-button-container',
  errorId: 'medics-error',
  getDeliveryFeeCents: () => 2500,
  getCustomer: () => ({
    customerName: document.getElementById('cust-name').value.trim() || undefined,
    email: document.getElementById('cust-email').value.trim() || undefined,
    customerPhone: document.getElementById('cust-phone').value.trim() || undefined,
    customerAddress: document.getElementById('cust-address').value.trim() || undefined,
  }),
  validateBeforeCheckout: () => {
    if (!document.getElementById('cust-name').value.trim() && !document.getElementById('cust-email').value.trim()) {
      return 'Please enter at least a name or email before checking out.';
    }
    if (!document.getElementById('cust-address').value.trim()) {
      return 'Please enter a delivery address.';
    }
    return null;
  },
});
