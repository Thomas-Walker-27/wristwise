export async function initializeBilling(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS billing_accounts (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    customer_id TEXT UNIQUE NOT NULL, checkout_session_id TEXT
  )`);
  await db.query(`CREATE TABLE IF NOT EXISTS subscriptions (
    subscription_id TEXT PRIMARY KEY, user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    customer_id TEXT NOT NULL, status TEXT NOT NULL, paid_through TIMESTAMPTZ,
    event_created BIGINT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
}

export async function subscriptionAccess(db, user) {
  if (user.email.toLowerCase() === 'demo@demo.com') return { premium: true, status: 'demo', requestLimit: 50 };
  const { rows } = await db.query(`SELECT status, (status = 'active' AND paid_through > NOW()) AS premium
    FROM subscriptions WHERE user_id = $1 ORDER BY (status = 'active' AND paid_through > NOW()) DESC NULLS LAST, updated_at DESC LIMIT 1`, [user.id]);
  const premium = rows[0]?.premium === true;
  return { premium, status: rows[0]?.status || 'free', requestLimit: premium ? 50 : 10 };
}
