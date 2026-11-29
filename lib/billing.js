import { initialize } from './database.js';
import { sessionUser } from './session.js';
import { initializeBilling, subscriptionAccess } from './subscriptions.js';
import { stripeClient, billingConfig, isProPrice } from './stripe.js';

export function createBillingHandler(getDatabase, getStripe = stripeClient, getConfig = billingConfig) {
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
    try {
      const db = getDatabase();
      ready ??= (async () => { await initialize(db); await initializeBilling(db); })().catch(error => { ready = undefined; throw error; });
      await ready;
      const user = await sessionUser(db, req);
      if (!user) return send(401, { error: 'Please log in to upgrade.' });
      const access = await subscriptionAccess(db, user);
      if (req.method === 'GET') return send(200, access);
      if (access.status === 'demo') return send(409, { error: 'Your demo account already has full Pro access without payment.' });

      const stripe = getStripe();
      const { priceId, origin } = getConfig();
      const price = await stripe.prices.retrieve(priceId);
      if (!price.active || !isProPrice(price, priceId)) throw new Error('A test USD 9.99 monthly price is required');
      let { rows: accounts } = await db.query('SELECT * FROM billing_accounts WHERE user_id = $1', [user.id]);
      if (!accounts[0]) {
        const customer = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id } }, { idempotencyKey: `wristwise-customer-${user.id}` });
        if (customer.livemode !== false) throw new Error('Test customer required');
        ({ rows: accounts } = await db.query(`INSERT INTO billing_accounts (user_id, customer_id) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id RETURNING *`, [user.id, customer.id]));
      }
      const account = accounts[0];
      // Prevent another purchase while any subscription is active or needs attention.
      const existing = await stripe.subscriptions.list({ customer: account.customer_id, status: 'all', limit: 100 });
      if (existing.data.some(sub => !['canceled', 'incomplete_expired'].includes(sub.status))) return send(409, { error: 'A subscription already exists. If payment just finished, refresh shortly. For changes, contact the project owner.' });
      if (existing.has_more) throw new Error('Too many subscriptions');
      if (account.checkout_session_id) {
        const previous = await stripe.checkout.sessions.retrieve(account.checkout_session_id);
        if (previous.livemode !== false) throw new Error('Test checkout required');
        if (previous.status === 'open') return send(200, { url: previous.url });
        // A completed purchase must sync before another checkout is allowed.
        if (previous.status === 'complete' && !['canceled', 'incomplete_expired'].includes(access.status)) return send(409, { error: 'Payment is awaiting confirmation. Refresh shortly or contact the project owner.' });
      }
      const session = await stripe.checkout.sessions.create({
        mode: 'subscription', customer: account.customer_id, payment_method_types: ['card'],
        line_items: [{ price: priceId, quantity: 1 }], client_reference_id: user.id,
        subscription_data: { metadata: { user_id: user.id } },
        success_url: `${origin}/account.html?checkout=success`, cancel_url: `${origin}/account.html?checkout=cancelled`
      }, { idempotencyKey: `wristwise-checkout-${user.id}-${account.checkout_session_id || 'first'}` });
      if (session.livemode !== false || !session.url) throw new Error('Test checkout required');
      await db.query('UPDATE billing_accounts SET checkout_session_id = $2 WHERE user_id = $1', [user.id, session.id]);
      return send(200, { url: session.url });
    } catch {
      // Stripe exceptions can contain request details. Keep them out of logs/responses.
      console.error('Billing request failed');
      return send(503, { error: 'Test checkout is temporarily unavailable. Please check the Stripe setup or try again shortly.' });
    }
  };
}
