import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import Stripe from 'stripe';
import { PGlite } from '@electric-sql/pglite';
import { initialize } from '../lib/database.js';
import { initializeBilling, subscriptionAccess } from '../lib/subscriptions.js';
import { digest } from '../lib/passwords.js';
import { stripeMode, stripeClient, isLivePrice } from '../lib/stripe.js';
import { createBillingHandler } from '../lib/billing.js';
import { createWebhookHandler } from '../lib/stripe-webhook.js';
import { createRecommendationsHandler } from '../lib/recommendations.js';

const price = { id: 'price_livepro', active: true, livemode: true, currency: 'usd', unit_amount: 100, type: 'one_time', recurring: null };
const config = { priceId: price.id, origin: 'https://wristwiser.vercel.app' };
const secret = 'whsec_live_unit_test_only';
const sdk = new Stripe('sk_test_local_placeholder');
const res = () => ({ setHeader() {}, status(n) { this.code = n; return this; }, json(data) { this.data = data; } });
const request = (method = 'GET', token = 'a', extra = {}) => ({ url: '/api/billing', method,
  headers: { host: 'wristwiser.vercel.app', origin: config.origin, 'content-type': 'application/json', cookie: `wristwise_session=${token.repeat(64)}`, ...extra },
  body: { user_id: 'attacker', price: 'price_wrong', amount: 0, premium: true } });
async function fixture() {
  const db = new PGlite(); await initialize(db); await initializeBilling(db);
  const user = { id: randomUUID(), email: 'live@example.com' }, demo = { id: randomUUID(), email: 'demo@demo.com' };
  for (const [i, account] of [user, demo].entries()) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [account.id, account.email, 'unused']);
    await db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 day')", [digest((i ? 'b' : 'a').repeat(64)), account.id]);
  }
  return { db, user, demo };
}

test('live mode requires explicit opt-in and matching live keys; public pricing needs no database or secrets', async () => {
  const saved = { mode: process.env.STRIPE_MODE, key: process.env.STRIPE_SECRET_KEY, backup: process.env.STRIPE_SECRET_KEY_BACKUP };
  try {
    delete process.env.STRIPE_SECRET_KEY_BACKUP;
    delete process.env.STRIPE_MODE; process.env.STRIPE_SECRET_KEY = 'sk_live_local_placeholder';
    assert.equal(stripeMode(), 'test'); assert.throws(stripeClient, { code: 'stripe_test_key_required' });
    for (const mode of ['test', 'live']) {
      process.env.STRIPE_MODE = ` ${mode} `;
      for (const prefix of [`sk_${mode}_`, `rk_${mode}_`]) {
        process.env.STRIPE_SECRET_KEY = ` ${prefix}local_placeholder\n`; assert.ok(stripeClient());
      }
      const otherMode = mode === 'live' ? 'test' : 'live';
      for (const key of [`sk_${otherMode}_local_placeholder`, `rk_${otherMode}_local_placeholder`, `pk_${mode}_local_placeholder`, 'whsec_local_placeholder', '']) {
        process.env.STRIPE_SECRET_KEY = key;
        assert.throws(stripeClient, { code: mode === 'live' ? 'stripe_live_key_required' : 'stripe_test_key_required' });
      }
    }
    process.env.STRIPE_MODE = 'typo'; assert.throws(stripeMode, { code: 'stripe_mode_invalid' });
    assert.equal(isLivePrice(price, price.id), true);
    for (const change of [{ livemode: false }, { unit_amount: 999 }, { currency: 'eur' }, { type: 'recurring' }, { recurring: { interval: 'month' } }]) {
      assert.equal(isLivePrice({ ...price, ...change }, price.id), false);
    }
    const handler = createBillingHandler(() => { throw Error('must not access database'); }, () => { throw Error('must not access Stripe'); }, () => config, () => 'live');
    const response = res(); await handler({ ...request(), url: '/api/billing?plan=1' }, response);
    assert.equal(response.code, 200); assert.equal(response.data.mode, 'live'); assert.match(response.data.label, /\$1 one-time/);
    assert.deepEqual(Object.keys(response.data).sort(), ['description', 'label', 'mode']);
  } finally {
    for (const [name, value] of [['STRIPE_MODE', saved.mode], ['STRIPE_SECRET_KEY', saved.key], ['STRIPE_SECRET_KEY_BACKUP', saved.backup]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('saved backup keys work without revealing them and cannot bypass mode or key-type checks', () => {
  const names = ['STRIPE_MODE', 'STRIPE_SECRET_KEY', 'STRIPE_SECRET_KEY_BACKUP'];
  const saved = names.map(name => process.env[name]);
  try {
    process.env.STRIPE_MODE = 'live';
    process.env.STRIPE_SECRET_KEY = 'whsec_misplaced_placeholder';
    process.env.STRIPE_SECRET_KEY_BACKUP = '  rk_live_local_placeholder\n';
    assert.ok(stripeClient());
    delete process.env.STRIPE_SECRET_KEY; assert.ok(stripeClient());
    for (const backup of ['', 'whsec_local_placeholder', 'pk_live_local_placeholder', 'sk_test_local_placeholder', 'rk_test_local_placeholder']) {
      process.env.STRIPE_SECRET_KEY_BACKUP = backup;
      assert.throws(stripeClient, { code: 'stripe_live_key_required' });
    }
    process.env.STRIPE_SECRET_KEY = 'sk_live_local_placeholder'; assert.ok(stripeClient());
    delete process.env.STRIPE_MODE; process.env.STRIPE_SECRET_KEY_BACKUP = 'rk_live_local_placeholder';
    assert.throws(stripeClient, { code: 'stripe_test_key_required' }); // Backups never implicitly turn live mode on.
    process.env.STRIPE_SECRET_KEY_BACKUP = 'rk_test_local_placeholder'; assert.ok(stripeClient());
  } finally {
    names.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; });
  }
});

test('live Checkout uses the real SDK payment request, isolates test customers, enforces price/auth, and reuses pending checkout', async () => {
  const { db, user } = await fixture();
  try {
    await db.query('INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2)', [user.id, 'cus_test_old']);
    await db.query("INSERT INTO subscriptions (subscription_id, user_id, customer_id, status, paid_through, event_created) VALUES ('sub_test_old', $1, 'cus_test_old', 'active', NOW() + INTERVAL '1 day', 1)", [user.id]);
    assert.equal((await subscriptionAccess(db, user, 'test')).premium, true);
    assert.equal((await subscriptionAccess(db, user, 'live')).premium, false);
    let body, customerBody, creates = 0, retrievedPrices = 0, returnedPrice = price, key;
    const session = { id: 'cs_live_one', livemode: true, mode: 'payment', customer: 'cus_live_one', status: 'open', url: 'https://checkout.stripe.com/c/pay/live' };
    const stripe = new Stripe('sk_live_local_placeholder', { maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(async (url, options) => {
        const path = new URL(url).pathname; let data;
        if (path === `/v1/prices/${price.id}`) { data = returnedPrice; retrievedPrices++; }
        else if (path === '/v1/customers') { customerBody = new URLSearchParams(options.body); data = { id: 'cus_live_one', livemode: true }; }
        else if (path === '/v1/checkout/sessions') {
          body = new URLSearchParams(options.body); key = new Headers(options.headers).get('idempotency-key'); creates++; data = session;
        } else if (path === '/v1/checkout/sessions/cs_live_one') data = session;
        else throw Error('Unexpected Stripe request');
        return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
      }) });
    const handler = createBillingHandler(() => db, () => stripe, () => config, () => 'live');
    async function call(req = request('POST')) { const response = res(); await handler(req, response); return response; }
    assert.equal((await call(request('POST', ''))).code, 401);
    assert.equal((await call(request('POST', 'a', { origin: 'https://evil.example' }))).code, 403);
    assert.equal((await call(request('POST', 'b'))).code, 409); assert.equal(retrievedPrices, 0);
    for (const change of [{ livemode: false }, { unit_amount: 999 }, { active: false }, { type: 'recurring' }]) {
      returnedPrice = { ...price, ...change }; assert.equal((await call()).data.code, 'stripe_price_invalid'); assert.equal(creates, 0);
    }
    returnedPrice = price; assert.equal((await call()).code, 200);
    assert.equal(body.get('mode'), 'payment'); assert.equal(body.get('allowed_payment_method_types[0]'), 'card');
    assert.equal(body.has('payment_method_types[0]'), false); assert.equal(body.has('subscription_data[metadata][user_id]'), false);
    assert.equal(body.get('line_items[0][price]'), price.id); assert.equal(body.get('line_items[0][quantity]'), '1');
    assert.equal(body.get('metadata[user_id]'), user.id); assert.equal(body.get('payment_intent_data[metadata][user_id]'), user.id);
    assert.equal(customerBody.get('email'), user.email); assert.equal(body.get('customer'), 'cus_live_one'); assert.match(key, /^wristwise-live-checkout-/);
    assert.equal((await db.query('SELECT * FROM billing_accounts')).rows[0].customer_id, 'cus_test_old');
    assert.equal((await db.query('SELECT * FROM live_billing_accounts')).rows[0].customer_id, 'cus_live_one');
    assert.equal((await call()).code, 200); assert.equal(creates, 1);
    session.status = 'complete'; assert.equal((await call()).code, 409); assert.equal(creates, 1);
    assert.equal((await call(request('GET'))).data.premium, false); // Checkout return alone grants nothing.
  } finally { await db.close(); }
});

test('live signed payments verify Stripe state, persist private access, enforce quotas, and handle refunds/replay safely', async () => {
  const { db, user, demo } = await fixture();
  const oldMode = process.env.STRIPE_MODE;
  try {
    process.env.STRIPE_MODE = 'live';
    await db.query('INSERT INTO live_billing_accounts (user_id, customer_id) VALUES ($1, $2)', [user.id, 'cus_live_one']);
    const good = { id: 'cs_live_one', livemode: true, mode: 'payment', customer: 'cus_live_one', metadata: { user_id: user.id }, client_reference_id: user.id,
      status: 'complete', payment_status: 'paid', currency: 'usd', amount_total: 100,
      payment_intent: { id: 'pi_live_one', livemode: true, status: 'succeeded', customer: 'cus_live_one', metadata: { user_id: user.id },
        amount: 100, amount_received: 100, currency: 'usd', latest_charge: { id: 'ch_live_one', livemode: true, paid: true, captured: true, amount: 100, currency: 'usd', payment_intent: 'pi_live_one', refunded: false, amount_refunded: 0 } } };
    let session = structuredClone(good), item = { price, quantity: 1, amount_total: 100, currency: 'usd' }, dbCalls = 0;
    const stripe = { webhooks: sdk.webhooks, checkout: { sessions: {
      retrieve: async (id, options) => { assert.equal(id, good.id); assert.deepEqual(options.expand, ['payment_intent.latest_charge']); return session; },
      listLineItems: async () => ({ data: [item], has_more: false })
    } } };
    const handler = createWebhookHandler(() => { dbCalls++; return db; }, () => stripe, () => ({ signingSecret: secret, priceId: price.id, mode: 'live' }));
    async function deliver(type = 'checkout.session.completed', options = {}, target = handler) {
      const object = type === 'charge.refunded' ? { payment_intent: 'pi_live_one' } : { id: good.id };
      const payload = JSON.stringify({ id: 'evt_live_one', created: 100, livemode: true, type, data: { object }, ...options.event });
      const req = Readable.from([options.body || payload]); req.method = 'POST';
      req.headers = { 'stripe-signature': sdk.webhooks.generateTestHeaderString({ payload, secret }) };
      const response = res(); await target(req, response); return response;
    }
    assert.equal((await deliver(undefined, { body: '{}' })).code, 400);
    assert.equal((await deliver(undefined, { event: { livemode: false } })).code, 400); assert.equal(dbCalls, 0);
    const rec = createRecommendationsHandler(() => db, async () => ({ watches: [] }));
    const preferences = { minBudget: 100, maxBudget: 500, style: 'Everyday' };
    async function recommend() { const response = res(); await rec({ ...request('POST'), body: preferences }, response); return response; }
    await db.query("INSERT INTO auth_limits (key, count, resets_at) VALUES ($1, 10, NOW() + INTERVAL '1 day')", [digest(`recommendations:${user.id}`)]);
    assert.equal((await recommend()).code, 429);
    session.payment_status = 'unpaid'; assert.equal((await deliver()).code, 200); assert.equal((await subscriptionAccess(db, user)).premium, false);
    const invalid = [s => { s.livemode = false; }, s => { s.amount_total = 999; }, s => { s.customer = 'cus_wrong'; },
      s => { s.payment_intent.status = 'processing'; }, s => { s.payment_intent.livemode = false; },
      s => { s.payment_intent.metadata.user_id = demo.id; }, s => { s.payment_intent.latest_charge.paid = false; }];
    for (const change of invalid) {
      session = structuredClone(good); change(session); assert.equal((await deliver()).code, 503); assert.equal((await subscriptionAccess(db, user)).premium, false);
    }
    session = structuredClone(good); item = { ...item, price: { ...price, id: 'price_wrong' } };
    assert.equal((await deliver()).code, 503); assert.equal((await subscriptionAccess(db, user)).premium, false);
    item.price = price; assert.equal((await deliver()).code, 200); await deliver();
    assert.equal((await db.query('SELECT * FROM live_purchases')).rows.length, 1);
    assert.deepEqual(await subscriptionAccess(db, user), { premium: true, status: 'paid', requestLimit: 50 });
    assert.equal((await subscriptionAccess(db, user, 'test')).premium, false);
    assert.equal((await subscriptionAccess(db, { id: randomUUID(), email: 'other@example.com' })).premium, false);
    assert.equal((await subscriptionAccess(db, demo)).status, 'demo'); assert.equal((await recommend()).code, 201);
    session.payment_intent.latest_charge.refunded = true; session.payment_intent.latest_charge.amount_refunded = 100;
    assert.equal((await deliver('charge.refunded')).code, 200); assert.equal((await subscriptionAccess(db, user)).premium, false);
    session = structuredClone(good); await deliver(); // Even a stale paid snapshot cannot undo a recorded refund.
    assert.equal((await subscriptionAccess(db, user)).status, 'refunded'); assert.equal((await recommend()).code, 429);
    const broken = createWebhookHandler(() => { throw Error('private database URL'); }, () => stripe, () => ({ signingSecret: secret, priceId: price.id, mode: 'live' }));
    const unavailable = await deliver(undefined, {}, broken); assert.equal(unavailable.code, 503); assert.ok(!JSON.stringify(unavailable.data).includes('private'));
  } finally {
    if (oldMode === undefined) delete process.env.STRIPE_MODE; else process.env.STRIPE_MODE = oldMode;
    await db.close();
  }
});
