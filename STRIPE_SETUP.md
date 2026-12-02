# WristWise Stripe assignment setup

This adds billing to the existing `Thomas-Walker-27/wristwise` project. Keep its current Vercel project **`wristwiser`**, Neon `DATABASE_URL`, authentication, and `OPENAI_API_KEY`. No redesign or new auth provider is needed. Mode defaults to `test`; live keys/payments require explicitly setting `STRIPE_MODE=live`.

## Week 4: live $1 one-time payment

1. Finish account activation in Stripe and select the **live account**, not the sandbox. In the live Product catalog, create **WristWise — Class Purchase**, with a fixed **$1.00 USD one-time price**. Copy the `price_…` Price ID. The code rejects any other amount, currency, recurring price, or test price in live mode.
2. Create a **live** webhook destination for `https://wristwiser.vercel.app/api/stripe-webhook`, using API version **2026-11-18.endive**. Subscribe to **`checkout.session.completed`** and **`charge.refunded`**. Copy this live destination's `whsec_…` signing secret. The old sandbox destination's secret will not work for live events.
3. In Vercel project **`wristwiser` → Settings → Environment Variables → Production**, configure:

   | Variable | Live value |
   | --- | --- |
   | `STRIPE_MODE` | `live` |
   | `STRIPE_SECRET_KEY` | Your live account's server key: `rk_live_…` (restricted) or `sk_live_…`. Never share it in chat or commit it. |
   | `STRIPE_SECRET_KEY_BACKUP` | Optional saved server key. If the primary is missing or has the wrong type/mode, the app uses a backup with a matching live prefix. |
   | `STRIPE_PRICE_ID` | The live $1 one-time `price_…` ID. |
   | `STRIPE_WEBHOOK_SECRET` | The **live destination's** `whsec_…` signing secret. |
   | `APP_URL` | `https://wristwiser.vercel.app` |

   Preserve `DATABASE_URL` and `OPENAI_API_KEY`. The key, price, and webhook must all belong to the same live Stripe account. No publishable browser key is needed. The code does not provision or reveal keys.

   Saved Vercel Secret values may not be retrievable in the edit form. If the new key was already saved under `STRIPE_SECRET_KEY_BACKUP`, it can be consumed directly by the server without copying or revealing it. The primary key is preferred whenever its type/mode matches; the backup is not a retry for expired credentials or denied permissions. Both variables remain server-only, and neither publishable keys nor signing secrets qualify. `STRIPE_MODE=live` is still mandatory for live requests.

   In Stripe's key setup, choose **Building your own integration → Start with a template → One-time payments**. Restricted keys are supported; a full-access key is not required. The integration needs **Checkout Sessions: Write**, **Customers: Write**, **Prices: Read**, **PaymentIntents: Read**, and **Charges: Read**, including reads of expanded payment/charge data. Leave unrelated products and payout permissions out. If Stripe returns `stripe_permission_denied`, inspect the failed request in Workbench and correct the needed resource permission instead of granting full account access. Both `rk_live_…` and `sk_live_…` go in the existing variable named `STRIPE_SECRET_KEY`.
4. Redeploy **after saving all variables**, then wait for the new Production deployment to be Ready. The existing page layout stays the same; pricing becomes **Get WristWise Pro — $1 one-time**, clearly marked as a real payment with no subscription. If it still shows test pricing, check `STRIPE_MODE` and the deployment's project/commit.
5. Log in using a normal account (not `demo@demo.com`). Old test subscriptions do not grant live access or reuse test customers. Click the $1 button, verify the total is **$1.00 USD** on Stripe's hosted page, and complete the actual purchase with your own real card. There is no recurring subscription. The app never handles card numbers.
6. Return to WristWise and click **Refresh access status**. It should show **WristWise Pro active** and remain active after reloading. A return URL alone never grants access: the signed webhook retrieves the current Stripe Session, PaymentIntent, charge, and line items, checks the exact amount/price/mode/account, and saves the verified purchase in Neon.
7. For Canvas, open the **live** payment in Stripe and take a screenshot showing **$1.00**, **Succeeded**, and enough Dashboard context to establish live mode. Redact personal/payment details. Capture this **before** optionally refunding yourself.
8. Optional: refund the payment from Stripe. A full refund removes this purchase's Pro access after the signed refund event. The demo account still has Pro. Stripe processing fees may not be returned. If delivery fails, fix the configuration and resend failed webhook events from Stripe.

The first request creates `live_billing_accounts` and `live_purchases` alongside the unchanged sandbox tables. A paid live purchase grants the same 50-request daily Pro allowance without recurring billing. Duplicate webhook deliveries are idempotent, and a delayed paid event cannot reverse a recorded refund. Never delete billing rows or disable signature/payment checks to force access.

### Live checks and limits of local tests

Local tests cover explicit mode opt-in, matching key prefixes, the real SDK's serialized one-time/card-only request against a mocked transport, exact price validation, authenticated ownership, separation from sandbox rows, signed paid/unpaid events, replay, refund removal, private access, and Pro recommendation quotas. **No real Stripe payment is executed by tests.** Live account activation, key/Price configuration, deployed webhook delivery, Vercel raw-body handling, and actual Neon/OpenAI behavior require the manual steps above.

The remaining sections document the original **sandbox subscription flow**. Use matching test credentials and `STRIPE_MODE=test` when following them.

## 1. Create the test product and monthly price

1. In the [Stripe Dashboard](https://dashboard.stripe.com/), select **Test mode** (or a Stripe sandbox) and stay there for every step. Use one consistent test account/sandbox for the key, product, price, and webhook.
2. In **Product catalog → Add product**, name it **WristWise Pro**. Set a fixed recurring price of **$9.99 USD**, billed **monthly**, quantity 1. Do not add a trial, coupon, or metered billing.
3. Copy the recurring **Price ID** beginning `price_` into `STRIPE_PRICE_ID`. Do not use the `prod_` Product ID. The server verifies test mode, USD, 999 cents, and a one-month interval.
4. Under **Developers → API keys**, obtain the **test server key** (`sk_test_…` or a restricted `rk_test_…` with the necessary billing permissions). Save it securely as `STRIPE_SECRET_KEY`. Stripe-hosted Checkout needs no publishable browser key here.

## 2. Vercel environment and webhook

In the **existing Vercel project named `wristwiser`**, open **Settings → Environment Variables**. The GitHub repository is named `wristwise`; the separate Vercel project named `wristwise` is not the deployment target. Set these as server variables for Production. Production here means the Vercel deployment environment; Stripe must still be in **test mode**.

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Preserve the existing Neon connection string. |
| `OPENAI_API_KEY` | Preserve the existing server-side OpenAI key. |
| `STRIPE_MODE` | `test` (or leave unset for the safe default). |
| `STRIPE_SECRET_KEY` | The Stripe `sk_test_…` or restricted `rk_test_…` secret from step 1. |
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

## Troubleshooting a deployed checkout 503

Stripe SDK 23 uses the Endive API, which [removed `payment_method_types` from Checkout creation](https://docs.stripe.com/changelog/endive/2026-09-30/remove-payment-method-types-checkout-sessions). This app uses `allowed_payment_method_types: ['card']`. A `stripe_invalid_request` error at `stripe_checkout_create` mentioning `payment_method_types` means the deployment is running the old request format: deploy the compatibility fix to **`wristwiser`**. Changing API keys or the Price ID does not fix a removed request parameter.

`Ready` means Vercel built and deployed the code; it does not verify runtime credentials or access to Stripe/Neon. Check the settings and deployment in project **`wristwiser`**: variables saved in a separate project named `wristwise` do not apply here. Environment changes apply to a new deployment. After editing Production variables, redeploy and use the Production domain, not an older deployment URL or Preview environment. See [Vercel environment variables](https://vercel.com/docs/environment-variables).

The original `Billing request failed` log discarded the cause. The handler now logs only a controlled `stage` and `code` (and an allowlisted Stripe error code), never raw exceptions, keys, database URLs, request bodies, or user data. The 503 response also contains the safe `code`. Retry Upgrade once on the new deployment and inspect the matching `/api/billing` log:

| Code / stage | What to check or change |
| --- | --- |
| `stripe_test_key_required` | `STRIPE_SECRET_KEY` must be a server key starting `sk_test_` or `rk_test_`, not a publishable key, live key, signing secret, or quoted string. |
| `stripe_authentication_failed` | Replace an invalid/expired test key in Vercel with a valid key from the intended Stripe test account/sandbox, then redeploy. |
| `stripe_price_id_invalid` | `STRIPE_PRICE_ID` must contain the `price_…` ID only, not `prod_…`, a URL, or quotes. |
| `stripe_resource_missing` at `stripe_price_lookup` | The Price ID must exist under the **same account and test sandbox** as the secret key. A live price is not available through a test key. |
| `stripe_price_invalid` | Use an active price matching the configured mode: **test** requires USD **999 cents**, recurring every **1 month**, licensed usage; **live** requires USD **100 cents**, **one-time**. Other prices remain rejected. |
| `stripe_live_key_required` / `stripe_mode_invalid` | Set `STRIPE_MODE` to exactly `live` or `test`; the server key must match (`sk_live_`/`rk_live_` for live, `sk_test_`/`rk_test_` for test). A live key alone never enables live payments. |
| `app_url_invalid` | Set `APP_URL=https://wristwiser.vercel.app` with no path, query, credentials, or quotes. A trailing slash is allowed. `localhost` is for local development and is rejected on Vercel. |
| `stripe_resource_missing` at `stripe_subscription_lookup` / `stripe_checkout_lookup` | Neon contains a customer/session from a different test account/sandbox, or a deleted Stripe resource. Restore the original matching account/key. Do not delete subscription records or silently recreate customers to hide the mismatch. |
| `stripe_permission_denied` | Verify the configured key/account in Workbench request logs. For restricted keys, grant the needed resource permission listed above; do not replace it with a publishable key. |
| `database_permission_denied` / a `database_…` stage | Preserve the existing Vercel Production `DATABASE_URL`; check Neon connectivity and the role's table permissions, including permission to create the two billing tables. |
| `stripe_invalid_request` at `stripe_checkout_create` | Inspect the matching Stripe **Workbench → Logs** request privately for a rejected parameter/account setting. Share only the safe error code/stage when requesting help. |
| `stripe_idempotency_error` at `stripe_checkout_create` after the API compatibility update | Deploy the retry-key fix. The old code reused the same key after changing request parameters. Keys now include a fingerprint of the exact Checkout request, while identical retries keep the same key. No key rotation, billing-record deletion, or Stripe/Vercel variable change is needed for this error. |
| `stripe_connection_failed`, `stripe_rate_limited`, `stripe_api_error` | Check service availability and Stripe request logs; retry after the transient error is resolved. |

Leading/trailing whitespace is removed from billing environment values; the test-mode, exact-price, authenticated-user, and paid-invoice checks remain enforced. API key and resource scoping are described in [Stripe API keys](https://docs.stripe.com/keys).

Use **Refresh subscription status** to narrow the problem: GET `/api/billing` uses Neon and the existing session but does not call Stripe or read the Checkout configuration. If GET succeeds while Upgrade fails, focus on the Stripe/configuration stages. `STRIPE_WEBHOOK_SECRET` is used only by `/api/stripe-webhook`; a bad signing secret prevents payment synchronization **after** Checkout, but cannot cause a 503 while creating Checkout.

## What is verified

`npm test` runs account, recommendation, and billing integration tests against isolated PGlite Postgres. Stripe API responses and OpenAI responses are mocked. Webhook tests use the real Stripe SDK's HMAC signing/verification over raw bytes. They cover invalid/tampered signatures, live-mode rejection, trusted user/price selection, persisted customer/session data, checkout reuse, demo bypass, unpaid subscriptions, paid access, replay/older events, renewal failure, cancellation, price mismatch, expiry, private account access, retries, and server-enforced quotas. `npm run build` checks the existing static asset build.

The Checkout compatibility regression uses the real Stripe SDK's request serialization and API-version header with a mocked HTTP endpoint that rejects the removed `payment_method_types` parameter.

These tests do **not** establish real Stripe Checkout behavior, Vercel raw-body handling, webhook delivery, Neon deployment permissions, or real OpenAI output. Those require the deployed checklist above with securely configured credentials. No Stripe keys are provisioned by this code. The live assignment intentionally uses a real $1 payment after activation and configuration; the account owner completes that purchase manually.
