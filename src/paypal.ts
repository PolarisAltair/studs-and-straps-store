// PayPal as a real payment rail (Phase H), alongside Stripe. Deliberately
// plain REST calls (Node's built-in fetch) rather than an SDK -- PayPal's
// own `@paypal/checkout-server-sdk` is the one this project would otherwise
// reach for, but PayPal itself has been winding it down in favour of either
// raw REST or its newer `@paypal/paypal-server-sdk`; the REST API itself
// (OAuth token, create order, capture order) is three small JSON calls, so
// there's nothing an SDK buys here that's worth pinning to a package that
// might not be maintained in another year.
//
// Same env-var-gated pattern as everything else in this app (ADMIN_KEY,
// Stripe, SMTP): unset PAYPAL_CLIENT_ID/PAYPAL_CLIENT_SECRET makes this
// quietly unusable rather than crashing anything -- paypalConfigured() is
// what the public config endpoint and the checkout routes check before
// doing anything.
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID || '';
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET || '';
const PAYPAL_ENV = process.env.PAYPAL_ENV === 'live' ? 'live' : 'sandbox';
const PAYPAL_BASE_URL = PAYPAL_ENV === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';

export function paypalConfigured(): boolean {
  return !!(PAYPAL_CLIENT_ID && PAYPAL_CLIENT_SECRET);
}

export function paypalClientId(): string {
  return PAYPAL_CLIENT_ID;
}

export function paypalEnvironment(): 'live' | 'sandbox' {
  return PAYPAL_ENV;
}

// PayPal has no AED settlement currency at all, for any merchant account,
// in any country -- confirmed against PayPal's own currency reference
// (AED only appears in their FX-quote list, never in the list of
// currencies an order/capture can actually be created in) and matches the
// real symptom: the checkout popup opens, then silently bounces back
// with no usable error. This is the same reason the existing manual
// PayPal sales already settle into a separate WIO USD account rather than
// AED (finance/invoice-numbering-system.md rule 16) -- PayPal simply can't
// hold or move AED.
//
// The fix is to charge every PayPal order in USD instead, converted from
// the AED total at the UAE's official USD peg -- 1 USD = AED 3.6725, fixed
// by the Central Bank since 1997. This is not a market rate that drifts
// day to day the way a floating pair would; it's a government-set
// constant, so hardcoding it here is exact, not an approximation that
// needs refreshing. (All other pricing -- the catalogue, Stripe, invoices,
// the admin UI, Taurus reports -- stays entirely in AED; this conversion
// exists only at the PayPal API boundary.)
export const AED_PER_USD_PEG = 3.6725;

export function aedCentsToUsdCents(aedCents: number): number {
  return Math.round(aedCents / AED_PER_USD_PEG);
}

// Client-credentials tokens are short-lived (PayPal's sandbox issues
// ~9-hour tokens) and fine to reuse across requests until they're close to
// expiring, rather than fetching a fresh one on every single checkout.
let cachedToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 10_000) return cachedToken.token;

  const basicAuth = Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${PAYPAL_BASE_URL}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) {
    throw new Error(`PayPal auth failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return cachedToken.token;
}

// referenceId is any string the caller wants echoed back in
// purchase_units[].reference_id on capture -- a free-form reconciliation
// aid, not something this module interprets.
//
// totalAedCents is the order's real total exactly as resolveCheckoutRequest
// computed it (in AED, matching every other part of this app) -- converted
// to USD here, at the PayPal API boundary, since that's the only currency
// PayPal can actually process for this account. See AED_PER_USD_PEG above.
export async function createPaypalOrder(totalAedCents: number, referenceId: string): Promise<string> {
  const token = await getAccessToken();
  const usdCents = aedCentsToUsdCents(totalAedCents);
  const res = await fetch(`${PAYPAL_BASE_URL}/v2/checkout/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        {
          reference_id: referenceId,
          amount: { currency_code: 'USD', value: (usdCents / 100).toFixed(2) },
        },
      ],
    }),
  });
  const data = (await res.json()) as { id?: string };
  if (!res.ok || !data.id) {
    throw new Error(`PayPal create-order failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data.id;
}

export async function capturePaypalOrder(paypalOrderId: string): Promise<{ status: string; raw: unknown }> {
  const token = await getAccessToken();
  const res = await fetch(`${PAYPAL_BASE_URL}/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const data = (await res.json()) as { status?: string };
  if (!res.ok) {
    throw new Error(`PayPal capture failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return { status: data.status || 'UNKNOWN', raw: data };
}
