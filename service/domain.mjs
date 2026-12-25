export const invoiceLabels = {
  vendor: /^(?:vendor|supplier|seller)(?: name)?$/i,
  invoiceId: /^(?:invoice (?:number|no\.?|id|#)|invoice#)$/i,
  currency: /^(?:invoice )?currency$/i,
  invoiceDate: /^(?:invoice date|date of issue|issue date)$/i,
  dueDate: /^(?:payment )?due date$/i,
  subtotal: /^(?:sub[ -]?total|net subtotal)(?: before (?:tax|discount))?$/i,
  tax: /^(?:total tax|tax(?: total)?|vat(?: total)?|gst(?: total)?)$/i,
  discount: /^(?:total )?discounts?(?: total)?$/i,
  total: /^(?:invoice total|grand total|total(?: due)?|amount due)$/i,
};

const limits = BigInt(Number.MAX_SAFE_INTEGER);
export const vendorName = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
export const validId = (s) => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(s);
export const emailAddress = (s) => typeof s === 'string' && /^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(s);

export function validDate(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) ||
      !validDate(value.slice(0, 10))) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString() === (value.length === 20 ? value.replace('Z', '.000Z') : value) ? ms : null;
}

export function minorUnits(value, scale) {
  if (typeof value !== 'string' || !Number.isInteger(scale) || value.length > 32) return null;
  const match = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/.exec(value);
  if (!match || (match[2]?.length ?? 0) > scale) return null;
  const minor = BigInt(match[1].replaceAll(',', '') + (match[2] ?? '').padEnd(scale, '0'));
  return minor <= limits ? Number(minor) : null;
}

function readFields(text) {
  const found = {};
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const match = /^([^:\n]{1,48}):\s*(.*?)\s*$/.exec(raw.trim())
      ?? /^(.{1,48}?)\s{2,}(.*?)\s*$/.exec(raw.trim());
    if (!match) continue;
    const field = Object.keys(invoiceLabels).find((name) => invoiceLabels[name].test(match[1].trim()));
    if (field) (found[field] ??= []).push({ line: index + 1, text: raw.trim(), value: match[2] });
  }
  return found;
}

export function validateInvoice(text, config) {
  const evidence = readFields(text);
  const issues = [];
  const values = {};
  for (const field of Object.keys(invoiceLabels)) {
    const rows = evidence[field] ?? [];
    const distinct = [...new Set(rows.map(({ value }) => value))];
    if (distinct.length > 1) issues.push(`conflicting_${field}`);
    if (distinct.length === 1 && distinct[0]) values[field] = distinct[0];
    if (!rows.length || rows.some(({ value }) => !value)) {
      if (field !== 'dueDate' || rows.length) issues.push(`missing_${field}`);
    }
  }

  const vendor = config.aliases.get(vendorName(values.vendor));
  if (values.vendor && !vendor) issues.push('unregistered_vendor');
  if (values.invoiceId && !validId(values.invoiceId)) issues.push('invalid_invoice_id');
  const scale = Object.hasOwn(config.currencyScales, values.currency) ? config.currencyScales[values.currency] : undefined;
  if (values.currency && scale === undefined) issues.push('unsupported_or_ambiguous_currency');
  for (const key of ['invoiceDate', 'dueDate']) {
    if (values[key] && !validDate(values[key])) issues.push(`invalid_${key}`);
  }
  if (validDate(values.invoiceDate) && validDate(values.dueDate) && values.dueDate < values.invoiceDate) {
    issues.push('due_date_before_invoice_date');
  }

  const amounts = {};
  for (const field of ['subtotal', 'tax', 'discount', 'total']) {
    if (!values[field] || scale === undefined) continue;
    const withoutCode = values[field].startsWith(`${values.currency} `)
      ? values[field].slice(values.currency.length + 1)
      : values[field];
    const amount = minorUnits(withoutCode, scale);
    if (amount === null) issues.push(`invalid_${field}`);
    else amounts[field] = amount;
  }
  if (Object.keys(amounts).length === 4) {
    if (amounts.total <= 0 || amounts.discount > amounts.subtotal) issues.push('invalid_invoice_balance');
    if (BigInt(amounts.subtotal) + BigInt(amounts.tax) - BigInt(amounts.discount) !== BigInt(amounts.total)) {
      issues.push('total_mismatch');
    }
  }

  return {
    identity: vendor && validId(values.invoiceId) ? JSON.stringify([vendor.id, values.invoiceId]) : null,
    vendorId: vendor?.id ?? null,
    approver: vendor?.approver ?? null,
    invoiceId: validId(values.invoiceId) ? values.invoiceId : null,
    currency: scale === undefined ? null : values.currency,
    invoiceDate: validDate(values.invoiceDate) ? values.invoiceDate : null,
    dueDate: validDate(values.dueDate) ? values.dueDate : null,
    totalMinor: amounts.total ?? null,
    amounts,
    evidence,
    issues,
  };
}

export function approvalDecision({ decision, actor, authorized, expires, now, status, versionMatches }) {
  if (!versionMatches || status === 'CONFLICT') return 'STALE';
  if (actor !== authorized) return 'UNAUTHORIZED';
  if (status === 'EXPIRED' || (status === 'PENDING' && now >= expires)) return 'EXPIRED';
  if (status !== 'PENDING') return status;
  if (decision === 'pending') return 'PENDING';
  if (decision === 'approve') return 'APPROVED';
  if (decision === 'reject') return 'REJECTED';
  return 'UNKNOWN';
}

export function validateSettlement(record, config, now) {
  const keys = ['paymentId', 'vendorId', 'invoiceId', 'currency', 'amount', 'settledAt', 'evidenceRef', 'status'];
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.keys(record).length !== keys.length || !keys.every((key) => Object.hasOwn(record, key))) return null;
  const currency = record.currency;
  const settledAt = timestamp(record.settledAt);
  if (!validId(record.paymentId) || !config.vendors.has(record.vendorId) || !validId(record.invoiceId) ||
      typeof currency !== 'string' || !Object.hasOwn(config.currencyScales, currency) ||
      record.status !== 'settled' || !validId(record.evidenceRef) || settledAt === null || settledAt > now) return null;
  const amountMinor = minorUnits(record.amount, config.currencyScales[currency]);
  if (!amountMinor) return null;
  return {
    paymentId: record.paymentId, vendorId: record.vendorId, invoiceId: record.invoiceId,
    identity: JSON.stringify([record.vendorId, record.invoiceId]), currency, amountMinor,
    settledAt, evidenceRef: record.evidenceRef,
  };
}
