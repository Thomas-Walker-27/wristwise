import { digest } from './passwords.js';

// Reuse the existing Neon session; never accept a browser-supplied user ID/email.
export async function sessionUser(db, req) {
  const raw = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith('wristwise_session='))?.slice('wristwise_session='.length);
  const token = /^[a-f0-9]{64}$/.test(raw || '') ? raw : '';
  const { rows } = await db.query(`SELECT users.id, users.email FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = $1 AND expires_at > NOW()`, [digest(token)]);
  return rows[0];
}
