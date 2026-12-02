const localCodes = new Set(['stripe_mode_invalid', 'stripe_live_key_required', 'stripe_live_object_required', 'stripe_test_key_required', 'stripe_price_id_invalid', 'app_url_invalid', 'stripe_price_invalid', 'stripe_test_object_required', 'stripe_subscription_limit']);
const stripeTypes = {
  StripeAuthenticationError: 'stripe_authentication_failed', StripePermissionError: 'stripe_permission_denied',
  StripeConnectionError: 'stripe_connection_failed', StripeRateLimitError: 'stripe_rate_limited',
  StripeIdempotencyError: 'stripe_idempotency_error', StripeInvalidRequestError: 'stripe_invalid_request', StripeAPIError: 'stripe_api_error'
};
const stripeCodes = new Set(['resource_missing', 'api_key_expired', 'account_invalid', 'url_invalid', 'parameter_missing', 'parameter_unknown', 'idempotency_key_in_use']);

export function billingError(code) {
  return Object.assign(new Error('Billing validation failed'), { code });
}

export function billingFailure(error, stage) {
  // Never serialize exceptions: they may include API keys, SQL, URLs, or user data.
  let code = localCodes.has(error?.code) ? error.code : 'billing_unavailable';
  if (stage.startsWith('database_')) {
    code = error?.code === '42501' ? 'database_permission_denied' : error?.code === '42P01' ? 'database_schema_missing' : 'database_unavailable';
  } else if (Object.hasOwn(stripeTypes, error?.type)) {
    code = stripeTypes[error.type];
    if (error.code === 'resource_missing') code = 'stripe_resource_missing';
  }
  return { stage, code, ...(Object.hasOwn(stripeTypes, error?.type) && stripeCodes.has(error?.code) ? { stripeCode: error.code } : {}) };
}
