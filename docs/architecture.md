# Architecture and recovery

## Flow lineage

The public JSON was edited from the original single-flow export. It retains the shared-template envelope, schema version, Schedule trigger, interval, and IDs for the corresponding workflow stages. Connections, sample data links, the original author and template identifier, mailbox settings, spreadsheet setup, Slack messages, and prompts were removed from the public copy. SQLite replaces the spreadsheet and the project Store state. Gmail still supplies mail and delivers notifications. Reviewers and approvers use the service's authenticated page.

| Retained step ID | Durable operation |
| --- | --- |
| `trigger` | Run every 10 minutes |
| `step_2` | Check the configured service origin |
| `step_19` | Discover one Gmail page per configured label and persist the page cursor |
| `step_63` | Process independent source-message and attachment jobs |
| `step_13` | Expire approval requests and dispatch queued approval mail |
| `step_72` | Reconcile imported settlements against current invoice state |
| `step_94` | Queue and deliver an actionable review digest when enabled |

## Source and identity

Discovery freezes a Gmail query's upper bound for each scan and follows its `nextPageToken` across runs. The service enqueues a page and advances its cursor in one transaction. On an expired cursor, the next run starts the same window at its first page. Each completed scan starts again at the configured cutover, so late labeling comes back into scope. The search cost grows with retained mailbox history. This design is for a dedicated AP mailbox with moderate volume. [Gmail message listing](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)

Message IDs are namespaced by source kind. Each named non-inline MIME attachment has its own job keyed by Gmail message ID and MIME part ID. The attachment bytes are hashed to deduplicate copies forwarded in another message. Business identity is the registered vendor ID and case-sensitive invoice ID. Different bytes for the same business identity put the invoice on conflict hold, including when the new version has unresolved fields but a clear vendor and invoice ID. Previous decisions and payment references remain in the ledger for review.

The parser reads labeled source lines from Poppler's layout text or a UTF-8 text attachment. The service stores the line number and original text for each recognized field. It accepts explicit supported ISO currency codes, ISO dates, and decimal amounts with a dot decimal separator. Amounts use integer minor units and require exact `subtotal + tax - discount = total` arithmetic. Unsupported layouts, duplicate conflicting fields, unreadable documents, and missing required fields create review items. Reviewers can inspect the extracted lines and download the Gmail attachment while the source remains available. The 10 MiB attachment limit and Poppler time and output limits keep a single item from overrunning the worker. Run the service as an unprivileged user with current Poppler packages.

## Decisions and settlements

Google sign-in exchanges a one-time authorization code server-side. Access is bound to the configured Google subject and verified email. The decision form posts a structured value with session and origin checks. Only the assigned approver can change a pending invoice, and the request is tied to the captured document version. The two terminal user decisions are approve and reject. Pending, expired, stale, unknown, and unauthorized outcomes are distinct. Reviewers can see workflow exceptions and retry source processing after fixing a problem. Invoice and payment exceptions are reviewed against the original documents or accounting records.

The Gmail payment-advice label creates advisory review items. The separate settlement endpoint accepts a batch only if each row has a registered vendor ID, invoice ID, supported currency, positive exact amount, settled status, UTC settlement time, payment ID, and traceable evidence reference. The trusted source adapter establishes the authenticity of those fields. The service stores changed payloads under the same payment ID as evidence conflicts and holds both affected invoice identities.

Reconciliation requires one unambiguous settlement candidate for the vendor, invoice ID, currency, and exact invoice balance. Its settlement time must be strictly after the approval of the captured version. Partial and excess amounts, wrong currencies, unmatched identities, multiple same-currency candidates, reused evidence references, and approval failures create review outcomes. A later contradictory record puts a previously matched invoice under review and retains the historical match. No combination of partial payments is matched automatically.

## Recovery

- **Queued or interrupted source job.** The next run claims ready work with a lease. Transient reads use exponential backoff for up to five attempts. Terminal errors appear in the reviewer queue. The reviewer can use **Retry source processing** after correcting the cause. The retry reuses the same source identity and skips completed documents.
- **Unknown email delivery.** Gmail may accept a request before the caller receives a response. The ledger reserves the outbox entry before calling Gmail. A send failure or an expired in-flight lease becomes `UNKNOWN`. The workflow never automatically resends that entry. Check Gmail Sent and the review queue. The assigned approver can open the pending request by signing in directly, even if their email never arrived. Reviewers can read the activity represented by a missing digest in the dashboard.
- **Digest backlog.** Only new actionable events generate a digest, at most once per UTC day. Additional events stay queued for the next day. Empty runs and successful duplicate processing produce no email.
- **Restart or backup.** Keep one service process and a persistent local SQLite database. Back up via SQLite's backup mechanism, or stop the service before taking a consistent volume snapshot. Keep the database, OAuth credentials, and private configured workflow export out of the public repository. Restoring an older snapshot can roll back recorded notifications and decisions. Reconcile Sent mail and the settlement register before running a restored instance.
- **Cutover.** Disable the legacy schedule once testing is complete. The public template starts with an empty ledger. Keep previously handled mail and forwarded copies of legacy invoices outside the intake label, and resolve legacy approvals and settlements in the legacy records.
