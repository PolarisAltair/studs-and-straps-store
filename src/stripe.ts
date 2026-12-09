import Stripe from 'stripe';

const key = process.env.STRIPE_SECRET_KEY;
if (!key) {
  throw new Error('STRIPE_SECRET_KEY is not set — copy .env.example to .env and fill it in.');
}

export const stripe = new Stripe(key);
