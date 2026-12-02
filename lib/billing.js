import { initialize } from './database.js';
import { sessionUser } from './session.js';
import { initializeBilling, subscriptionAccess } from './subscriptions.js';
import { stripeClient, billingConfig, isProPrice, isLivePrice, stripeMode, billingPlan } from './stripe.js';
import { billingError, billingFailure } from './billing-errors.js';
import { digest } from './passwords.js';
import { liveCheckout } from './live-checkout.js';

export function createBillingHandler(getDatabase, getStripe = stripeClient, getConfig = billingConfig, getMode = stripeMode) {
  let ready;
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, data) => res.status(status).json(data);
    if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return send(405, { error: 'Method not allowed.' }); }
    if (req.method === 'POST') {
      if (!req.headers['content-type']?.startsWith('application/json')) return send(415, { error: 'Expected JSON.' });
      let origin;
      try { origin = new URL(req.headers.origin); } catch { return send(403, { error: 'Please use the upgrade button on this website.' }); }
      if (origin.host !== req.headers.host || !['http:', 'https:'].includes(origin.protocol)) return send(403, { error: 'Please use the upgrade button on this website.' });
    }
    let stage = 'stripe_configuration';
    try {
      const mode = getMode();
      if (req.method === 'GET' && new URL(req.url, 'http://localhost').searchParams.get('plan') === '1') return send(200, billingPlan(mode));
      stage = 'database_initialize';
      const db = getDatabase();
      ready ??= (async () => { await initialize(db); await initializeBilling(db); })().catch(error => { ready = undefined; throw error; });
      await ready;
      stage = 'database_session';
      const user = await sessionUser(db, req);
      if (!user) return send(401, { error: 'Please log in to upgrade.' });
      stage = 'database_subscription_status';
      const access = await subscriptionAccess(db, user, mode);
      if (req.method === 'GET') return send(200, { ...access, plan: billingPlan(mode) });
      if (access.status === 'demo') return send(409, { error: 'Your demo account already has full Pro access without payment.' });

      stage = 'stripe_configuration';
      const stripe = getStripe();
      const { priceId, origin } = getConfig();
      stage = 'stripe_price_lookup';
      const price = await stripe.prices.retrieve(priceId);
      stage = 'stripe_price_validation';
      if (!price.active || !(mode === 'live' ? isLivePrice(price, priceId) : isProPrice(price, priceId))) throw billingError('stripe_price_invalid');
      if (mode === 'live') {
        const result = await liveCheckout({ db, stripe, user, access, priceId, origin, setStage: value => { stage = value; } });
        return send(result.status, result.data);
      }
      stage = 'database_account_lookup';
      let { rows: accounts } = await db.query('SELECT * FROM billing_accounts WHERE user_id = $1', [user.id]);
      if (!accounts[0]) {
        stage = 'stripe_customer_create';
        const customer = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id } }, { idempotencyKey: `wristwise-customer-${user.id}` });
        if (customer.livemode !== false) throw billingError('stripe_test_object_required');
        stage = 'database_account_save';
        ({ rows: accounts } = await db.query(`INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id RETURNING *`, [user.id, customer.id]));
      }
      const account = accounts[0];
      // Prevent another purchase while any subscription is active or needs attention.
      stage = 'stripe_subscription_lookup';
      const existing = await stripe.subscriptions.list({ customer: account.customer_id, status: 'all', limit: 100 });
      if (existing.data.some(sub => !['canceled', 'incomplete_expired'].includes(sub.status))) return send(409, { error: 'A subscription already exists. If payment just finished, refresh shortly. For changes, contact the project owner.' });
      if (existing.has_more) throw billingError('stripe_subscription_limit');
      if (account.checkout_session_id) {
        stage = 'stripe_checkout_lookup';
        const previous = await stripe.checkout.sessions.retrieve(account.checkout_session_id);
        if (previous.livemode !== false) throw billingError('stripe_test_object_required');
        if (previous.status === 'open') return send(200, { url: previous.url });
        // A completed purchase must sync before another checkout is allowed.
        if (previous.status === 'complete' && !['canceled', 'incomplete_expired'].includes(access.status)) return send(409, { error: 'Payment is awaiting confirmation. Refresh shortly or contact the project owner.' });
      }
      stage = 'stripe_checkout_create';
      const checkoutParams = {
        mode: 'subscription', customer: account.customer_id, allowed_payment_method_types: ['card'],
        line_items: [{ price: priceId, quantity: 1 }], client_reference_id: user.id,
        subscription_data: { metadata: { user_id: user.id } },
        success_url: `${origin}/account.html?checkout=success`, cancel_url: `${origin}/account.html?checkout=cancelled`
      };
      // Identical retries reuse a session; changed parameters never reuse an old request's key.
      const checkoutKey = `wristwise-checkout-v2-${digest(JSON.stringify([account.checkout_session_id || 'first', checkoutParams]))}`;
      const session = await stripe.checkout.sessions.create(checkoutParams, { idempotencyKey: checkoutKey });
      if (session.livemode !== false || !session.url) throw billingError('stripe_test_object_required');
      stage = 'database_checkout_save';
      await db.query('UPDATE billing_accounts SET checkout_session_id = $2 WHERE user_id = $1', [user.id, session.id]);
      return send(200, { url: session.url });
    } catch (error) {
      const failure = billingFailure(error, stage);
      console.error('Billing request failed', failure);
      return send(503, { error: 'Checkout is temporarily unavailable. Please check the Stripe setup or try again shortly.', code: failure.code });
    }
  };
}
