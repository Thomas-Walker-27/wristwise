const $ = id => document.getElementById(id);
let mode = new URLSearchParams(location.search).get('mode') === 'signup' ? 'signup' : 'login';
async function request(action, body) {
  const response = await fetch(`/api/auth?action=${action}`, {
    method: body ? 'POST' : 'GET', credentials: 'same-origin',
    ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('Accounts are temporarily unavailable. Please try again shortly.'); }
  if (!response.ok) { const error = new Error(data.error || 'Something went wrong. Please try again.'); error.status = response.status; throw error; }
  return data;
}
function setMode() {
  const signup = mode === 'signup';
  $('panel-title').textContent = signup ? 'Make yourself at home.' : 'Welcome back.';
  $('form-intro').textContent = signup ? 'Create your free WristWise account.' : 'Log in to your WristWise account.';
  $('submit').textContent = signup ? 'Create account ↗' : 'Log in ↗';
  $('switch-prompt').textContent = signup ? 'Already have an account?' : 'New to WristWise?';
  $('switch').textContent = signup ? 'Log in' : 'Create an account';
  $('password').autocomplete = signup ? 'new-password' : 'current-password';
  $('password').value = '';
  $('message').textContent = '';
}
function showUser(user) {
  $('loading').hidden = true;
  $('signed-out').hidden = Boolean(user);
  $('signed-in').hidden = !user;
  if (user) $('user-email').textContent = user.email;
  loadBilling(user);
  document.dispatchEvent(new CustomEvent('account-state', { detail: { user } }));
}
let billingRevision = 0;
async function billingRequest(method = 'GET') {
  const response = await fetch('/api/billing', { method, credentials: 'same-origin',
    ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}) });
  let data;
  try { data = await response.json(); } catch { throw new Error('Access status is temporarily unavailable.'); }
  if (!response.ok) throw new Error(data.error || 'Access status is temporarily unavailable.');
  return data;
}
async function loadBilling(user) {
  const current = ++billingRevision;
  $('upgrade').disabled = true;
  $('upgrade').hidden = false;
  $('billing-status').textContent = '';
  $('recommendation-limit').textContent = '10';
  if (!user) return;
  $('billing-status').textContent = 'Checking Pro access…';
  try {
    const access = await billingRequest();
    if (current !== billingRevision) return;
    $('upgrade').textContent = access.plan.label;
    $('billing-description').textContent = access.plan.description;
    $('upgrade').hidden = access.premium;
    $('upgrade').disabled = false;
    $('recommendation-limit').textContent = String(access.requestLimit);
    const checkout = new URLSearchParams(location.search).get('checkout');
    $('billing-status').textContent = access.status === 'demo' ? 'Demo account: full WristWise Pro access without payment. 50 recommendation requests per 24 hours.' :
      access.premium ? 'WristWise Pro active — 50 recommendation requests per 24 hours.' :
      checkout === 'success' ? 'Checkout returned. Waiting for secure payment confirmation; refresh subscription status shortly.' :
      checkout === 'cancelled' ? 'Checkout cancelled. Your account is still available.' :
      access.status === 'free' ? 'Free plan: 10 recommendation requests per 24 hours. Pro includes 50.' :
      access.status === 'refunded' ? 'Your live purchase was refunded. Pro access is no longer active.' :
      `Subscription: ${access.status}. Pro access requires a confirmed current payment.`;
  } catch (error) {
    if (current === billingRevision) { $('billing-status').textContent = error.message; $('upgrade').disabled = false; }
  }
}
$('refresh-subscription').addEventListener('click', () => load());
$('upgrade').addEventListener('click', async () => {
  const current = billingRevision;
  $('upgrade').disabled = true;
  $('billing-status').textContent = 'Opening secure Stripe checkout…';
  try {
    const data = await billingRequest('POST');
    if (current !== billingRevision) return;
    const url = new URL(data.url);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com') throw new Error('Checkout returned an unexpected address.');
    location.assign(url.href);
  } catch (error) { if (current === billingRevision) $('billing-status').textContent = error.message; }
  finally { if (current === billingRevision) $('upgrade').disabled = false; }
});
async function load() {
  $('retry').hidden = true;
  $('message').textContent = '';
  try { showUser((await request('me')).user); }
  catch (error) {
    if (error.status === 401) showUser(null);
    else { $('loading').hidden = true; $('message').textContent = error.message; $('retry').hidden = false; }
  }
}
$('retry').addEventListener('click', load);
$('switch').addEventListener('click', () => { mode = mode === 'signup' ? 'login' : 'signup'; setMode(); });
$('auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('submit').disabled = true; $('switch').disabled = true; $('message').textContent = '';
  try {
    const data = await request(mode, { email: $('email').value, password: $('password').value });
    $('password').value = ''; showUser(data.user);
    history.replaceState(null, '', '/account.html');
  } catch (error) { $('message').textContent = error.message; }
  finally { $('submit').disabled = false; $('switch').disabled = false; }
});
$('logout').addEventListener('click', async () => {
  $('logout').disabled = true; $('message').textContent = '';
  try { await request('logout', {}); mode = 'login'; setMode(); showUser(null); }
  catch (error) { $('message').textContent = error.message; }
  finally { $('logout').disabled = false; }
});
setMode(); load();
