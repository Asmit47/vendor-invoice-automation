import { emailAddress, timestamp, validId, vendorName } from './domain.mjs';

export function loadConfig(env) {
  function required(key) {
    if (!env[key]) throw new Error(`Set ${key}`);
    return env[key];
  }
  function json(key) {
    try { return JSON.parse(required(key)); }
    catch { throw new Error(`Set valid JSON in ${key}`); }
  }
  function address(value, key) {
    if (!emailAddress(value)) throw new Error(`Invalid email in ${key}`);
    return value.toLowerCase();
  }
  function bearer(key) {
    const value = required(key);
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(value)) throw new Error(`Set a random token in ${key}`);
    return value;
  }
  const base = new URL(required('PUBLIC_ORIGIN'));
  if (base.protocol !== 'https:' || base.origin !== env.PUBLIC_ORIGIN || base.username || base.password) {
    throw new Error('Set PUBLIC_ORIGIN to the HTTPS origin with no trailing slash');
  }
  const flowToken = bearer('FLOW_TOKEN');
  const settlementToken = bearer('SETTLEMENT_TOKEN');
  if (flowToken === settlementToken) throw new Error('Use separate flow and settlement credentials');

  const principals = new Map();
  const emails = new Set();
  for (const user of json('USERS_JSON')) {
    const email = address(user.email, 'USERS_JSON');
    if (!/^\d{8,40}$/.test(user.sub) || typeof user.sub !== 'string' ||
        principals.has(user.sub) || emails.has(email) || typeof user.reviewer !== 'boolean') {
      throw new Error('Configure unique Google subject IDs and emails in USERS_JSON');
    }
    principals.set(user.sub, { email, reviewer: user.reviewer });
    emails.add(email);
  }
  if (![...principals.values()].some((user) => user.reviewer)) throw new Error('Configure a reviewer');

  const vendors = new Map();
  const aliases = new Map();
  for (const entry of json('VENDORS_JSON')) {
    const approver = address(entry.approver, 'VENDORS_JSON');
    if (!validId(entry.id) || vendors.has(entry.id) || !emails.has(approver) ||
        !Array.isArray(entry.aliases) || !entry.aliases.length) throw new Error('Invalid vendor or approver');
    const vendor = { id: entry.id, approver };
    for (const name of entry.aliases) {
      const alias = vendorName(name);
      if (typeof name !== 'string' || !alias || aliases.has(alias)) throw new Error('Vendor aliases must be unique');
      aliases.set(alias, vendor);
    }
    vendors.set(entry.id, vendor);
  }
  if (!vendors.size) throw new Error('Configure a vendor');

  const currencyScales = json('CURRENCY_SCALES_JSON');
  const supported = new Set(Intl.supportedValuesOf('currency'));
  if (!currencyScales || Array.isArray(currencyScales) || typeof currencyScales !== 'object' ||
      !Object.keys(currencyScales).length) throw new Error('Configure supported currency codes');
  for (const [code, scale] of Object.entries(currencyScales)) {
    const digits = supported.has(code)
      ? new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits
      : null;
    if (scale !== digits) throw new Error('Currency scales must match supported ISO currency codes');
  }
  const startAt = timestamp(required('GMAIL_START_AT'));
  const invoiceLabel = required('GMAIL_INVOICE_LABEL_ID');
  const paymentLabel = env.GMAIL_PAYMENT_LABEL_ID;
  if (startAt === null || invoiceLabel === paymentLabel ||
      ![invoiceLabel, paymentLabel].filter(Boolean).every((label) => /^Label_[0-9]+$/.test(label))) {
    throw new Error('Set a UTC cutover timestamp and distinct custom Gmail label IDs');
  }
  const approvalHours = Number(env.APPROVAL_HOURS ?? 72);
  const port = Number(env.PORT ?? 8787);
  if (!Number.isInteger(approvalHours) || approvalHours < 1 || approvalHours > 720 ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid approval hours or port');

  return {
    baseUrl: base.origin, flowToken, settlementToken, principals, vendors, aliases, currencyScales,
    startAt, approvalHours, port, dbPath: required('DATABASE_PATH'),
    digestEmail: env.DIGEST_EMAIL ? address(env.DIGEST_EMAIL, 'DIGEST_EMAIL') : '',
    labels: { invoice_mail: invoiceLabel, ...(paymentLabel && { payment_mail: paymentLabel }) },
    gmail: {
      id: required('GMAIL_CLIENT_ID'), secret: required('GMAIL_CLIENT_SECRET'),
      refreshToken: required('GMAIL_REFRESH_TOKEN'), email: address(required('GMAIL_EMAIL'), 'GMAIL_EMAIL'),
    },
    login: { id: required('LOGIN_CLIENT_ID'), secret: required('LOGIN_CLIENT_SECRET') },
  };
}
