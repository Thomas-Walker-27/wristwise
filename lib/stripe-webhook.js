import { initialize } from './database.js';
import { initializeBilling } from './subscriptions.js';
import { stripeClient, stripePriceId, isProPrice, stripeMode } from './stripe.js';
import { syncLivePurchase } from './live-payments.js';

const subscriptionEvents = new Set(['customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'invoice.paid', 'invoice.payment_failed', 'checkout.session.completed']);
const idOf = value => typeof value === 'string' ? value : value?.id;

export function createWebhookHandler(getDatabase, getStripe = stripeClient, getSettings = () => ({
  signingSecret: process.env.STRIPE_WEBHOOK_SECRET?.trim(), priceId: stripePriceId(), mode: stripeMode()
})) {
  let ready;
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const send = (status, data) => res.status(status).json(data);
    if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(405, { error: 'Method not allowed.' }); }
    let stripe, settings;
    try {
      stripe = getStripe(); settings = getSettings();
      if (!settings.signingSecret?.startsWith('whsec_') || !settings.priceId?.startsWith('price_')) throw new Error('Missing configuration');
    } catch { return send(503, { error: 'Webhook is not configured.' }); }
    let event;
    try {
      // Signature verification needs the original bytes, before any JSON parsing.
      const chunks = []; let size = 0;
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk);
        if (size > 1024 * 1024) return send(413, { error: 'Webhook is too large.' });
        chunks.push(Buffer.from(chunk));
      }
      event = stripe.webhooks.constructEvent(Buffer.concat(chunks), req.headers['stripe-signature'], settings.signingSecret);
    } catch { return send(400, { error: 'Invalid webhook signature.' }); }
    const live = settings.mode === 'live';
    if (event.livemode !== live) return send(400, { error: 'Webhook mode does not match the configured Stripe mode.' });
    if (live && !['checkout.session.completed', 'charge.refunded'].includes(event.type)) return send(200, { received: true });
    if (live) {
      try {
        const db = getDatabase();
        ready ??= (async () => { await initialize(db); await initializeBilling(db); })().catch(error => { ready = undefined; throw error; });
        await ready;
        await syncLivePurchase(db, stripe, event, settings.priceId);
        return send(200, { received: true });
      } catch {
        console.error('Live payment synchronization failed');
        return send(503, { error: 'Payment synchronization failed. Please retry.' });
      }
    }
    if (!subscriptionEvents.has(event.type)) return send(200, { received: true });
    try {
      const object = event.data.object;
      const subscriptionId = event.type.startsWith('customer.subscription.') ? object.id :
        idOf(object.subscription || object.parent?.subscription_details?.subscription);
      if (!subscriptionId) return send(200, { received: true });
      // Fetch current Stripe state so delayed events do not blindly restore old access.
      const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
      if (sub.livemode !== false) throw new Error('Test subscription required');
      const userId = sub.metadata?.user_id;
      if (!userId) return send(200, { received: true }); // Unrelated Stripe subscription.
      const db = getDatabase();
      ready ??= (async () => { await initialize(db); await initializeBilling(db); })().catch(error => { ready = undefined; throw error; });
      await ready;
      const { rows } = await db.query('SELECT user_id FROM billing_accounts WHERE customer_id = $1 AND user_id::text = $2', [idOf(sub.customer), userId]);
      if (!rows[0]) throw new Error('Subscription account mismatch');
      const item = sub.items.data[0], invoice = sub.latest_invoice;
      const line = invoice?.lines?.data?.find(line => idOf(line.pricing?.price_details?.price || line.price) === settings.priceId && line.amount >= 999);
      const periodEnd = Math.min(item?.current_period_end || 0, line?.period?.end || 0);
      const paid = sub.status === 'active' && sub.items.data.length === 1 && item.quantity === 1 && isProPrice(item.price, settings.priceId) &&
        invoice?.livemode === false && invoice.status === 'paid' && invoice.amount_paid >= 999 && invoice.amount_remaining === 0 && periodEnd > 0;
      await db.query(`INSERT INTO subscriptions (subscription_id, user_id, customer_id, status, paid_through, event_created)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (subscription_id) DO UPDATE SET
        status = EXCLUDED.status, paid_through = EXCLUDED.paid_through, event_created = EXCLUDED.event_created, updated_at = NOW()
        WHERE subscriptions.event_created <= EXCLUDED.event_created`,
      [sub.id, rows[0].user_id, idOf(sub.customer), sub.status, paid ? new Date(periodEnd * 1000) : null, event.created]);
      return send(200, { received: true });
    } catch {
      // A non-2xx response lets Stripe retry when Neon or Stripe is unavailable.
      console.error('Stripe webhook synchronization failed');
      return send(503, { error: 'Webhook synchronization failed. Please retry.' });
    }
  };
}
