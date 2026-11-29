import Stripe from 'stripe';

export function stripeClient() {
  // Fail closed if someone accidentally configures a live key.
  if (!process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')) throw new Error('Stripe test key required');
  return new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 15000, maxNetworkRetries: 1 });
}

export function billingConfig() {
  const priceId = process.env.STRIPE_PRICE_ID;
  const url = new URL(process.env.APP_URL);
  if (!priceId?.startsWith('price_') || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === 'localhost'))) throw new Error('Invalid billing configuration');
  return { priceId, origin: url.origin };
}

export function isProPrice(price, priceId) {
  return price?.id === priceId && price.livemode === false && price.currency === 'usd' && price.unit_amount === 999 &&
    price.type === 'recurring' && price.recurring?.interval === 'month' && price.recurring.interval_count === 1 && price.recurring.usage_type === 'licensed';
}
