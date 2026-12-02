import { isLivePrice } from './stripe.js';
const idOf = value => typeof value === 'string' ? value : value?.id;

export async function syncLivePurchase(db, stripe, event, priceId) {
  let sessionId;
  if (event.type === 'charge.refunded') {
    const { rows } = await db.query('SELECT checkout_session_id FROM live_purchases WHERE payment_intent_id = $1', [idOf(event.data.object.payment_intent)]);
    sessionId = rows[0]?.checkout_session_id;
    // If a refund arrives first, the later checkout event reads the refunded charge.
    if (!sessionId) return;
  } else if (event.type === 'checkout.session.completed') sessionId = event.data.object.id;
  else return;

  // Never grant access from the event payload or browser return URL alone.
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['payment_intent.latest_charge'] });
  if (session.livemode !== true) throw new Error('Live session required');
  const userId = session.metadata?.user_id;
  if (session.mode !== 'payment' || !userId) return;
  const { rows } = await db.query('SELECT user_id FROM live_billing_accounts WHERE customer_id = $1 AND user_id::text = $2', [idOf(session.customer), userId]);
  if (!rows[0] || session.client_reference_id !== userId) throw new Error('Payment account mismatch');
  if (session.status !== 'complete' || session.payment_status !== 'paid') return;

  const intent = session.payment_intent, charge = intent?.latest_charge;
  if (session.currency !== 'usd' || session.amount_total !== 100 || intent?.livemode !== true || intent.status !== 'succeeded' ||
      intent.amount !== 100 || intent.amount_received !== 100 || intent.currency !== 'usd' || idOf(intent.customer) !== idOf(session.customer) ||
      intent.metadata?.user_id !== userId || charge?.livemode !== true || charge.paid !== true || charge.captured !== true ||
      charge.amount !== 100 || charge.currency !== 'usd' || idOf(charge.payment_intent) !== intent.id) throw new Error('Payment verification failed');
  const items = await stripe.checkout.sessions.listLineItems(sessionId, { limit: 2 });
  if (items.has_more || items.data.length !== 1 || items.data[0].quantity !== 1 || !isLivePrice(items.data[0].price, priceId) ||
      items.data[0].amount_total !== 100 || items.data[0].currency !== 'usd') throw new Error('Payment price mismatch');
  const status = charge.refunded === true || charge.amount_refunded >= 100 ? 'refunded' : 'paid';
  await db.query(`INSERT INTO live_purchases (checkout_session_id, user_id, customer_id, payment_intent_id, status)
    VALUES ($1, $2, $3, $4, $5) ON CONFLICT (checkout_session_id) DO UPDATE SET
    status = CASE WHEN live_purchases.status = 'refunded' THEN 'refunded' ELSE EXCLUDED.status END, updated_at = NOW()`,
  [session.id, rows[0].user_id, idOf(session.customer), intent.id, status]);
}
