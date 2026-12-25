import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { validateInvoice } from './domain.mjs';

const exec = promisify(execFile);
const gmailBase = 'https://gmail.googleapis.com/gmail/v1/users/me';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const maxFile = 10 * 1024 * 1024;
export const digest = (data) => createHash('sha256').update(data).digest('hex');

export class IntegrationError extends Error {
  constructor(code, retry = false, status = 0) {
    super(code);
    this.retry = retry;
    this.status = status;
  }
}

async function jsonRequest(url, options, label) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(9_000) });
  } catch {
    throw new IntegrationError(`${label}_unavailable`, true);
  }
  if (!response.ok) throw new IntegrationError(
    `${label}_http_${response.status}`, [403, 408, 429].includes(response.status) || response.status >= 500, response.status,
  );
  try {
    return await response.json();
  } catch {
    throw new IntegrationError(`${label}_invalid_response`, true);
  }
}

function googleToken(client, params) {
  return jsonRequest(tokenEndpoint, {
    method: 'POST',
    body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, ...params }),
  }, 'google_token');
}

export function googleLogin(client, redirectUrl) {
  return {
    authorize(state) {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({
        client_id: client.id, redirect_uri: redirectUrl, response_type: 'code',
        scope: 'openid email', state, prompt: 'select_account',
      });
      return url.href;
    },
    async user(code) {
      const token = await googleToken(client, {
        grant_type: 'authorization_code', redirect_uri: redirectUrl, code,
      });
      if (typeof token.access_token !== 'string') return null;
      return jsonRequest('https://openidconnect.googleapis.com/v1/userinfo',
        { headers: { Authorization: `Bearer ${token.access_token}` } }, 'google_identity');
    },
  };
}

export function gmailClient(config) {
  let cached;
  let refreshing;
  async function accessToken() {
    if (cached && cached.until > Date.now()) return cached.token;
    refreshing ??= googleToken(config.gmail, {
      grant_type: 'refresh_token', refresh_token: config.gmail.refreshToken,
    }).then((value) => {
      if (typeof value.access_token !== 'string') throw new IntegrationError('gmail_token_missing');
      cached = { token: value.access_token, until: Date.now() + (Number(value.expires_in) - 60) * 1_000 };
      return cached.token;
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }
  async function request(path, params = {}, body) {
    const token = await accessToken();
    return jsonRequest(`${gmailBase}${path}?${new URLSearchParams(params)}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    }, 'gmail');
  }
  return {
    list: (params) => request('/messages', params),
    message: (id) => request(`/messages/${encodeURIComponent(id)}`, { format: 'full' }),
    attachment: (message, id) => request(
      `/messages/${encodeURIComponent(message)}/attachments/${encodeURIComponent(id)}`,
    ),
    async send(row) {
      const host = new URL(config.baseUrl).hostname;
      const messageId = `<${digest(row.id)}@${host}>`;
      const raw = [
        `From: ${config.gmail.email}`, `To: ${row.recipient}`, `Subject: ${row.subject}`,
        `Message-ID: ${messageId}`, 'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '',
        Buffer.from(row.body).toString('base64').match(/.{1,76}/g).join('\r\n'),
      ].join('\r\n');
      const result = await request('/messages/send', {}, { raw: Buffer.from(raw).toString('base64url') });
      if (typeof result.id !== 'string' || !result.id) throw new IntegrationError('gmail_send_receipt_missing');
      return result.id;
    },
  };
}

export function attachments(message) {
  const result = [];
  function visit(part, path) {
    if (!part) return;
    const disposition = part.headers?.find(({ name }) => name.toLowerCase() === 'content-disposition');
    if (part.filename && !/^inline\b/i.test(disposition?.value ?? '')) {
      result.push({ part: part.partId || path, filename: part.filename, mime: part.mimeType, size: part.body?.size });
    }
    // Attached messages are independent documents and are routed for review.
    if (!part.filename) part.parts?.forEach((child, index) => visit(child, `${path}.${index}`));
  }
  visit(message.payload, 'root');
  return result;
}

export async function fileBytes(gmail, source) {
  const mail = await gmail.message(source.messageId);
  function find(part, path) {
    if (!part) return undefined;
    if ((part.partId || path) === source.part && part.filename) return part;
    for (const [index, child] of (part.parts ?? []).entries()) {
      const match = find(child, `${path}.${index}`);
      if (match) return match;
    }
    return undefined;
  }
  const body = find(mail.payload, 'root')?.body;
  if (!body) throw new IntegrationError('attachment_missing');
  if (!Number.isSafeInteger(body.size) || body.size <= 0 || body.size > maxFile) {
    throw new IntegrationError('unsupported_attachment_size');
  }
  const value = body.attachmentId ? await gmail.attachment(source.messageId, body.attachmentId) : body;
  if (typeof value.data !== 'string' || value.data.length > Math.ceil(maxFile * 4 / 3) + 4 ||
      !/^[\w-]+={0,2}$/.test(value.data)) throw new IntegrationError('invalid_attachment_data');
  const bytes = Buffer.from(value.data, 'base64url');
  if (bytes.length !== body.size) throw new IntegrationError('attachment_size_mismatch', true);
  return bytes;
}

export async function extractText(bytes, mime, filename) {
  if (bytes.subarray(0, 5).toString() === '%PDF-') {
    const dir = await mkdtemp(join(tmpdir(), 'invoice-'));
    const file = join(dir, 'input.pdf');
    try {
      await writeFile(file, bytes, { mode: 0o600 });
      const { stdout } = await exec('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], {
        timeout: 8_000, maxBuffer: 256 * 1024,
      });
      return stdout;
    } catch (error) {
      if (error.code === 'ENOENT') throw new IntegrationError('pdftotext_missing');
      throw new IntegrationError('unreadable_pdf');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (mime === 'text/plain' && /\.txt$/i.test(filename) && bytes.length <= 256 * 1024) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw new IntegrationError('invalid_attachment_encoding');
    }
  }
  throw new IntegrationError('unsupported_attachment_type');
}

export function createStages(ledger, gmail, config, { clock = Date.now, extract = extractText } = {}) {
  async function discover() {
    const counts = {};
    const errors = {};
    for (const [kind, label] of Object.entries(config.labels)) {
      const scan = ledger.scan(kind, Math.floor(clock() / 1000));
      const params = {
        labelIds: label, maxResults: '100',
        q: `after:${Math.floor(config.startAt / 1000) - 1} before:${scan.before_second}`,
      };
      if (scan.page_token) params.pageToken = scan.page_token;
      try {
        const page = await gmail.list(params);
        const messages = page.messages ?? [];
        if (!Array.isArray(messages) || messages.some(({ id }) => typeof id !== 'string' || !id)) {
          throw new IntegrationError('gmail_invalid_message_page');
        }
        const next = page.nextPageToken || null;
        if (next && (typeof next !== 'string' || next === scan.page_token)) {
          throw new IntegrationError('gmail_invalid_next_page');
        }
        ledger.savePage(scan, messages, next);
        counts[kind] = { messages: messages.length, more: Boolean(next) };
      } catch (error) {
        if (!(error instanceof IntegrationError)) throw error;
        ledger.transaction(() => {
          const restart = scan.page_token && (error.status === 400 || error.message === 'gmail_invalid_next_page');
          ledger.run('UPDATE scans SET page_token=?,last_error=? WHERE kind=?',
            restart ? null : scan.page_token, error.message, kind);
          if (scan.last_error !== error.message && !restart) {
            ledger.event('mail_discovery_error', kind, error.message, clock());
          }
        });
        errors[kind] = error.message;
      }
    }
    return { counts, errors };
  }

  async function processJob(job) {
    const source = job.source;
    if (job.kind === 'attachment') {
      const bytes = await fileBytes(gmail, source);
      const hash = digest(bytes);
      if (ledger.get('SELECT 1 FROM documents WHERE digest=?', hash)) {
        return ledger.finishJob(job, `DUPLICATE:${hash}`, clock());
      }
      let invoice;
      try {
        invoice = validateInvoice(await extract(bytes, source.mime, source.filename), config);
      } catch (error) {
        if (!(error instanceof IntegrationError) || error.retry || error.message === 'pdftotext_missing') throw error;
        invoice = { identity: null, evidence: {}, issues: [error.message] };
      }
      return ledger.finishJob(job, hash, clock(), () => ledger.capture(hash, source, invoice, config, clock()));
    }
    const message = await gmail.message(source.messageId);
    if (!/^\d+$/.test(message.internalDate ?? '')) throw new IntegrationError('missing_gmail_internal_date');
    if (Number(message.internalDate) < config.startAt) return ledger.finishJob(job, 'BEFORE_CUTOVER', clock());
    if (job.kind === 'payment_mail') return ledger.finishJob(job, 'ADVISORY', clock(), () => {
      ledger.event('payment_email_for_review', source.messageId, 'Check the settlement register.', clock());
    });
    return ledger.finishJob(job, 'ATTACHMENTS_QUEUED', clock(), () => {
      const files = attachments(message);
      for (const file of files) {
        ledger.queue(JSON.stringify(['attachment', source.messageId, file.part]), 'attachment', { ...source, ...file });
      }
      if (!files.length) ledger.event('invoice_email_without_attachment', source.messageId, '', clock());
    });
  }

  async function capture() {
    const budgetEnds = clock() + 12_000;
    let completed = 0;
    let errors = 0;
    for (let i = 0; i < 10 && clock() < budgetEnds; i++) {
      const job = ledger.claimJob(clock());
      if (!job) break;
      try {
        if (await processJob(job)) completed++;
      } catch (error) {
        const known = error instanceof IntegrationError;
        ledger.failJob(job, known ? error.message : 'processing_failed', clock(), !known || error.retry);
        errors++;
      }
    }
    return { completed, errors };
  }

  async function deliver(kind, limit) {
    let sent = 0;
    let unknown = 0;
    const ends = clock() + 12_000;
    for (let i = 0; i < limit && clock() < ends; i++) {
      const notice = ledger.claimNotice(clock(), kind);
      if (!notice) break;
      let receipt = null;
      try {
        receipt = await gmail.send(notice);
      } catch {
        // The provider may have accepted the mail even if this process saw an error.
      }
      if (ledger.finishNotice(notice, receipt, clock()) === 'SENT') sent++;
      else unknown++;
    }
    return { sent, unknown };
  }

  return {
    discover, capture,
    approvals: async () => ({ expired: ledger.expire(clock()), ...await deliver('approval', 5) }),
    payments: () => ({ changed: ledger.reconcile(clock()) }),
    digest: async () => ({ queued: ledger.queueDigest(config, clock()), ...await deliver('digest', 1) }),
  };
}
