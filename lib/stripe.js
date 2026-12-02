import Stripe from 'stripe';
import { billingError } from './billing-errors.js';

export function stripeMode() {
  const mode = process.env.STRIPE_MODE?.trim() || 'test';
  if (!['test', 'live'].includes(mode)) throw billingError('stripe_mode_invalid');
  return mode;
}

export function billingPlan(mode = stripeMode()) {
  return mode === 'live' ? {
    mode, label: 'Get WristWise Pro — $1 one-time',
    description: 'Live payment · $1.00 USD, one-time. No subscription or recurring charge. Pro includes 50 AI recommendation requests per 24 hours.'
  } : {
    mode, label: 'Upgrade to WristWise Pro — $9.99/month',
    description: 'Stripe test mode · $9.99 USD/month, recurring. No real charges. Pro includes 50 AI recommendation requests per 24 hours.'
  };
}

export function stripeClient() {
  // Live keys require an explicit mode switch; mismatched keys always fail closed.
  const mode = stripeMode();
  const prefixes = mode === 'live' ? ['sk_live_', 'rk_live_'] : ['sk_test_', 'rk_test_'];
  // Vercel secrets can be write-only. Use an already saved backup without exposing it.
  // Prefer the primary key and only fall back when its type/mode is incorrect or missing.
  const key = [process.env.STRIPE_SECRET_KEY, process.env.STRIPE_SECRET_KEY_BACKUP]
    .map(value => value?.trim()).find(value => prefixes.some(prefix => value?.startsWith(prefix)));
  if (!key) throw billingError(mode === 'live' ? 'stripe_live_key_required' : 'stripe_test_key_required');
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

export function isLivePrice(price, priceId) {
  return price?.id === priceId && price.livemode === true && price.currency === 'usd' && price.unit_amount === 100 && price.type === 'one_time' && !price.recurring;
}
