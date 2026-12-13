// Shared PayPal Buttons wiring (Phase H), used by the main store (app.js)
// and both order-form baskets (order-form.js, via pitch-side.js/
// medics-order.js). PayPal is strictly additive alongside Stripe's existing
// "Checkout" button -- GET /api/config/paypal tells us whether the server
// has PAYPAL_CLIENT_ID/PAYPAL_CLIENT_SECRET configured at all; when it
// doesn't, renderPaypalButton() quietly does nothing rather than showing a
// broken button. No build step/bundler here (same as every other page
// script in this project), so this just defines a global function.
//
// getCheckoutPayload() must return the exact same request body shape
// POST /api/checkout (Stripe) is sent -- the server's resolveCheckoutRequest()
// is what actually prices and validates the cart for either rail, so both
// buttons can never quietly disagree on what something costs.

let paypalConfigPromise = null;
let paypalSdkLoadPromise = null;

function fetchPaypalConfig() {
  if (!paypalConfigPromise) {
    paypalConfigPromise = fetch('/api/config/paypal').then((r) => r.json());
  }
  return paypalConfigPromise;
}

function loadPaypalSdk(clientId, currency) {
  if (!paypalSdkLoadPromise) {
    paypalSdkLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(clientId)}&currency=${encodeURIComponent(currency)}&intent=capture`;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('Could not load the PayPal SDK'));
      document.head.appendChild(script);
    });
  }
  return paypalSdkLoadPromise;
}

// Mounts a PayPal Buttons instance into containerId once, immediately
// (there's no build step forcing this to wait for products to load --
// createOrder reads the cart lazily, at click time, via the getCheckoutPayload
// callback, so it's always up to date even though the button itself was
// rendered against an empty cart on page load).
//
// options.errorId, if given, is the id of a <p class="error-text"> element
// to show errors in (same one the page's Stripe "Checkout" button already
// uses) instead of a native alert() -- matches how order-form.js already
// handles its own checkout errors.
// options.validateBeforeCheckout, if given, is called before ever hitting
// the server (same check the Stripe button already runs first) -- returns
// an error string to cancel, or null/undefined to proceed. Without this, a
// customer could click the PayPal button and skip past required details
// (name, delivery address) that the Stripe button's own validation
// enforces on the same page.
async function renderPaypalButton(containerId, getCheckoutPayload, options = {}) {
  const { errorId, validateBeforeCheckout } = options;
  const container = document.getElementById(containerId);
  if (!container) return;

  function showError(message) {
    const errorEl = errorId ? document.getElementById(errorId) : null;
    if (errorEl) errorEl.textContent = message;
    else alert(message);
  }

  let config;
  try {
    config = await fetchPaypalConfig();
  } catch (err) {
    return; // Can't even ask if PayPal is on -- just don't show it.
  }
  if (!config.enabled) {
    // Remove the box entirely (rather than just leaving it empty) so the
    // cart-change handlers that toggle its visibility by id can't
    // accidentally un-hide an empty box later -- a subsequent
    // getElementById(containerId) simply finds nothing, which the cart
    // renderers already guard against.
    container.remove();
    return;
  }

  try {
    await loadPaypalSdk(config.clientId, config.currency);
  } catch (err) {
    console.error(err);
    return;
  }

  // A plain "or" divider between the existing Stripe "Checkout" button and
  // this one -- lives inside the same container that gets removed/hidden
  // as a unit when PayPal isn't configured or the cart is empty, rather
  // than a static divider in the page's own HTML that would otherwise be
  // left dangling above an empty space.
  const divider = document.createElement('p');
  divider.className = 'or-divider';
  divider.textContent = 'or';
  container.appendChild(divider);

  // PayPal has no AED settlement currency at all -- every PayPal order is
  // actually created and charged in USD server-side (see AED_PER_USD_PEG in
  // src/paypal.ts), converted at the UAE's official fixed peg. Said here up
  // front rather than letting the customer discover a different currency
  // only once they're already inside PayPal's own popup; the exact amount
  // is still confirmed on PayPal's own screen before they approve anything.
  if (config.aedPerUsd) {
    const note = document.createElement('p');
    note.className = 'paypal-note';
    note.textContent = `PayPal charges in USD, converted at the official fixed rate (AED ${config.aedPerUsd} = USD 1.00) — the exact amount is shown before you approve.`;
    container.appendChild(note);
  }
  const buttonMount = document.createElement('div');
  container.appendChild(buttonMount);

  window.paypal
    .Buttons({
      style: { layout: 'vertical', color: 'black', shape: 'rect', label: 'paypal' },
      createOrder: async () => {
        if (errorId) {
          const errorEl = document.getElementById(errorId);
          if (errorEl) errorEl.textContent = '';
        }
        if (validateBeforeCheckout) {
          const problem = validateBeforeCheckout();
          if (problem) {
            // Thrown, not shown directly here -- onError below displays it,
            // so there's exactly one place that decides how an error reaches
            // the customer (inline text if this page has one, alert if not).
            throw new Error(problem);
          }
        }
        const res = await fetch('/api/checkout/paypal/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(getCheckoutPayload()),
        });
        const data = await res.json();
        if (!data.paypalOrderId) {
          // Surfaces the server's actual reason (e.g. "Only 2 left in
          // stock", "Cart is empty") rather than a generic message --
          // onError below shows whatever this Error's message is.
          throw new Error(data.error || 'Could not start PayPal checkout');
        }
        return data.paypalOrderId;
      },
      onApprove: async (data) => {
        const res = await fetch(`/api/checkout/paypal/${encodeURIComponent(data.orderID)}/capture`, {
          method: 'POST',
        });
        const result = await res.json();
        if (!result.ok) {
          showError(result.error || 'PayPal could not confirm this payment. Please try again.');
          return;
        }
        window.location.href = '/success.html';
      },
      onError: (err) => {
        console.error('PayPal checkout error:', err);
        showError((err && err.message) || 'Something went wrong with PayPal. Please try again, or use card checkout instead.');
      },
    })
    .render(buttonMount);
}
