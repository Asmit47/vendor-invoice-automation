# Vendor Invoice Automation

An Activepieces template derived from the Vendor Bill Capture and Approval Router. It checks Gmail attachments against the invoice itself, routes exceptions to a review queue, and records a payment only when trusted settlement evidence matches a previously approved invoice.

The [workflow export](workflows/vendor-bill-capture.json) retains the original 10-minute schedule and its intake, approval, payment, and digest stages. The bundled ledger service holds the processing state, source evidence, approval history, and notification queue in SQLite. It also provides the Google sign-in review page. Payment emails can be queued for review. The workflow records settlements and never initiates transfers.

## Setup

1. **Prepare the service.** Install Node.js 24 or later and Poppler's `pdftotext`. Run one instance with a persistent local volume. Put `service/server.mjs` behind an HTTPS reverse proxy, such as Caddy with `reverse_proxy 127.0.0.1:8787`. Set `PUBLIC_ORIGIN` to that HTTPS origin.
2. **Configure Google.** Enable the Gmail API. Authorize a dedicated AP mailbox for `gmail.readonly` and `gmail.send`, and obtain an offline refresh token for the Gmail OAuth client. Use a separate Google Web OAuth client for operator login and register `<PUBLIC_ORIGIN>/oauth/callback` as its redirect URI. Set up the users with their verified Google email addresses and stable OpenID Connect `sub` values. An admin can obtain the `sub` from the Google UserInfo endpoint during an authorized onboarding sign-in. [Gmail API](https://developers.google.com/workspace/gmail/api/guides) · [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
3. **Set environment values.** Copy [the example environment file](.env.example) to `.env`, fill in credentials, set a vendor-to-approver mapping, and set `GMAIL_START_AT` to the intended UTC cutover. Snapshot the old workflow's open and paid items and exclude them from the new intake label before starting the replacement. Use unique random values for `FLOW_TOKEN` and `SETTLEMENT_TOKEN`, for example two separate runs of `openssl rand -hex 32`. Create a custom Gmail invoice label and optionally a separate payment-advice label. Use the `Label_…` IDs returned by Gmail's labels API. Set `DIGEST_EMAIL` to enable a daily review digest. [Gmail labels API](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.labels/list)

   ```sh
   cp .env.example .env
   mkdir -p data
   chmod 700 data
   chmod 600 .env
   # Fill in .env before starting the service.
   node --env-file=.env service/server.mjs
   ```

4. **Import the template.** Import [vendor-bill-capture.json](workflows/vendor-bill-capture.json) into a draft flow. Set the origin in **Configure Ledger Origin**. Replace `REPLACE_WITH_FLOW_TOKEN` in the Authorization headers of all five HTTP actions. Keep the configured flow private. An Activepieces export can include literal header values, so share the repository's sanitized template. Test with a dedicated mailbox and the supplied fixtures before enabling the schedule. [Activepieces template library](https://www.activepieces.com/docs/flows/template-library)
5. **Connect a trusted settlement source.** Submit settled rows from an accounting system or bank register to `POST /api/settlements` using the separate settlement credential. See the contract and example below. The payment stage evaluates those rows against the ledger.

### Invoice evidence

The supported attachment types are text-based PDFs and UTF-8 `.txt` files. Include a registered vendor name, invoice ID, explicit currency code, ISO invoice date, subtotal, tax, discount, and total. Tax and discount must be explicit, including zero values. A due date is optional and stays empty when absent. Scan-only PDFs, unsupported files, conflicting values, and arithmetic discrepancies enter the reviewer queue.

| Fixture | Result |
| --- | --- |
| [Valid invoice](examples/sample-invoices/valid.txt) | Approval requested for USD 119.60 |
| [Unclear invoice](examples/sample-invoices/unclear.txt) | Review for missing currency and an ambiguous date |
| [Bad total](examples/sample-invoices/bad-total.txt) | Review for a total mismatch |
| [Conflicting version](examples/sample-invoices/conflicting-version.txt) | Existing approval invalidated when this different attachment arrives for the same vendor and invoice ID |

### Settlement input

Send a JSON array of up to 100 records in one request. Map each row to the same internal vendor ID and exact invoice ID used by the invoice ledger. Preserve the provider's immutable payment ID and use an evidence reference that identifies one independently verifiable settlement record. Send all known candidates together. The adapter that owns the settlement credential is responsible for verifying that each transfer settled in the source register before submitting it. Re-sending an unchanged batch is safe.

```sh
curl --fail-with-body "${PUBLIC_ORIGIN}/api/settlements" \
  -H "Authorization: Bearer ${SETTLEMENT_TOKEN}" \
  -H 'Content-Type: application/json' \
  --data-binary @examples/sample-settlement.json
```

The example is synthetic. Its fixture approval must precede the settlement time to produce a match. Adjust the timestamps for a live sandbox test, using an actual approval followed by a test settlement. [Sample settlement](examples/sample-settlement.json)

## Tests

Run `node --test` from the repository root. The suite uses synthetic attachments, an in-process request harness, and mocked Gmail and Google identity responses. [Expected results](examples/expected-results.json) · [Architecture and recovery](docs/architecture.md)

[MIT license](LICENSE)
