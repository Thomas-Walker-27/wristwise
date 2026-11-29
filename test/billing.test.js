import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { PGlite } from '@electric-sql/pglite';
import { initialize } from '../lib/database.js';
import { digest } from '../lib/passwords.js';
import { initializeBilling, subscriptionAccess } from '../lib/subscriptions.js';
import { createBillingHandler } from '../lib/billing.js';
import { createWebhookHandler } from '../lib/stripe-webhook.js';
import { createRecommendationsHandler } from '../lib/recommendations.js';
import { stripeClient, billingConfig, isProPrice } from '../lib/stripe.js';

const price = { id: 'price_pro', active: true, livemode: false, currency: 'usd', unit_amount: 999, type: 'recurring', recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } };
const signingSecret = 'whsec_local_test_only';
const sdk = new Stripe('sk_test_local_placeholder');
const config = { priceId: price.id, origin: 'http://localhost:3000' };
function response() { return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(n) { this.code = n; return this; }, json(data) { this.data = data; } }; }
async function fixture() {
  const db = new PGlite(); await initialize(db); await initializeBilling(db);
  const user = { id: randomUUID(), email: 'one@example.com' }, demo = { id: randomUUID(), email: 'demo@demo.com' };
  for (const [i, account] of [user, demo].entries()) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [account.id, account.email, 'unused']);
    await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 day')", [digest((i ? 'b' : 'a').repeat(64)), account.id]);
  }
  return { db, user, demo };
}
function req(method = 'GET', token = 'a'.repeat(64), extra = {}) {
  return { url: '/api/billing', method, headers: { host: 'localhost:3000', origin: 'http://localhost:3000', 'content-type': 'application/json', cookie: `wristwise_session=${token}`, ...extra }, body: { user_id: 'attacker', email: 'attacker@example.com', price: 'price_attacker', premium: true } };
}
test('checkout requires a real session and same origin, uses the trusted user/price, reuses checkout, and bypasses demo payment', async () => {
  const { db, user } = await fixture();
  try {
    let creates = 0, customerParams, checkoutParams, idem, listed = [];
    const session = { id: 'cs_test_one', livemode: false, status: 'open', url: 'https://checkout.stripe.com/c/pay/test' };
    const stripe = {
      prices: { retrieve: async id => { assert.equal(id, price.id); return price; } },
      customers: { create: async params => { customerParams = params; return { id: 'cus_test_one', livemode: false }; } },
      subscriptions: { list: async () => ({ data: listed, has_more: false }) },
      checkout: { sessions: { retrieve: async () => session, create: async (params, options) => { creates++; checkoutParams = params; idem = options.idempotencyKey; return session; } } }
    };
    const handler = createBillingHandler(() => db, () => stripe, () => config);
    async function call(request) { const res = response(); await handler(request, res); return res; }
    assert.equal((await call(req('POST', ''))).code, 401);
    assert.equal((await call(req('POST', undefined, { origin: 'https://evil.example' }))).code, 403);
    assert.equal((await call(req('POST', undefined, { 'content-type': 'text/plain' }))).code, 415);
    assert.equal((await call(req())).data.premium, false);
    assert.equal((await call(req('GET', 'b'.repeat(64)))).data.status, 'demo');
    assert.equal((await call(req('POST', 'b'.repeat(64)))).code, 409); assert.equal(creates, 0);
    const result = await call(req('POST')); assert.equal(result.code, 200); assert.equal(result.data.url, session.url);
    assert.deepEqual(customerParams, { email: user.email, metadata: { user_id: user.id } });
    assert.equal(checkoutParams.mode, 'subscription'); assert.deepEqual(checkoutParams.line_items, [{ price: price.id, quantity: 1 }]);
    assert.deepEqual(checkoutParams.allowed_payment_method_types, ['card']); assert.equal(checkoutParams.subscription_data.metadata.user_id, user.id);
    assert.equal(checkoutParams.success_url, 'http://localhost:3000/account.html?checkout=success');
    const firstKey = idem;
    assert.notEqual(firstKey, `wristwise-checkout-${user.id}-first`);
    assert.equal((await db.query('SELECT * FROM billing_accounts')).rows[0].customer_id, 'cus_test_one');
    await call(req('POST')); assert.equal(creates, 1);
    listed = [{ status: 'active' }]; assert.equal((await call(req('POST'))).code, 409);
    listed = []; session.status = 'expired'; await call(req('POST')); assert.equal(creates, 2); assert.notEqual(idem, firstKey);
    await db.query("UPDATE sessions SET expires_at = NOW() - INTERVAL '1 day'");
    assert.equal((await call(req('POST'))).code, 401);
  } finally { await db.close(); }
});

test('checkout avoids the legacy idempotency collision and safely retries after a database save failure', async () => {
  const { db, user } = await fixture();
  try {
    await db.query('INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2)', [user.id, 'cus_test_one']);
    const legacyKey = `wristwise-checkout-${user.id}-first`;
    const requests = new Map([[legacyKey, 'old payment_method_types request']]);
    const keys = []; let created = 0, failSave = true;
    const session = { id: 'cs_test_retry', livemode: false, status: 'open', url: 'https://checkout.stripe.com/c/pay/test' };
    const stripe = {
      prices: { retrieve: async () => price },
      subscriptions: { list: async () => ({ data: [], has_more: false }) },
      checkout: { sessions: { create: async (params, { idempotencyKey }) => {
        keys.push(idempotencyKey);
        const body = JSON.stringify(params);
        if (requests.has(idempotencyKey) && requests.get(idempotencyKey) !== body) {
          throw Object.assign(new Error('Request parameters changed'), { type: 'StripeIdempotencyError' });
        }
        if (!requests.has(idempotencyKey)) { requests.set(idempotencyKey, body); created++; }
        return session;
      } } }
    };
    const wrappedDb = { query: async (sql, values) => {
      if (sql.startsWith('UPDATE billing_accounts SET checkout_session_id') && failSave) { failSave = false; throw new Error('Temporary save failure'); }
      return db.query(sql, values);
    } };
    const handler = createBillingHandler(() => wrappedDb, () => stripe, () => config);
    const first = response(); await handler(req('POST'), first);
    assert.equal(first.code, 503); assert.equal(first.data.code, 'database_unavailable');
    assert.equal((await subscriptionAccess(db, user)).premium, false);
    const retry = response(); await handler(req('POST'), retry);
    assert.equal(retry.code, 200); assert.equal(retry.data.url, session.url);
    assert.equal(keys.length, 2); assert.equal(keys[0], keys[1]); assert.notEqual(keys[0], legacyKey);
    assert.equal(created, 1); assert.equal(requests.size, 2);
    assert.equal((await db.query('SELECT checkout_session_id FROM billing_accounts')).rows[0].checkout_session_id, session.id);
  } finally { await db.close(); }
});

test('real Stripe SDK serializes an Endive-compatible card-only recurring Checkout request', async () => {
  const { db, user } = await fixture();
  try {
    await db.query('INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2)', [user.id, 'cus_test_one']);
    let checkoutBody, checkoutVersion;
    // Mock only HTTP transport. Use the installed SDK's real serialization and API version.
    const stripe = new Stripe('sk_test_local_placeholder', {
      maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(async (url, options) => {
        const path = new URL(url).pathname;
        let data, status = 200;
        if (path === `/v1/prices/${price.id}`) data = price;
        else if (path === '/v1/subscriptions') data = { object: 'list', data: [], has_more: false };
        else if (path === '/v1/checkout/sessions') {
          checkoutBody = new URLSearchParams(options.body);
          checkoutVersion = new Headers(options.headers).get('stripe-version');
          // Stripe Endive removed the legacy parameter; its presence must fail this flow.
          if ([...checkoutBody.keys()].some(key => key.startsWith('payment_method_types'))) {
            status = 400; data = { error: { type: 'invalid_request_error', param: 'payment_method_types', message: 'payment_method_types is no longer supported' } };
          } else data = { id: 'cs_test_serialized', livemode: false, url: 'https://checkout.stripe.com/c/pay/test' };
        } else throw new Error('Unexpected Stripe API path in test');
        return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
      })
    });
    const handler = createBillingHandler(() => db, () => stripe, () => config);
    const res = response(); await handler(req('POST'), res);
    assert.equal(res.code, 200);
    assert.equal(checkoutVersion, '2026-11-18.endive');
    assert.equal(checkoutBody.get('allowed_payment_method_types[0]'), 'card');
    assert.equal(checkoutBody.get('mode'), 'subscription');
    assert.equal(checkoutBody.get('line_items[0][price]'), price.id);
    assert.equal(checkoutBody.get('subscription_data[metadata][user_id]'), user.id);
    assert.equal((await db.query('SELECT checkout_session_id FROM billing_accounts')).rows[0].checkout_session_id, 'cs_test_serialized');
  } finally { await db.close(); }
});

test('signed webhooks persist only verified paid access, handle replay, renewal failure, cancellation, wrong price, and retries', async () => {
  const { db, user, demo } = await fixture();
  try {
    await db.query('INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2)', [user.id, 'cus_test_one']);
    const end = Math.floor(Date.now() / 1000) + 86400;
    let sub = { id: 'sub_test_one', customer: 'cus_test_one', livemode: false, status: 'active', metadata: { user_id: user.id },
      items: { data: [{ quantity: 1, price, current_period_end: end }] },
      latest_invoice: { livemode: false, status: 'open', amount_paid: 0, amount_remaining: 999,
        lines: { data: [{ amount: 999, pricing: { price_details: { price: price.id } }, period: { end } }] } } };
    let retrieved = 0;
    const stripe = { webhooks: sdk.webhooks, subscriptions: { retrieve: async () => { retrieved++; return sub; } } };
    const handler = createWebhookHandler(() => db, () => stripe, () => ({ signingSecret, priceId: price.id }));
    async function deliver(type = 'invoice.paid', created = 100, options = {}) {
      const object = type.startsWith('customer.subscription.') ? { id: sub.id } : { parent: { subscription_details: { subscription: sub.id } } };
      const payload = JSON.stringify({ id: `evt_${created}`, created, type, livemode: false, data: { object }, ...options.event });
      const request = Readable.from([Buffer.from(options.body || payload)]);
      request.method = 'POST'; request.headers = { 'stripe-signature': options.badSignature ? 'bad' : sdk.webhooks.generateTestHeaderString({ payload, secret: signingSecret }) };
      const res = response(); await handler(request, res); return res;
    }
    assert.equal((await deliver(undefined, undefined, { badSignature: true })).code, 400);
    assert.equal((await deliver(undefined, undefined, { body: '{}' })).code, 400);
    assert.equal((await deliver(undefined, undefined, { event: { livemode: true } })).code, 400); assert.equal(retrieved, 0);
    assert.equal((await deliver()).code, 200); assert.equal((await subscriptionAccess(db, user)).premium, false); // Active alone is insufficient.
    sub.latest_invoice.status = 'paid'; sub.latest_invoice.amount_paid = 999; sub.latest_invoice.amount_remaining = 0;
    assert.equal((await deliver('invoice.paid', 101)).code, 200);
    assert.deepEqual(await subscriptionAccess(db, user), { premium: true, status: 'active', requestLimit: 50 });
    await deliver('invoice.paid', 101); assert.equal((await db.query('SELECT * FROM subscriptions')).rows.length, 1);
    assert.equal((await subscriptionAccess(db, { id: randomUUID(), email: 'other@example.com' })).premium, false);
    sub.status = 'past_due'; await deliver('invoice.payment_failed', 102); assert.equal((await subscriptionAccess(db, user)).premium, false);
    sub.status = 'active'; await deliver('invoice.paid', 103); assert.equal((await subscriptionAccess(db, user)).premium, true);
    sub.items.data[0].price = { ...price, id: 'price_wrong' }; await deliver('customer.subscription.updated', 104); assert.equal((await subscriptionAccess(db, user)).premium, false);
    sub.items.data[0].price = price; await deliver('invoice.paid', 105);
    await db.query("UPDATE subscriptions SET paid_through = NOW() - INTERVAL '1 day'"); assert.equal((await subscriptionAccess(db, user)).premium, false);
    sub.status = 'canceled'; await deliver('customer.subscription.deleted', 106); assert.equal((await subscriptionAccess(db, user)).status, 'canceled');
    sub.status = 'active'; await deliver('invoice.paid', 100); assert.equal((await subscriptionAccess(db, user)).premium, false); // Older event cannot overwrite cancellation.
    sub.customer = 'cus_wrong'; assert.equal((await deliver('invoice.paid', 107)).code, 503);
    assert.equal((await subscriptionAccess(db, demo)).premium, true);
    const broken = createWebhookHandler(() => { throw new Error('private database URL'); }, () => stripe, () => ({ signingSecret, priceId: price.id }));
    const payload = JSON.stringify({ type: 'invoice.paid', livemode: false, created: 200, data: { object: { subscription: sub.id } } });
    const request = Readable.from([payload]); request.method = 'POST'; request.headers = { 'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret: signingSecret }) };
    const res = response(); await broken(request, res); assert.equal(res.code, 503); assert.ok(!JSON.stringify(res.data).includes('private'));
  } finally { await db.close(); }
});

test('Pro and demo allowance is enforced on the recommendation server, while client claims grant nothing', async () => {
  const { db, user } = await fixture();
  try {
    const handler = createRecommendationsHandler(() => db, async () => ({ watches: [] }));
    const preferences = { minBudget: 100, maxBudget: 500, style: 'Everyday', premium: true };
    async function call(token = 'a'.repeat(64)) { const request = req('POST', token); request.body = preferences; const res = response(); await handler(request, res); return res; }
    await db.query("INSERT INTO auth_limits (key, count, resets_at) VALUES ($1, 10, NOW() + INTERVAL '1 day'), ($2, 10, NOW() + INTERVAL '1 day')", [digest(`recommendations:${user.id}`), digest(`recommendations:${(await db.query("SELECT id FROM users WHERE email = 'demo@demo.com'")).rows[0].id}`)]);
    assert.equal((await call()).code, 429); assert.equal((await call('b'.repeat(64))).code, 201);
    await db.query("INSERT INTO subscriptions (subscription_id, user_id, customer_id, status, paid_through, event_created) VALUES ('sub_paid', $1, 'cus_one', 'active', NOW() + INTERVAL '1 day', 100)", [user.id]);
    assert.equal((await call()).code, 201);
    await db.query('UPDATE auth_limits SET count = 50'); assert.equal((await call()).code, 429); assert.equal((await call('b'.repeat(64))).code, 429);
    await db.query("UPDATE subscriptions SET status = 'canceled'"); assert.equal((await call()).code, 429);
  } finally { await db.close(); }
});

test('configuration rejects live keys and incorrect recurring prices', () => {
  const old = { key: process.env.STRIPE_SECRET_KEY, price: process.env.STRIPE_PRICE_ID, url: process.env.APP_URL, vercel: process.env.VERCEL };
  try {
    process.env.STRIPE_SECRET_KEY = '  sk_live_placeholder\n'; assert.throws(stripeClient, { code: 'stripe_test_key_required' });
    process.env.STRIPE_SECRET_KEY = '  sk_test_placeholder\n'; assert.ok(stripeClient());
    process.env.STRIPE_PRICE_ID = ` ${price.id}\n`; process.env.APP_URL = ' https://wristwiser.vercel.app/\n';
    assert.deepEqual(billingConfig(), { priceId: price.id, origin: 'https://wristwiser.vercel.app' });
    process.env.STRIPE_PRICE_ID = 'prod_example'; assert.throws(billingConfig, { code: 'stripe_price_id_invalid' });
    process.env.STRIPE_PRICE_ID = price.id;
    for (const url of ['', '"https://wristwiser.vercel.app"', 'https://example.com/path', 'https://example.com?x=y', 'https://user:password@example.com']) {
      process.env.APP_URL = url; assert.throws(billingConfig, { code: 'app_url_invalid' });
    }
    process.env.APP_URL = 'http://localhost:3000'; process.env.VERCEL = '1'; assert.throws(billingConfig, { code: 'app_url_invalid' });
    delete process.env.VERCEL; assert.equal(billingConfig().origin, 'http://localhost:3000');
    assert.ok(isProPrice(price, price.id));
    for (const change of [{ livemode: true }, { unit_amount: 9999 }, { currency: 'eur' }, { recurring: { interval: 'year' } }]) assert.equal(isProPrice({ ...price, ...change }, price.id), false);
  } finally {
    for (const [name, value] of [['STRIPE_SECRET_KEY', old.key], ['STRIPE_PRICE_ID', old.price], ['APP_URL', old.url], ['VERCEL', old.vercel]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('checkout failures identify Stripe/Neon/configuration stages without leaking exception details or granting access', async t => {
  const { db, user } = await fixture();
  const log = t.mock.method(console, 'error', () => {});
  const privateValue = 'do-not-log-sensitive-value';
  try {
    let failure, returnedPrice = price;
    const stripe = { prices: { retrieve: async () => { if (failure) throw failure; return returnedPrice; } } };
    const handler = createBillingHandler(() => db, () => stripe, () => config);
    async function call(target = handler, method = 'POST') {
      const res = response(); await target(req(method), res);
      assert.equal(res.code, 503);
      assert.ok(!JSON.stringify([res.data, log.mock.calls]).includes(privateValue));
      return { res, diagnostic: log.mock.calls.at(-1).arguments[1] };
    }
    failure = Object.assign(new Error(privateValue), { type: 'StripeAuthenticationError', code: 'api_key_expired', raw: { key: privateValue } });
    let result = await call();
    assert.deepEqual(result.diagnostic, { stage: 'stripe_price_lookup', code: 'stripe_authentication_failed', stripeCode: 'api_key_expired' });
    assert.equal(result.res.data.code, 'stripe_authentication_failed');
    failure = Object.assign(new Error(privateValue), { type: 'StripeInvalidRequestError', code: 'resource_missing' });
    assert.equal((await call()).diagnostic.code, 'stripe_resource_missing');
    failure = Object.assign(new Error(privateValue), { type: 'StripePermissionError', code: privateValue });
    assert.deepEqual((await call()).diagnostic, { stage: 'stripe_price_lookup', code: 'stripe_permission_denied' });
    failure = null; returnedPrice = { ...price, unit_amount: 1000 };
    assert.deepEqual((await call()).diagnostic, { stage: 'stripe_price_validation', code: 'stripe_price_invalid' });
    assert.equal((await subscriptionAccess(db, user)).premium, false);
    assert.equal((await db.query('SELECT * FROM billing_accounts')).rows.length, 0);
    const brokenConfig = createBillingHandler(() => db, () => stripe, () => { throw Object.assign(new Error(privateValue), { code: 'app_url_invalid' }); });
    assert.deepEqual((await call(brokenConfig)).diagnostic, { stage: 'stripe_configuration', code: 'app_url_invalid' });
    const brokenDb = createBillingHandler(() => { throw Object.assign(new Error(privateValue), { code: '42501' }); });
    assert.deepEqual((await call(brokenDb, 'GET')).diagnostic, { stage: 'database_initialize', code: 'database_permission_denied' });
    returnedPrice = price;
    await db.query('INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2)', [user.id, 'cus_other_sandbox']);
    stripe.subscriptions = { list: async () => { throw Object.assign(new Error(privateValue), { type: 'StripeInvalidRequestError', code: 'resource_missing' }); } };
    assert.deepEqual((await call()).diagnostic, { stage: 'stripe_subscription_lookup', code: 'stripe_resource_missing', stripeCode: 'resource_missing' });
    assert.equal((await db.query('SELECT customer_id FROM billing_accounts')).rows[0].customer_id, 'cus_other_sandbox'); // Do not erase billing history to hide a mismatch.
  } finally { await db.close(); }
});
