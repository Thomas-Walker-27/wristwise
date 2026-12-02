import { digest } from './passwords.js';
import { billingError } from './billing-errors.js';

export async function liveCheckout({ db, stripe, user, access, priceId, origin, setStage }) {
  if (access.premium) return { status: 409, data: { error: 'Your live purchase already includes Pro access. No further payment is needed.' } };
  setStage('database_live_account_lookup');
  let { rows } = await db.query('SELECT * FROM live_billing_accounts WHERE user_id = $1', [user.id]);
  if (!rows[0]) {
    setStage('stripe_live_customer_create');
    const customer = await stripe.customers.create({ email: user.email, metadata: { user_id: user.id } }, { idempotencyKey: `wristwise-live-customer-${user.id}` });
    if (customer.livemode !== true) throw billingError('stripe_live_object_required');
    setStage('database_live_account_save');
    ({ rows } = await db.query(`INSERT INTO live_billing_accounts (user_id, customer_id) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id RETURNING *`, [user.id, customer.id]));
  }
  const account = rows[0];
  if (account.checkout_session_id) {
    setStage('stripe_live_checkout_lookup');
    const previous = await stripe.checkout.sessions.retrieve(account.checkout_session_id);
    if (previous.livemode !== true || previous.customer !== account.customer_id || previous.mode !== 'payment') throw billingError('stripe_live_object_required');
    if (previous.status === 'open' && previous.url) return { status: 200, data: { url: previous.url } };
    if (previous.status === 'complete' && access.status !== 'refunded') return { status: 409, data: { error: 'Payment is awaiting confirmation. Refresh access status shortly; do not pay again.' } };
  }
  const params = {
    mode: 'payment', customer: account.customer_id, allowed_payment_method_types: ['card'],
    line_items: [{ price: priceId, quantity: 1 }], client_reference_id: user.id,
    metadata: { user_id: user.id }, payment_intent_data: { metadata: { user_id: user.id } },
    success_url: `${origin}/account.html?checkout=success`, cancel_url: `${origin}/account.html?checkout=cancelled`
  };
  setStage('stripe_live_checkout_create');
  const key = `wristwise-live-checkout-${digest(JSON.stringify([account.checkout_session_id || 'first', params]))}`;
  const session = await stripe.checkout.sessions.create(params, { idempotencyKey: key });
  if (session.livemode !== true || !session.url) throw billingError('stripe_live_object_required');
  setStage('database_live_checkout_save');
  await db.query('UPDATE live_billing_accounts SET checkout_session_id = $2 WHERE user_id = $1', [user.id, session.id]);
  return { status: 200, data: { url: session.url } };
}
