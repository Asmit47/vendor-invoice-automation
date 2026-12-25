import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { validateSettlement } from './domain.mjs';
import { openLedger } from './ledger.mjs';
import { createStages, digest, fileBytes, gmailClient, googleLogin } from './integrations.mjs';

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const token = () => randomBytes(32).toString('base64url');
const sessionCookie = '__Host-invoice-session';
const stateCookie = '__Host-invoice-state';
const uuid = /^[0-9a-f-]{36}$/;
const hash = /^[0-9a-f]{64}$/;

const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

function write(res, status, body, type, extra = {}) {
  res.writeHead(status, { ...headers, 'Content-Type': type, ...extra });
  res.end(body);
}

function json(res, status, value) {
  write(res, status, JSON.stringify(value), 'application/json');
}

function page(res, title, html, status = 200) {
  write(res, status, `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>
<style>body{font:16px system-ui;line-height:1.5;max-width:64rem;margin:2rem auto;padding:0 1rem}
a{color:#174399}pre{white-space:pre-wrap;overflow-wrap:anywhere}li{margin-bottom:.6rem}
button{padding:.35rem .7rem;margin:.3rem}.muted{color:#435269}</style>
<main><h1>${escapeHtml(title)}</h1>${html}</main></html>`, 'text/html; charset=utf-8');
}

function redirect(res, location, cookies = []) {
  res.writeHead(303, { ...headers, Location: location, 'Set-Cookie': cookies });
  res.end();
}

const cookie = (name, value, seconds) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`;
const readCookie = (req, name) => (req.headers.cookie ?? '').split(/;\s*/)
  .find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const first = Buffer.from(a);
  const second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
}

async function readBody(req) {
  let length = 0;
  const chunks = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 128 * 1024) throw new Error('body_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

export function createApp(config, overrides = {}) {
  const clock = overrides.clock ?? Date.now;
  const ledger = overrides.ledger ?? openLedger(config.dbPath);
  const gmail = overrides.gmail ?? gmailClient(config);
  const login = overrides.login ?? googleLogin(config.login, `${config.baseUrl}/oauth/callback`);
  const stages = createStages(ledger, gmail, config, { clock, extract: overrides.extract });
  const running = new Set();

  function storeBrowserToken(kind, details, secs) {
    const id = token();
    ledger.run('DELETE FROM browser_tokens WHERE expires<=?', clock());
    ledger.run('INSERT INTO browser_tokens VALUES (?,?,?,?)', digest(id), kind, JSON.stringify(details), clock() + secs * 1000);
    return id;
  }

  function browserToken(id, kind, consume = false) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(id ?? '')) return null;
    const key = digest(id);
    const sql = consume
      ? 'DELETE FROM browser_tokens WHERE id=? AND kind=? AND expires>? RETURNING detail'
      : 'SELECT detail FROM browser_tokens WHERE id=? AND kind=? AND expires>?';
    const row = ledger.get(sql, key, kind, clock());
    return row && JSON.parse(row.detail);
  }

  function csrfForm(path, csrf, content) {
    return `<form method="post" action="${path}"><input type="hidden" name="csrf" value="${csrf}">${content}</form>`;
  }

  function authorizeSession(req) {
    const id = readCookie(req, sessionCookie);
    const session = browserToken(id, 'session');
    const person = session && config.principals.get(session.sub);
    return person && person.email === session.email ? { ...person, ...session, id } : null;
  }

  function dashboard(res, url, actor) {
    const before = Math.min(Number(url.searchParams.get('before') || Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
    const start = Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER;
    const approvals = ledger.all(`
      SELECT id,identity,expires,status FROM approvals WHERE approver=? AND status='PENDING'
      ORDER BY expires`, actor.email);
    const pending = approvals.map((row) =>
      `<li><a href="/approval/${row.id}">${escapeHtml(row.identity)}</a> · ${new Date(row.expires).toISOString()}</li>`);
    let review = '';
    if (actor.reviewer) {
      const events = ledger.all(`
        SELECT * FROM events WHERE seq<? AND type NOT IN
          ('approval_unauthorized','approval_requested','approval_approved','approval_rejected')
        ORDER BY seq DESC LIMIT 51`, start);
      const rows = events.slice(0, 50).map((row) => {
        const document = hash.test(row.target) && ledger.get('SELECT 1 FROM documents WHERE digest=?', row.target);
        const target = document ? `<a href="/evidence/${row.target}">Source evidence</a>` : escapeHtml(row.target);
        const action = row.type === 'processing_error'
          ? csrfForm('/retry-job', actor.csrf, `<input type="hidden" name="id" value="${escapeHtml(row.target)}">
<button>Retry source processing</button>`)
          : '';
        return `<li>${new Date(row.at).toISOString()} · ${escapeHtml(row.type.replaceAll('_', ' '))}
· ${target} ${escapeHtml(row.detail)}${action}</li>`;
      });
      review = `<h2>Review and reconciliation activity</h2><ul>${rows.join('') || '<li>No activity.</li>'}</ul>
${events.length > 50 ? `<p><a href="/?before=${events[49].seq}">Older activity</a></p>` : ''}`;
    }
    page(res, 'Vendor invoices', `<p class="muted">Signed in as ${escapeHtml(actor.email)}</p>
<h2>Your pending approvals</h2><ul>${pending.join('') || '<li>No pending requests.</li>'}</ul>${review}
${csrfForm('/logout', actor.csrf, '<button>Sign out</button>')}`);
  }

  async function handle(req, res) {
    const url = new URL(req.url, config.baseUrl);
    const path = url.pathname;
    if (req.method === 'GET' && path === '/health') return json(res, 200, { ok: true });

    if (path.startsWith('/api/')) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method' });
      const isSettlement = path === '/api/settlements';
      const secret = isSettlement ? config.settlementToken : config.flowToken;
      if (!safeEqual(req.headers.authorization, `Bearer ${secret}`)) return json(res, 401, { error: 'unauthorized' });
      if (isSettlement) {
        let batch;
        try { batch = JSON.parse(await readBody(req)); }
        catch { return json(res, 400, { error: 'invalid_json' }); }
        if (!Array.isArray(batch) || !batch.length || batch.length > 100) {
          return json(res, 422, { error: 'provide_1_to_100_settlements' });
        }
        const records = batch.map((item) => validateSettlement(item, config, clock()));
        const invalid = records.findIndex((item) => item === null);
        if (invalid !== -1) return json(res, 422, { error: 'invalid_settlement', index: invalid });
        return json(res, 200, ledger.recordPayments(records, clock()));
      }
      const name = path.slice('/api/'.length);
      if (!Object.hasOwn(stages, name)) return json(res, 404, { error: 'not_found' });
      if (running.has(name)) return json(res, 200, { status: 'busy' });
      running.add(name);
      try { return json(res, 200, await stages[name]()); }
      finally { running.delete(name); }
    }

    if (req.method === 'GET' && path === '/oauth/callback') {
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const grant = code && safeEqual(state, readCookie(req, stateCookie)) && browserToken(state, 'state', true);
      if (!grant) return page(res, 'Sign-in expired', '<p><a href="/">Return to sign in</a></p>', 403);
      const google = await login.user(code);
      const profile = google && config.principals.get(google.sub);
      if (!profile || google.email_verified !== true || profile.email !== google.email?.toLowerCase()) {
        return page(res, 'Access denied', '<p>This Google account has no configured access.</p>', 403);
      }
      const session = storeBrowserToken('session', { sub: google.sub, email: profile.email, csrf: token() }, 28_800);
      return redirect(res, grant.target, [cookie(sessionCookie, session, 28_800), cookie(stateCookie, '', 0)]);
    }

    const approvalId = /^\/approval\/([^/]+)$/.exec(path)?.[1];
    const sourceId = /^\/(?:evidence|download)\/([^/]+)$/.exec(path)?.[1];
    const actor = authorizeSession(req);
    if (!actor) {
      if (req.method === 'GET' && path === '/') return page(res, 'Vendor invoices', '<p><a href="/login">Sign in with Google</a></p>');
      if (req.method === 'GET' && (path === '/login' || uuid.test(approvalId ?? ''))) {
        const state = storeBrowserToken('state', { target: approvalId ? path : '/' }, 600);
        return redirect(res, login.authorize(state), [cookie(stateCookie, state, 600)]);
      }
      return page(res, 'Sign-in required', '<p><a href="/">Return to sign in</a></p>', 401);
    }

    let form;
    if (req.method === 'POST') {
      if (req.headers.origin !== config.baseUrl) return page(res, 'Invalid request', '', 403);
      form = new URLSearchParams(await readBody(req));
      if (!safeEqual(form.get('csrf'), actor.csrf)) return page(res, 'Invalid request', '', 403);
    }
    if (form && path === '/logout') {
      browserToken(actor.id, 'session', true);
      return redirect(res, '/', [cookie(sessionCookie, '', 0)]);
    }
    if (form && path === '/retry-job' && actor.reviewer) {
      ledger.transaction(() => {
        const id = form.get('id');
        const result = ledger.run("UPDATE jobs SET status='QUEUED',attempts=0,due=0 WHERE id=? AND status='ERROR'", id);
        if (result.changes) ledger.event('processing_retry', id, actor.email, clock(), false);
      });
      return redirect(res, '/');
    }
    if (req.method === 'GET' && path === '/') return dashboard(res, url, actor);
    if (uuid.test(approvalId ?? '')) {
      ledger.expire(clock());
      const row = ledger.get('SELECT * FROM approvals WHERE id=?', approvalId);
      if (!row || (!actor.reviewer && row.approver !== actor.email)) return page(res, 'Approval unavailable', '', 404);
      if (form) {
        const result = ledger.decide(row.id, form.get('decision'), actor.email, clock());
        return page(res, 'Approval decision', `<p>${escapeHtml(result)}</p><p><a href="/">Return to invoices</a></p>`,
          result === 'UNAUTHORIZED' ? 403 : result === 'UNKNOWN' ? 422 : 200);
      }
      const actions = row.status === 'PENDING' && row.approver === actor.email
        ? csrfForm(path, actor.csrf, '<button name="decision" value="approve">Approve</button><button name="decision" value="reject">Reject</button>')
        : '';
      return page(res, 'Invoice approval', `<p>${escapeHtml(row.identity)} · ${row.status}</p>
<p><a href="/evidence/${row.digest}">Review source evidence</a></p>${actions}<p><a href="/">Return to invoices</a></p>`);
    }
    if (req.method === 'GET' && hash.test(sourceId ?? '')) {
      const row = ledger.get('SELECT * FROM documents WHERE digest=?', sourceId);
      const canRead = actor.reviewer || ledger.get('SELECT 1 FROM approvals WHERE digest=? AND approver=?', sourceId, actor.email);
      if (!row || !canRead) return page(res, 'Evidence unavailable', '', 404);
      if (path.startsWith('/download/')) {
        const bytes = await fileBytes(gmail, JSON.parse(row.source));
        if (digest(bytes) !== row.digest) return page(res, 'Source attachment changed', '', 409);
        return write(res, 200, bytes, 'application/octet-stream', { 'Content-Disposition': 'attachment; filename="invoice-source"' });
      }
      const source = JSON.parse(row.source);
      const detail = JSON.parse(row.detail);
      return page(res, 'Invoice source evidence', `<p>${escapeHtml(source.filename)}</p>
<p><a href="/download/${sourceId}">Download original attachment</a></p>
<pre>${escapeHtml(JSON.stringify({ issues: detail.issues, evidence: detail.evidence }, null, 2))}</pre>
<p><a href="/">Return to invoices</a></p>`);
    }
    return page(res, 'Page unavailable', '', 404);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error('Request failed:', error.constructor.name);
      if (!res.headersSent) json(res, 500, { error: 'request_failed' });
      else res.destroy();
    });
  });
  return { server, ledger, stages };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const config = loadConfig(process.env);
  const { server } = createApp(config);
  server.listen(config.port, '127.0.0.1', () => console.log(`Listening on 127.0.0.1:${config.port}`));
}
