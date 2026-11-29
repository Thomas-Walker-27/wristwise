# WristWise Stripe assignment setup

This adds billing to the existing `Thomas-Walker-27/wristwise` project. Keep its current Vercel project, Neon `DATABASE_URL`, authentication, and `OPENAI_API_KEY`. No redesign or new auth provider is needed. This integration intentionally rejects live Stripe secret keys and live events.

## 1. Create the test product and monthly price

1. In the [Stripe Dashboard](https://dashboard.stripe.com/), select **Test mode** (or a Stripe sandbox) and stay there for every step. Use one consistent test account/sandbox for the key, product, price, and webhook.
2. In **Product catalog → Add product**, name it **WristWise Pro**. Set a fixed recurring price of **$9.99 USD**, billed **monthly**, quantity 1. Do not add a trial, coupon, or metered billing.
3. Copy the recurring **Price ID** beginning `price_` into `STRIPE_PRICE_ID`. Do not use the `prod_` Product ID. The server verifies test mode, USD, 999 cents, and a one-month interval.
4. Under **Developers → API keys**, obtain the **test secret key** (`sk_test_…`). Save it securely as `STRIPE_SECRET_KEY`. Stripe-hosted Checkout needs no publishable browser key here.

## 2. Vercel environment and webhook

In the **existing** Vercel project, open **Settings → Environment Variables**. Set these as server variables for Production. Production here means the Vercel deployment environment; Stripe must still be in **test mode**.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Preserve the existing Neon connection string. |
| `OPENAI_API_KEY` | Preserve the existing server-side OpenAI key. |
| `STRIPE_SECRET_KEY` | The Stripe `sk_test_…` secret from step 1. |
| `STRIPE_PRICE_ID` | The test monthly `price_…` ID. |
| `STRIPE_WEBHOOK_SECRET` | The endpoint signing secret `whsec_…` from the next step. |
| `APP_URL` | `https://wristwiser.vercel.app` (exact origin, no path/query). |

In Stripe test mode, open **Developers/Workbench → Webhooks → Add destination**, select events for **your account**, and add this public endpoint:

```text
https://wristwiser.vercel.app/api/stripe-webhook
```

Subscribe to these six events:

```text
checkout.session.completed
customer.subscription.created
customer.subscription.updated
customer.subscription.deleted
invoice.paid
invoice.payment_failed
```

Select endpoint API version **2026-11-18.endive** to match the installed Stripe SDK. Copy this endpoint's **signing secret** to `STRIPE_WEBHOOK_SECRET`. It is distinct from the Stripe secret API key and from a Stripe CLI forwarding secret. The endpoint must be reachable by Stripe without Vercel deployment protection; the webhook verifies Stripe's signature over the raw request bytes.

Keep all actual keys in Vercel or ignored `.env.local`. Never add them to HTML, browser JavaScript, Git, logs, screenshots, or chat. `.env.example` contains names only. Previews require their own variables, matching `APP_URL`, and webhook destination; a public Production deployment is simplest for grading.

## 3. Deploy the existing application

1. Install with `npm ci`, then run `npm test` and `npm run build` using Node 22 or newer.
2. Commit/review the code changes and push to the existing repository. Merge into the branch already connected to the existing Vercel project when ready.
3. Keep **Framework Preset: Other**, repository root, and existing `vercel.json`. Redeploy after configuring the variables. `api/billing.js` and `api/stripe-webhook.js` deploy as Node functions alongside the existing auth and recommendation functions.
4. The first billing/recommendation request creates `billing_accounts` and `subscriptions` if absent. The Neon role needs `CREATE TABLE` permission, as with the existing auth setup. Existing users, sessions, and recommendation rows are preserved; no manual migration is required.
5. Confirm the webhook destination shows successful deliveries. On a configuration/database error, fix the variables or permissions, redeploy, and **resend** failed events from Stripe. The endpoint returns non-2xx so Stripe can retry.

## 4. Demonstrate the grading flow

1. Log in with a normal account. The homepage links to the upgrade flow; the account page has **Upgrade to WristWise Pro — $9.99/month** and clearly labels test mode. Existing free recommendations still work (10 requests per 24 hours).
2. Click Upgrade. Stripe hosts the recurring Checkout page. Confirm **WristWise Pro, $9.99/month** and test mode. Use test card **4242 4242 4242 4242**, a future expiry, any three-digit CVC, and any requested test postal code. Never use a real card. For an optional authentication test, use Stripe test card **4000 0025 0000 3155**; for a declined payment, **4000 0000 0000 0002**.
3. After return, click **Refresh subscription status**. Webhook delivery can take a few seconds. It should show **WristWise Pro active** and 50 recommendation requests per 24 hours. A `?checkout=success` URL by itself never enables Pro.
4. In Neon, confirm `billing_accounts` links that user's ID to a Stripe test customer, and `subscriptions` holds the Stripe subscription ID, status, and paid-through date. Do not expose auth/password/session tables in screenshots.
5. Cancel an unfinished checkout: the free account remains usable and does not gain Pro. Try logged-out checkout: the server rejects it. Log in as another user: that account does not inherit the subscription.
6. In the test Dashboard, cancel the subscription **immediately**, then refresh status after the deletion event arrives: Pro must be removed. Cancellation **at period end** keeps access through the paid period. Test renewals/failures with Stripe's test tooling if desired; `invoice.paid` extends confirmed access, while `past_due`, `unpaid`, canceled, or expired access does not grant Pro. Do not merely send a synthetic event and assume it paid a real subscription: the handler retrieves current Stripe subscription/invoice state.
7. Sign in as **demo@demo.com**. If that account does not already exist, create it through the existing signup form using a password chosen securely by the project owner. There is no hardcoded password or automatic reset. It immediately shows full Pro access (50 requests per 24 hours), and the server refuses payment checkout for it. Its OpenAI requests still require the existing working OpenAI configuration. This deliberate assignment exception relies on the existing login system; there is no new email-verification flow.
8. Check login/logout, saved recommendation history, and a real OpenAI shortlist again after deployment.

This assignment keeps subscription management simple: cancel or change a test subscription in the Stripe Dashboard. The app prevents another checkout for a customer with an existing subscription that needs attention. It does not include a customer billing portal.

## Local webhook development

Copy `.env.example` to ignored `.env.local`, fill in the same test settings and existing Neon/OpenAI credentials, and set `APP_URL=http://localhost:3000`. With the [Stripe CLI](https://docs.stripe.com/stripe-cli) connected to the same test account, run:

```sh
stripe listen --forward-to localhost:3000/api/stripe-webhook
```

Use the listener's `whsec_…` as the **local** `STRIPE_WEBHOOK_SECRET`, then start/restart `npm run dev`. Complete Checkout through the local app. Local forwarding and the deployed Dashboard destination have different signing secrets.

## What is verified

`npm test` runs account, recommendation, and billing integration tests against isolated PGlite Postgres. Stripe API responses and OpenAI responses are mocked. Webhook tests use the real Stripe SDK's HMAC signing/verification over raw bytes. They cover invalid/tampered signatures, live-mode rejection, trusted user/price selection, persisted customer/session data, checkout reuse, demo bypass, unpaid subscriptions, paid access, replay/older events, renewal failure, cancellation, price mismatch, expiry, private account access, retries, and server-enforced quotas. `npm run build` checks the existing static asset build.

These tests do **not** establish real Stripe Checkout behavior, Vercel raw-body handling, webhook delivery, Neon deployment permissions, or real OpenAI output. Those require the deployed checklist above with securely configured credentials. No Stripe keys are provisioned by this code change, and no real payment should ever be made for this assignment.
