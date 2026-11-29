import Stripe from 'stripe';
import { billingError } from './billing-errors.js';

export function stripeClient() {
  // Fail closed if someone accidentally configures a live key.
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key?.startsWith('sk_test_')) throw billingError('stripe_test_key_required');
  return new Stripe(key, { timeout: 15000, maxNetworkRetries: 1 });
}

export function stripePriceId() {
  const priceId = process.env.STRIPE_PRICE_ID?.trim();
  if (!/^price_[A-Za-z0-9]+$/.test(priceId || '')) throw billingError('stripe_price_id_invalid');
  return priceId;
}

export function billingConfig() {
  const priceId = stripePriceId();
  let url;
  try { url = new URL(process.env.APP_URL?.trim()); } catch { throw billingError('app_url_invalid'); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost')) ||
      (process.env.VERCEL && url.hostname === 'localhost')) throw billingError('app_url_invalid');
  return { priceId, origin: url.origin };
}

export function isProPrice(price, priceId) {
  return price?.id === priceId && price.livemode === false && price.currency === 'usd' && price.unit_amount === 999 &&
    price.type === 'recurring' && price.recurring?.interval === 'month' && price.recurring.interval_count === 1 && price.recurring.usage_type === 'licensed';
}
