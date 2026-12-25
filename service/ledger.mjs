import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { approvalDecision } from './domain.mjs';

export function openLedger(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS scans (
      kind TEXT PRIMARY KEY, before_second INTEGER NOT NULL, page_token TEXT, last_error TEXT
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, source TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'QUEUED', attempts INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL DEFAULT 0, claim TEXT, detail TEXT
    );
    CREATE INDEX IF NOT EXISTS jobs_work ON jobs(status, due, kind);
    CREATE TABLE IF NOT EXISTS documents (
      digest TEXT PRIMARY KEY, identity TEXT, source TEXT NOT NULL, detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invoices (
      identity TEXT PRIMARY KEY, digest TEXT NOT NULL REFERENCES documents(digest),
      status TEXT NOT NULL, detail TEXT NOT NULL, approved_at INTEGER, matched_payment TEXT
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY, identity TEXT NOT NULL REFERENCES invoices(identity),
      digest TEXT NOT NULL, approver TEXT NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, identity TEXT NOT NULL, detail TEXT NOT NULL,
      result TEXT, conflicted INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS payments_identity ON payments(identity);
    CREATE TABLE IF NOT EXISTS payment_revisions (
      id TEXT NOT NULL, detail TEXT NOT NULL, PRIMARY KEY(id, detail)
    );
    CREATE TABLE IF NOT EXISTS payment_holds (
      identity TEXT NOT NULL, payment_id TEXT NOT NULL, PRIMARY KEY(identity, payment_id)
    );
    CREATE TABLE IF NOT EXISTS notices (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, recipient TEXT NOT NULL,
      subject TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'QUEUED',
      claimed_at INTEGER, claim TEXT, receipt TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, type TEXT NOT NULL, target TEXT NOT NULL,
      detail TEXT NOT NULL, at INTEGER NOT NULL, digested INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS browser_tokens (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, detail TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);

  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const event = (type, target, detail, now, digest = true) => run(
    'INSERT INTO events(type,target,detail,at,digested) VALUES(?,?,?,?,?)',
    type, target, detail, now, digest ? 0 : 1,
  );
  const queue = (id, kind, source) => run('INSERT OR IGNORE INTO jobs(id,kind,source) VALUES(?,?,?)',
    id, kind, JSON.stringify(source));

  function scan(kind, before) {
    run('INSERT OR IGNORE INTO scans(kind,before_second) VALUES(?,?)', kind, before);
    return get('SELECT * FROM scans WHERE kind=?', kind);
  }

  function savePage(scan, messages, next) {
    return transaction(() => {
      for (const { id } of messages) queue(JSON.stringify([scan.kind, id]), scan.kind, { messageId: id });
      if (next) run('UPDATE scans SET page_token=?,last_error=NULL WHERE kind=?', next, scan.kind);
      else run('DELETE FROM scans WHERE kind=?', scan.kind);
    });
  }

  function claimJob(now) {
    return transaction(() => {
      const expired = all("SELECT id, attempts FROM jobs WHERE status='PROCESSING' AND due<=?", now);
      for (const job of expired) failJob(job, 'worker_interrupted', now, true, false);
      const job = get("SELECT * FROM jobs WHERE status='QUEUED' AND due<=? ORDER BY due,rowid LIMIT 1", now);
      if (!job) return null;
      const claim = randomUUID();
      run("UPDATE jobs SET status='PROCESSING', attempts=attempts+1, claim=?, due=? WHERE id=?",
        claim, now + 120_000, job.id);
      return { ...job, claim, attempts: job.attempts + 1, source: JSON.parse(job.source) };
    });
  }

  function failJob(job, reason, now, retry, requireClaim = true) {
    if (requireClaim && !ownsJob(job, now)) return;
    const willRetry = retry && job.attempts < 5;
    run('UPDATE jobs SET status=?,due=?,claim=NULL,detail=? WHERE id=?',
      willRetry ? 'QUEUED' : 'ERROR', now + 60_000 * 2 ** (job.attempts - 1), reason, job.id);
    if (!willRetry) event('processing_error', job.id, reason, now);
  }

  function ownsJob(job, now) {
    return Boolean(get("SELECT 1 FROM jobs WHERE id=? AND status='PROCESSING' AND claim=? AND due>?",
      job.id, job.claim, now));
  }

  function finishJob(job, result, now, commit = () => {}) {
    return transaction(() => {
      if (!ownsJob(job, now)) return false;
      commit();
      run("UPDATE jobs SET status='DONE',claim=NULL,detail=? WHERE id=?", result, job.id);
      return true;
    });
  }

  function queueNotice(id, kind, recipient, subject, body) {
    run('INSERT OR IGNORE INTO notices(id,kind,recipient,subject,body) VALUES(?,?,?,?,?)',
      id, kind, recipient, subject, body);
  }

  // Called inside finishJob, so the invoice, its approval, and its outbox entry commit together.
  function capture(digest, source, invoice, config, now) {
    const details = JSON.stringify(invoice);
    const inserted = run('INSERT OR IGNORE INTO documents(digest,identity,source,detail) VALUES(?,?,?,?)',
      digest, invoice.identity, JSON.stringify(source), details);
    if (!inserted.changes) return 'DUPLICATE';
    if (!invoice.identity) {
      event('invoice_review', digest, invoice.issues.join(', '), now);
      return 'REVIEW';
    }
    const current = get('SELECT * FROM invoices WHERE identity=?', invoice.identity);
    if (current) {
      run("UPDATE invoices SET status='CONFLICT' WHERE identity=?", invoice.identity);
      run("UPDATE approvals SET status='STALE' WHERE identity=? AND status='PENDING'", invoice.identity);
      event('invoice_conflict', digest, invoice.identity, now);
      return 'CONFLICT';
    }
    const status = invoice.issues.length ? 'REVIEW' : 'PENDING';
    run('INSERT INTO invoices(identity,digest,status,detail) VALUES(?,?,?,?)',
      invoice.identity, digest, status, details);
    if (status === 'REVIEW') {
      event('invoice_review', digest, invoice.issues.join(', '), now);
      return status;
    }
    const id = randomUUID();
    run("INSERT INTO approvals VALUES(?,?,?,?,?,'PENDING')",
      id, invoice.identity, digest, invoice.approver, now + config.approvalHours * 3_600_000);
    queueNotice(id, 'approval', invoice.approver, 'Vendor invoice approval requested',
      `Review invoice ${invoice.invoiceId} for vendor ${invoice.vendorId}:\n${config.baseUrl}/approval/${id}\n`);
    event('approval_requested', id, invoice.identity, now, false);
    return status;
  }

  function expire(now) {
    return transaction(() => {
      const expired = all("SELECT * FROM approvals WHERE status='PENDING' AND expires<=?", now);
      for (const row of expired) expireApproval(row, now);
      return expired.length;
    });
  }

  function expireApproval(row, now) {
    run("UPDATE approvals SET status='EXPIRED' WHERE id=? AND status='PENDING'", row.id);
    run("UPDATE invoices SET status='EXPIRED' WHERE identity=? AND digest=? AND status='PENDING'",
      row.identity, row.digest);
    event('approval_expired', row.id, row.identity, now);
  }

  function decide(id, decision, actor, now) {
    return transaction(() => {
      const row = get('SELECT * FROM approvals WHERE id=?', id);
      if (!row) return 'NOT_FOUND';
      const invoice = get('SELECT * FROM invoices WHERE identity=?', row.identity);
      const outcome = approvalDecision({
        decision, actor, authorized: row.approver, expires: row.expires, now,
        status: row.status, versionMatches: invoice.digest === row.digest && invoice.status !== 'CONFLICT',
      });
      if (row.status !== 'PENDING') return outcome;
      if (outcome === 'EXPIRED') expireApproval(row, now);
      if (outcome === 'UNKNOWN') event('approval_unknown', row.id, row.identity, now);
      if (outcome === 'UNAUTHORIZED') event('approval_unauthorized', row.id, '', now, false);
      if (outcome === 'APPROVED' || outcome === 'REJECTED') {
        run('UPDATE approvals SET status=? WHERE id=?', outcome, id);
        run('UPDATE invoices SET status=?,approved_at=? WHERE identity=?',
          outcome, outcome === 'APPROVED' ? now : null, row.identity);
        event(`approval_${outcome.toLowerCase()}`, row.id, actor, now, false);
      }
      return outcome;
    });
  }

  function recordPayments(records, now) {
    return transaction(() => {
      let created = 0;
      let conflicts = 0;
      for (const record of records) {
        const json = JSON.stringify(record);
        const stored = get('SELECT * FROM payments WHERE id=?', record.paymentId);
        if (!stored) {
          run('INSERT INTO payments(id,identity,detail) VALUES(?,?,?)', record.paymentId, record.identity, json);
          created++;
        } else if (stored.detail !== json) {
          run('INSERT OR IGNORE INTO payment_revisions VALUES(?,?)', record.paymentId, json);
          run('UPDATE payments SET conflicted=1 WHERE id=?', record.paymentId);
          for (const identity of new Set([stored.identity, record.identity])) {
            const result = run('INSERT OR IGNORE INTO payment_holds VALUES(?,?)', identity, record.paymentId);
            if (result.changes) event('payment_evidence_conflict', record.paymentId, identity, now);
          }
          conflicts++;
        }
      }
      return { created, conflicts };
    });
  }

  function reconcile(now) {
    return transaction(() => {
      const rows = all('SELECT * FROM payments ORDER BY identity,id');
      const byInvoice = new Map();
      const evidenceClaims = new Map();
      const indexEvidence = (record) => {
        if (!evidenceClaims.has(record.evidenceRef)) evidenceClaims.set(record.evidenceRef, new Set());
        evidenceClaims.get(record.evidenceRef).add(record.paymentId);
      };
      for (const row of rows) {
        const record = { ...row, ...JSON.parse(row.detail) };
        if (!byInvoice.has(row.identity)) byInvoice.set(row.identity, []);
        byInvoice.get(row.identity).push(record);
        indexEvidence(record);
      }
      for (const row of all('SELECT detail FROM payment_revisions')) indexEvidence(JSON.parse(row.detail));
      const holds = new Set(all('SELECT DISTINCT identity FROM payment_holds').map((row) => row.identity));
      let changed = 0;
      for (const [identity, candidates] of byInvoice) {
        const invoice = get('SELECT * FROM invoices WHERE identity=?', identity);
        const detail = invoice && JSON.parse(invoice.detail);
        const sameCurrency = candidates.filter((row) => row.currency === detail?.currency);
        // Reuse of the underlying source record under multiple IDs is also ambiguous.
        for (const row of candidates) {
          let result = 'MATCHED';
          if (row.conflicted || holds.has(identity)) result = 'EVIDENCE_CONFLICT';
          else if (!invoice) result = 'UNMATCHED';
          else if (invoice.status === 'CONFLICT') result = 'INVOICE_CONFLICT';
          else if (row.currency !== detail.currency) result = 'CURRENCY_MISMATCH';
          else if (sameCurrency.length > 1 || evidenceClaims.get(row.evidenceRef).size > 1) result = 'AMBIGUOUS';
          else if (row.amountMinor < detail.totalMinor) result = 'PARTIAL';
          else if (row.amountMinor !== detail.totalMinor) result = 'AMOUNT_MISMATCH';
          else if (invoice.approved_at === null || invoice.approved_at >= row.settledAt) result = 'NO_PRIOR_APPROVAL';

          if (result === 'MATCHED' && invoice.matched_payment !== row.id) {
            run("UPDATE invoices SET status='PAID',matched_payment=? WHERE identity=?", row.id, identity);
          }
          if (invoice?.matched_payment === row.id && result !== 'MATCHED' && invoice.status !== 'CONFLICT') {
            run("UPDATE invoices SET status='PAYMENT_REVIEW' WHERE identity=?", identity);
          }
          if (row.result !== result) {
            run('UPDATE payments SET result=? WHERE id=?', result, row.id);
            event(`payment_${result.toLowerCase()}`, row.id, identity, now, result !== 'MATCHED');
            changed++;
          }
        }
      }
      // An ID rewritten to a different invoice creates a hold on that invoice too.
      for (const identity of holds) run(
        "UPDATE invoices SET status='PAYMENT_REVIEW' WHERE identity=? AND status='PAID'", identity);
      return changed;
    });
  }

  function queueDigest(config, now) {
    if (!config.digestEmail) return false;
    const id = `digest-${new Date(now).toISOString().slice(0, 10)}`;
    return transaction(() => {
      if (get('SELECT 1 FROM notices WHERE id=?', id)) return false;
      const events = all('SELECT type, COUNT(*) AS n FROM events WHERE digested=0 GROUP BY type ORDER BY type');
      if (!events.length) return false;
      const body = events.map(({ type, n }) => `${type.replaceAll('_', ' ')}: ${n}`).join('\n');
      queueNotice(id, 'digest', config.digestEmail, 'Vendor invoice review summary', `${body}\n\n${config.baseUrl}/\n`);
      run('UPDATE events SET digested=1 WHERE digested=0');
      return true;
    });
  }

  function claimNotice(now, kind) {
    return transaction(() => {
      const stale = all("SELECT id,kind FROM notices WHERE status='SENDING' AND claimed_at<=?", now - 120_000);
      for (const row of stale) {
        run("UPDATE notices SET status='UNKNOWN',claim=NULL WHERE id=?", row.id);
        event('notification_unknown', row.id, row.kind, now, row.kind === 'approval');
      }
      if (kind === 'approval') run(`
        UPDATE notices SET status='CANCELLED' WHERE kind='approval' AND status='QUEUED'
          AND id NOT IN (SELECT id FROM approvals WHERE status='PENDING' AND expires>?)`, now);
      const row = get("SELECT * FROM notices WHERE status='QUEUED' AND kind=? ORDER BY rowid LIMIT 1", kind);
      if (!row) return null;
      const claim = randomUUID();
      run("UPDATE notices SET status='SENDING',claim=?,claimed_at=? WHERE id=?", claim, now, row.id);
      return { ...row, claim };
    });
  }

  function finishNotice(row, receipt, now) {
    return transaction(() => {
      const status = receipt ? 'SENT' : 'UNKNOWN';
      const update = run("UPDATE notices SET status=?,receipt=?,claim=NULL WHERE id=? AND status='SENDING' AND claim=?",
        status, receipt, row.id, row.claim);
      if (update.changes && !receipt) event('notification_unknown', row.id, row.kind, now, row.kind === 'approval');
      return status;
    });
  }

  return {
    db, get, all, run, transaction, event, queue, scan, savePage, claimJob, failJob, finishJob, capture,
    expire, decide, recordPayments, reconcile, queueDigest, claimNotice, finishNotice,
  };
}
