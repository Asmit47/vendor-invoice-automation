import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import { validateInvoice, validateSettlement, minorUnits } from '../service/domain.mjs';
import { openLedger } from '../service/ledger.mjs';
import { createStages, digest, IntegrationError } from '../service/integrations.mjs';
import { createApp } from '../service/server.mjs';

const sample = (file) => readFileSync(new URL(`../examples/sample-invoices/${file}`, import.meta.url), 'utf-8');
const expected = JSON.parse(readFileSync(new URL('../examples/expected-results.json', import.meta.url)));
const approver = 'approver@example.invalid';
const reviewer = 'reviewer@example.invalid';
const vendor = { id: 'example-supply', approver };
const invoiceId = 'INV-1042';
const identity = JSON.stringify([vendor.id, invoiceId]);
const t0 = Date.parse('2026-01-20T00:00:00Z');
const config = {
  baseUrl: 'https://invoices.example.invalid', dbPath: ':memory:',
  flowToken: 'fake-flow-token', settlementToken: 'fake-settlement-token',
  currencyScales: { USD: 2, EUR: 2, JPY: 0 },
  vendors: new Map([[vendor.id, vendor], ['other', { id: 'other', approver }]]),
  aliases: new Map([['example supply co.', vendor]]),
  principals: new Map([
    ['1000000001', { email: approver, reviewer: false }],
    ['1000000002', { email: reviewer, reviewer: true }],
  ]),
  labels: { invoice_mail: 'Label_100', payment_mail: 'Label_200' },
  startAt: t0 - 86_400_000, approvalHours: 72, digestEmail: reviewer,
};

function fixture(name, ledger, now = t0) {
  const text = sample(name);
  return ledger.transaction(() => ledger.capture(
    digest(text), { messageId: name, part: '1', filename: name },
    validateInvoice(text, config), config, now,
  ));
}

function approval(ledger) {
  return ledger.get('SELECT * FROM approvals WHERE identity=?', identity);
}

function settlement(patch = {}) {
  return {
    paymentId: 'BANK-101', vendorId: vendor.id, invoiceId, currency: 'USD', amount: '119.60',
    settledAt: new Date(t0 + 60_000).toISOString(), evidenceRef: 'export/BANK-101',
    status: 'settled', ...patch,
  };
}

test('fixtures use source lines, integer amounts, and a stable identity', () => {
  const ledger = openLedger(':memory:');
  for (const row of expected.invoices) {
    const result = validateInvoice(sample(row.file), config);
    for (const name of ['invoiceId', 'currency', 'totalMinor', 'issues']) assert.deepEqual(result[name], row[name]);
    assert.equal(fixture(row.file, ledger), row.state);
  }
  assert.equal(approval(ledger).status, 'STALE');
  assert.equal(ledger.decide(approval(ledger).id, 'approve', approver, t0 + 3), 'STALE');
  assert.equal(fixture('valid.txt', ledger), 'DUPLICATE');
  assert.equal(ledger.get('SELECT COUNT(*) AS n FROM notices').n, 1);
  assert.equal(ledger.claimNotice(t0 + 4, 'approval'), null);
  ledger.db.close();
});

test('missing, conflicting, unregistered, and imprecise field evidence fail closed', () => {
  const source = sample('valid.txt');
  const check = (input) => validateInvoice(input, config);
  assert.ok(check(source.replace('Discount: 10.00', '')).issues.includes('missing_discount'));
  assert.ok(check(source.replace('Tax: 9.60', '')).issues.includes('missing_tax'));
  assert.ok(check(source.replace('120.00', '120.001')).issues.includes('invalid_subtotal'));
  assert.ok(check(source.replace('2026-01-15', '2026-02-31')).issues.includes('invalid_invoiceDate'));
  assert.ok(check(source + 'Currency: EUR\n').issues.includes('conflicting_currency'));
  assert.ok(check(source.replace('Example Supply Co.', 'Other vendor')).issues.includes('unregistered_vendor'));
  assert.equal(check(source.replace('Due Date: 2026-02-14\n', '')).dueDate, null);
  assert.match(check(source).evidence.total[0].text, /119\.60/);
  assert.equal(minorUnits('1,234.5', 2), 123450);
  assert.equal(minorUnits('123.01', 0), null);
});

test('approval verifies assigned actor, decision vocabulary, expiry, and replay', () => {
  const ledger = openLedger(':memory:');
  fixture('valid.txt', ledger);
  const row = approval(ledger);
  for (const [value, actor, outcome] of [
    ['pending', approver, expected.approval.pending],
    ['unrecognized approval text', approver, expected.approval.unrecognized],
    ['approve', reviewer, expected.approval.otherActor],
  ]) assert.equal(ledger.decide(row.id, value, actor, t0 + 1), outcome);
  assert.equal(approval(ledger).status, 'PENDING');
  assert.equal(ledger.decide(row.id, 'approve', approver, t0 + 2), expected.approval.approve);
  assert.equal(ledger.decide(row.id, 'reject', approver, t0 + 3), 'APPROVED');
  assert.equal(ledger.get('SELECT approved_at FROM invoices').approved_at, t0 + 2);
  ledger.db.close();

  for (const [value, time, result] of [
    ['reject', t0 + 1, expected.approval.reject],
    ['approve', t0 + config.approvalHours * 3_600_000, expected.approval.expired],
  ]) {
    const separate = openLedger(':memory:');
    fixture('valid.txt', separate);
    assert.equal(separate.decide(approval(separate).id, value, approver, time), result);
    assert.equal(separate.get('SELECT approved_at FROM invoices').approved_at, null);
    separate.db.close();
  }
});

test('settlement validity and the full payment match matrix', () => {
  for (const patch of [
    { status: 'pending' }, { evidenceRef: '' }, { amount: '119.601' }, { amount: '0' },
    { settledAt: '2026-02-30T00:00:00Z' }, { currency: 'XXX' }, { vendorId: 'unknown' },
  ]) assert.equal(validateSettlement(settlement(patch), config, t0 + 120_000), null);

  for (const [name, patches, approve = true] of [
    ['exact', [{}]],
    ['lowerAmount', [{ amount: '100.00' }]],
    ['higherAmount', [{ amount: '119.61' }]],
    ['wrongCurrency', [{ currency: 'EUR' }]],
    ['wrongVendor', [{ vendorId: 'other' }]],
    ['wrongInvoice', [{ invoiceId: 'INV-1043' }]],
    ['multipleCandidates', [{}, { paymentId: 'BANK-102', evidenceRef: 'export/BANK-102', amount: '5.00' }]],
    ['duplicateEvidence', [{}, { paymentId: 'BANK-102', vendorId: 'other' }]],
    ['withoutPriorApproval', [{}], false],
    ['withoutPriorApproval', [{ settledAt: new Date(t0 + 1).toISOString() }]],
    ['changedRecord', [{}, { amount: '100.00' }]],
  ]) {
    const ledger = openLedger(':memory:');
    const now = t0 + 120_000;
    fixture('valid.txt', ledger);
    if (approve) ledger.decide(approval(ledger).id, 'approve', approver, t0 + 1);
    const records = patches.map((patch) => validateSettlement(settlement(patch), config, now));
    ledger.recordPayments(records, now);
    ledger.reconcile(now);
    assert.equal(ledger.get("SELECT result FROM payments WHERE id='BANK-101'").result, expected.settlements[name], name);
    assert.equal(ledger.get('SELECT status FROM invoices').status === 'PAID', name === 'exact', name);
    assert.equal(ledger.reconcile(now), 0);
    ledger.db.close();
  }
});

test('settlement replay is idempotent and later contradictory evidence opens review', () => {
  const ledger = openLedger(':memory:');
  fixture('valid.txt', ledger);
  ledger.decide(approval(ledger).id, 'approve', approver, t0 + 1);
  const now = t0 + 120_000;
  const initial = validateSettlement(settlement(), config, now);
  assert.deepEqual(ledger.recordPayments([initial], now), { created: 1, conflicts: 0 });
  assert.deepEqual(ledger.recordPayments([initial], now), { created: 0, conflicts: 0 });
  ledger.reconcile(now);
  assert.equal(ledger.get('SELECT status FROM invoices').status, 'PAID');
  const later = validateSettlement(settlement({ paymentId: 'BANK-102', evidenceRef: 'export/BANK-102' }), config, now);
  ledger.recordPayments([later], now);
  ledger.reconcile(now);
  assert.deepEqual({ ...ledger.get('SELECT status,matched_payment FROM invoices') },
    { status: 'PAYMENT_REVIEW', matched_payment: 'BANK-101' });
  ledger.db.close();
});

function message(...files) {
  return {
    internalDate: String(t0),
    payload: { mimeType: 'multipart/mixed', parts: files.map((file, i) => {
      const bytes = Buffer.from(sample(file));
      return { partId: String(i + 1), filename: file, mimeType: 'text/plain',
        body: { data: bytes.toString('base64url'), size: bytes.length } };
    }) },
  };
}

test('discovery persists Gmail pages and capture deduplicates at attachment level', async () => {
  const ledger = openLedger(':memory:');
  const singleLabel = { ...config, labels: { invoice_mail: 'Label_100' } };
  const messages = { m1: message('valid.txt', 'unclear.txt'), m2: message('valid.txt', 'bad-total.txt') };
  let call = 0;
  const gmail = {
    list: async (params) => {
      call++;
      if (call === 1) {
        assert.equal(params.pageToken, undefined);
        return { messages: [{ id: 'm1' }], nextPageToken: 'next' };
      }
      assert.equal(params.pageToken, 'next');
      return { messages: [{ id: 'm2' }] };
    },
    message: async (id) => messages[id],
  };
  await createStages(ledger, gmail, singleLabel, { clock: () => t0 }).discover();
  assert.equal(ledger.get('SELECT page_token FROM scans').page_token, 'next');
  const stages = createStages(ledger, gmail, singleLabel, { clock: () => t0 + 600_000 });
  await stages.discover();
  assert.equal(ledger.get('SELECT * FROM scans'), undefined);
  assert.equal((await stages.capture()).completed, 6);
  assert.equal(ledger.get("SELECT COUNT(*) AS n FROM jobs WHERE kind='attachment'").n, 4);
  assert.equal(ledger.get('SELECT COUNT(*) AS n FROM documents').n, 3);
  assert.equal(ledger.get("SELECT COUNT(*) AS n FROM notices WHERE kind='approval'").n, 1);
  ledger.db.close();
});

test('expired page token restarts the same window and keeps queued messages', async () => {
  const ledger = openLedger(':memory:');
  const one = { ...config, labels: { invoice_mail: 'Label_100' } };
  let calls = 0;
  const seen = [];
  const gmail = { list: async (params) => {
    seen.push(params);
    calls++;
    if (calls === 2) throw new IntegrationError('gmail_http_400', false, 400);
    return { messages: [{ id: 'm1' }], nextPageToken: calls === 1 ? 'expired' : undefined };
  } };
  const stages = createStages(ledger, gmail, one, { clock: () => t0 });
  await stages.discover();
  assert.equal((await stages.discover()).errors.invoice_mail, 'gmail_http_400');
  await stages.discover();
  assert.equal(seen[2].q, seen[0].q);
  assert.equal(seen[2].pageToken, undefined);
  assert.equal(ledger.get('SELECT COUNT(*) AS n FROM jobs').n, 1);
  ledger.db.close();
});

test('a failed invoice job backs off while the next one succeeds', async () => {
  const ledger = openLedger(':memory:');
  let now = t0;
  let fail = true;
  const gmail = { message: async (id) => {
    if (id === 'bad' && fail) throw new IntegrationError('gmail_http_503', true, 503);
    return message('valid.txt');
  } };
  ledger.queue('first', 'invoice_mail', { messageId: 'bad' });
  ledger.queue('second', 'invoice_mail', { messageId: 'good' });
  const stages = createStages(ledger, gmail, config, { clock: () => now });
  assert.deepEqual(await stages.capture(), { completed: 2, errors: 1 });
  assert.equal(ledger.get("SELECT status FROM jobs WHERE id='first'").status, 'QUEUED');
  fail = false;
  now += 60_001;
  assert.deepEqual(await stages.capture(), { completed: 2, errors: 0 });
  assert.equal(ledger.get('SELECT COUNT(*) AS n FROM approvals').n, 1);
  ledger.db.close();
});

test('outbox does not repeat an ambiguous approval send or send empty digests', async () => {
  const ledger = openLedger(':memory:');
  fixture('valid.txt', ledger);
  const sends = [];
  let now = t0;
  const stages = createStages(ledger, { send: async (notice) => {
    sends.push(notice.kind);
    if (notice.kind === 'approval') throw new Error('connection lost after initiating send');
    return 'mail-id';
  } }, config, { clock: () => now });
  assert.equal((await stages.digest()).queued, false);
  assert.equal((await stages.approvals()).unknown, 1);
  assert.equal((await stages.approvals()).unknown, 0);
  assert.equal((await stages.digest()).sent, 1);
  assert.equal((await stages.digest()).queued, false);
  now += 86_400_000;
  assert.equal((await stages.digest()).queued, false);
  assert.deepEqual(sends, ['approval', 'digest']);
  const another = openLedger(':memory:');
  fixture('valid.txt', another);
  another.claimNotice(t0, 'approval');
  assert.equal(another.claimNotice(t0 + 120_001, 'approval'), null);
  assert.equal(another.get('SELECT status FROM notices').status, 'UNKNOWN');
  another.db.close();
  ledger.db.close();
});

test('sanitized export keeps the source schedule and uses only the configured service stages', async () => {
  const template = JSON.parse(readFileSync(new URL('../workflows/vendor-bill-capture.json', import.meta.url)));
  assert.equal(template.flows.length, 1);
  const { trigger } = template.flows[0];
  assert.equal(trigger.settings.triggerName, 'every_x_minutes');
  assert.equal(trigger.settings.input.minutes, 10);
  const init = trigger.nextAction;
  const code = await import(`data:text/javascript;base64,${Buffer.from(init.settings.sourceCode.code).toString('base64')}`);
  await assert.rejects(code.code(init.settings.input));
  assert.deepEqual(await code.code({ origin: config.baseUrl.replace('.invalid', '.org') }),
    { origin: config.baseUrl.replace('.invalid', '.org') });
  const paths = [];
  for (let step = init.nextAction; step; step = step.nextAction) {
    assert.equal(step.settings.actionName, 'send_request');
    assert.equal(step.settings.input.headers.Authorization, 'Bearer REPLACE_WITH_FLOW_TOKEN');
    assert.equal(step.settings.errorHandlingOptions.retryOnFailure.value, false);
    assert.match(step.settings.input.url, /^\{\{step_2\['output'\]\.origin\}\}\/api\//);
    paths.push(step.settings.input.url.split('/').pop());
  }
  assert.deepEqual(paths, ['discover', 'capture', 'approvals', 'payments', 'digest']);
  assert.doesNotMatch(JSON.stringify(template), /connections\['|sampleDataFileId|@gmail\.com|@activepieces\/piece-ai/);
});

test('HTTP flow, authenticated decision, and trusted settlement run together', async (t) => {
  let now = t0;
  const mails = [];
  const app = createApp(config, {
    clock: () => now,
    gmail: {
      list: async ({ labelIds }) => ({ messages: labelIds === 'Label_100' ? [{ id: 'invoice' }] : [{ id: 'hint' }] }),
      message: async () => message('valid.txt'),
      send: async (row) => { mails.push(row); return 'sent-1'; },
    },
    login: {
      authorize: (state) => `https://accounts.example.invalid/?state=${state}`,
      user: async (code) => ({
        sub: code === 'reviewer' ? '1000000002' : '1000000001',
        email: code === 'reviewer' ? reviewer : approver, email_verified: code !== 'unverified',
      }),
    },
  });
  t.after(() => app.ledger.db.close());
  // Invoke the server's request listener directly so the suite also runs offline in restricted sandboxes.
  const request = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = Readable.from(body ? [Buffer.from(String(body))] : []);
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
    let status;
    let fields;
    app.server.emit('request', req, {
      get headersSent() { return status !== undefined; },
      writeHead(code, responseHeaders) {
        status = code;
        fields = new Headers(responseHeaders);
      },
      end(data) { resolve(new Response(data ?? null, { status, headers: fields })); },
      destroy() { reject(new Error('Response interrupted')); },
    });
  });
  const api = (name, token, body) => request(`/api/${name}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, body,
  });
  for (const name of ['discover', 'capture', 'approvals', 'payments']) {
    assert.equal((await api(name, config.flowToken)).status, 200);
  }
  assert.equal(mails.length, 1);
  assert.equal(app.ledger.get("SELECT COUNT(*) AS n FROM events WHERE type='payment_email_for_review'").n, 1);
  assert.equal(app.ledger.get('SELECT status FROM invoices').status, 'PENDING');
  const link = new URL(mails[0].body.match(/https:\/\/[^\s]+/)[0]).pathname;

  async function logIn(code) {
    const response = await request(link);
    const state = new URL(response.headers.get('location')).searchParams.get('state');
    const stateCookie = response.headers.get('set-cookie').split(';')[0];
    assert.equal((await request(`/oauth/callback?state=${state}&code=${code}`)).status, 403);
    return request(`/oauth/callback?state=${state}&code=${code}`, { headers: { Cookie: stateCookie } });
  }

  assert.equal((await logIn('unverified')).status, 403);
  const response = await logIn('approver');
  assert.equal(response.status, 303);
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const page = await (await request(link, { headers: { Cookie: cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)[1];
  const form = new URLSearchParams({ csrf, decision: 'approve', actor: reviewer });
  assert.equal((await request(link, { method: 'POST', headers: { Cookie: cookie }, body: form })).status, 403);
  now++;
  assert.equal((await request(link, {
    method: 'POST', headers: { Cookie: cookie, Origin: config.baseUrl }, body: form,
  })).status, 200);
  assert.equal(app.ledger.get('SELECT status FROM invoices').status, 'APPROVED');
  now = t0 + 120_000;
  const paid = JSON.stringify([settlement()]);
  assert.equal((await api('settlements', config.flowToken, paid)).status, 401);
  assert.equal((await api('settlements', config.settlementToken, JSON.stringify([settlement({ status: 'pending' })]))).status, 422);
  assert.equal((await api('settlements', config.settlementToken, paid)).status, 200);
  assert.equal((await api('payments', config.flowToken)).status, 200);
  assert.equal(app.ledger.get('SELECT status FROM invoices').status, 'PAID');
});

test('leases, cursors, and notification uncertainty survive a database reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'invoice-test-'));
  const path = join(dir, 'ledger.sqlite');
  const first = openLedger(path);
  const scan = first.scan('invoice_mail', 12345);
  first.savePage(scan, [{ id: 'm1' }], 'page-2');
  assert.ok(first.claimJob(t0));
  fixture('valid.txt', first);
  assert.ok(first.claimNotice(t0, 'approval'));
  first.db.close();

  const restarted = openLedger(path);
  t.after(() => { restarted.db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(restarted.get('SELECT page_token FROM scans').page_token, 'page-2');
  assert.equal(restarted.claimJob(t0 + 500), null);
  assert.equal(restarted.claimJob(t0 + 120_001), null);
  assert.equal(restarted.claimJob(t0 + 180_002)?.attempts, 2);
  assert.equal(restarted.claimNotice(t0 + 120_001, 'approval'), null);
  assert.equal(restarted.get('SELECT status FROM notices').status, 'UNKNOWN');
});

test('an uncertain digest does not create a self-repeating digest', async () => {
  const ledger = openLedger(':memory:');
  fixture('unclear.txt', ledger);
  let now = t0;
  const stages = createStages(ledger, { send: async () => { throw new Error('lost response'); } },
    config, { clock: () => now });
  assert.equal((await stages.digest()).unknown, 1);
  now += 86_400_000;
  assert.equal((await stages.digest()).queued, false);
  ledger.db.close();
});
