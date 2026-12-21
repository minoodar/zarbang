// The single definition of the customer feature gates. It lives in its own module because both halves of the
// customer subsystem need it: customer-auth.js gates the HTTP surface, and customer-email.js gates delivery and
// the scheduled drain. Neither may import the other (the dependency runs auth -> email), so a shared leaf module
// keeps one authoritative copy instead of two that can drift.
//
// Each flag must hold the exact string 'true'. Absent, blank, 'TRUE', '1', 'yes' or any other value means
// disabled, so a partially configured environment can never half-enable the feature. ENVIRONMENT plays no part
// in these gates: the code is production-capable, while production stays switched off purely because no flag is
// set there.
export const CUSTOMER_FLAG_NAMES = Object.freeze([
  'CUSTOMER_AUTH_ENABLED', 'CUSTOMER_EMAIL_ENABLED', 'CUSTOMER_REGISTRATION_ENABLED'
]);

export function flagOn(env, name) {
  return Boolean(env) && env[name] === 'true';
}

export function customerAuthEnabled(env) {
  return flagOn(env, 'CUSTOMER_AUTH_ENABLED');
}

export function customerEmailEnabled(env) {
  return flagOn(env, 'CUSTOMER_EMAIL_ENABLED');
}

// Account creation additionally needs the email lifecycle: a registration that cannot be verified or emailed
// produces a `pending` row that can never sign in, so CUSTOMER_REGISTRATION_ENABLED alone is never sufficient.
export function customerRegistrationEnabled(env) {
  return customerAuthEnabled(env) && customerEmailEnabled(env) && flagOn(env, 'CUSTOMER_REGISTRATION_ENABLED');
}

// The `/account/*` documents are served only when the surface behind them actually answers, so a visible page
// always means a working service rather than a form that can only fail.
export function customerSurfaceLive(env) {
  return customerAuthEnabled(env) && customerEmailEnabled(env);
}

// The controlled single-recipient delivery test is a separate gate, deliberately not a synonym for
// CUSTOMER_REGISTRATION_ENABLED: while it is on, the public flag stays unset, so /api/customer/config keeps
// reporting registration closed and the account page keeps hiding the form. Only the addresses named in the
// allowlist are admitted, and that list is parsed in customer-auth.js because the email normalisation rules live
// there; this module owns the exact-string switch so every customer gate stays defined in one place.
export const CUSTOMER_TEST_FLAG_NAMES = Object.freeze([
  'CUSTOMER_TEST_REGISTRATION_ENABLED', 'CUSTOMER_TEST_REGISTRATION_EMAILS'
]);

export function customerTestRegistrationEnabled(env) {
  return flagOn(env, 'CUSTOMER_TEST_REGISTRATION_ENABLED');
}
