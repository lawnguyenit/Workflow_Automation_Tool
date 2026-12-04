# Architecture: invoice intake on n8n

The product is a set of n8n workflows. An orchestrator reads Gmail and calls one
sub-workflow per step; each sub-workflow does one thing and has a fixed input and output.
The rules (validation, normalization, duplicate key, AI-call cap) are plain JavaScript in
`code/src/`, unit-tested with `node:test`, and embedded into the n8n Code nodes by
`code/tools/build-workflows.js`. Python is no longer in the runtime flow
(`legacy/python-modules/`).

Status: built and smoke-tested on a local throwaway n8n 2.49.8 and Postgres 16 with
synthetic fixtures (2026-11-27), then run once end to end against live Gmail and Gemini
on the owner's local n8n with synthetic invoice emails (2026-12-04, see "How this was
verified"). Not a client deployment.

## Flow

```mermaid
flowchart LR
  G([Gmail Trigger<br/>new mail with PDF]) --> S[Split one item per PDF<br/>+ SHA-256 of bytes]
  S --> D[[sub: check duplicate]]
  D -->|already stored| X[Final status:<br/>DUPLICATE_SKIPPED]
  D -->|new| E[[sub: extract invoice]]
  E --> V[[sub: validate invoice]]
  V -->|not valid| R[Prepare: REVIEW_REQUIRED]
  V -->|valid| ST[[sub: store invoice]]
  ST -->|STORED| SH[[sub: export to sheet]]
  SH --> P[Prepare: stored or conflict]
  ST -->|CONFLICT| P
  ST -->|DUPLICATE race| X
  R --> N[[sub: notify]]
  P --> N
  N --> F[Final status: NOTIFIED]
  subgraph any workflow fails
    ET([Error Trigger]) --> I[(incident_log)] --> A[alert email]
  end
```

| Workflow | File | Calls |
| --- | --- | --- |
| `invoice intake` (orchestrator) | `workflows/invoice-intake/workflow.json` | all six sub-workflows |
| `sub: check duplicate` | `workflows/sub/check-duplicate/workflow.json` | Postgres (read) |
| `sub: extract invoice` | `workflows/sub/extract-invoice/workflow.json` | Postgres (`ai_call_ledger`), Gemini REST |
| `sub: validate invoice` | `workflows/sub/validate-invoice/workflow.json` | nothing |
| `sub: store invoice` | `workflows/sub/store-invoice/workflow.json` | Postgres (`invoices`) |
| `sub: export to sheet` | `workflows/sub/export-to-sheet/workflow.json` | Google Sheets (append) |
| `sub: notify` | `workflows/sub/notify/workflow.json` | Gmail send |
| `error handler` | `workflows/error-handler/workflow.json` | Postgres (`incident_log`), Gmail send |

Every workflow except `error handler` sets `settings.errorWorkflow` to `@workflow:error handler`.
Sub-workflow references are by name (`@workflow:<name>`); `scripts/n8n-import.js` maps names
to ids. `callerPolicy` is `workflowsFromSameOwner`: a list of caller ids would hold
instance-specific ids that do not survive normalization.

The orchestrator holds no rules. Its two Code nodes are plumbing: split binaries into one
item per PDF, and put the PDF binary back after a sub-workflow call (sub-workflow outputs
replace the item; the Crypto node also drops the binary).

## Sub-workflow contracts

All sub-workflows use an Execute Sub-workflow Trigger with declared inputs ("Define using
fields below") and are called once per item (`mode: each`).

| Sub-workflow | Inputs (type) | Output (always this shape) |
| --- | --- | --- |
| check duplicate | `message_id` (string), `attachment_sha256` (string, 64 hex) | `{ idempotency_key, is_duplicate, existing_invoice_id, duplicate_reason: SAME_EMAIL_AND_PDF\|SAME_PDF_OTHER_EMAIL\|null }` |
| extract invoice | `idempotency_key`, `message_id`, `attachment_id`, `filename` (string) + binary `invoice_pdf` | `{ record, extraction_status: EXTRACTED\|REVIEW_REQUIRED, error_code }` |
| validate invoice | `invoice` (object = `record` above) | `{ valid, status: VALID\|REVIEW_REQUIRED, invoice, issues: [{code, field}] }` |
| store invoice | `idempotency_key`, `message_id`, `attachment_id`, `attachment_sha256`, `filename` (string), `invoice` (object) | `{ outcome: STORED\|DUPLICATE\|CONFLICT, invoice_id, reason }` |
| export to sheet | `invoice_id`, `invoice_number`, `sender`, `amount`, `currency`, `filename` (string) | `{ exported, reason: null\|SHEET_NOT_CONFIGURED\|SHEET_ID_INVALID\|SHEET_NAME_INVALID }`; a Sheets error fails the workflow |
| notify | `status`, `invoice_number`, `sender`, `amount`, `currency`, `invoice_id`, `filename` (string), `issues` (array of codes) | `{ notified, channel: "gmail", provider_message_id }` |

`error_code` values from extract invoice: `OCR_REQUIRED` (no selectable text),
`TEXT_LIMIT_EXCEEDED` (> 500 000 chars), `UNREADABLE_PDF` (encrypted or malformed),
`DAILY_AI_CAP_REACHED`, `AI_LEDGER_UNREADABLE`, `PROVIDER_REQUEST_FAILED` (HTTP error),
`INVALID_STRUCTURED_OUTPUT`, `PROVIDER_UNAVAILABLE`, `PROVIDER_REJECTED_REQUEST`.
Any of these gives a record with `status: REVIEW_REQUIRED`, all invoice fields null, which
validation always rejects, so nothing uncertain is stored.

Duplicate key (`code/src/duplicate-key.js`): `sha256(message_id + "\n" + sha256(PDF bytes))`.
Check duplicate also looks up `invoices.attachment_sha256` (schema v2,
`infra/postgres/20-invoice-pdf-hash.sql`): the same PDF bytes already stored from another
email give `is_duplicate: true`, `duplicate_reason: SAME_PDF_OTHER_EMAIL`, so the item is
skipped before any AI call. A key match wins over a PDF-hash match.

Sheet export (`code/src/sheet-row.js`): only `STORED` outcomes are exported, after the insert
and before the notification. Columns: `exported_at, invoice_id, invoice_number, sender, amount,
currency, filename, n8n_execution_id`. While **Sheet settings** holds the placeholder id the
workflow returns `SHEET_NOT_CONFIGURED` and calls nothing. A Sheets error fails the
sub-workflow, so its error workflow logs and alerts it; the orchestrator calls it with
`onError: continueRegularOutput` and goes on to notify.
The same email polled twice gives the same key; the same PDF in a new email is a new invoice.

Store (`code/src/store-outcome.js` + one SQL statement): `INSERT ... ON CONFLICT
(idempotency_key) DO NOTHING`, then the existing row's `payload_fingerprint` is compared.
Same fingerprint = `DUPLICATE`, different = `CONFLICT` (first row kept, never overwritten).
If the row cannot be read in the same statement (a concurrent insert committed after the
statement snapshot), the node throws; the error handler records it and a re-run is safe.

AI-call cap: before every Gemini call, `INSERT INTO ai_call_ledger ... ON CONFLICT DO UPDATE
SET calls = calls + 1 WHERE calls < limit RETURNING calls` reserves one call atomically. No
row back = cap reached, no call. The limit (default 50) and the model id
(default `gemini-3.5-flash`; on 2026-12-04 Google returned 404 "no longer available to new
users" for `gemini-2.5-flash` and `gemini-2.5-flash-lite`, so check the id against your key) are in the
**Extraction settings** node. It counts attempts per database day, not tokens or money.

## Error path

`error handler`: Error Trigger -> `code/src/incident.js` builds a row with workflow id/name,
execution id, failed node, error class and the error message masked (e-mail addresses and
digit runs of 6+ replaced) and cut to 300 chars. No email body, subject, sender, attachment
or item data. -> insert into `incident_log` (failure here does not stop the alert) -> one
plain-text alert email. If the error handler itself fails, n8n only keeps that execution.

Execution data: `saveDataSuccessExecution: none`, `saveDataErrorExecution: all`. Failed
executions therefore keep item data (which can include extracted invoice fields) in the n8n
database until n8n's pruning removes them. Set n8n pruning to match your retention policy.

## Data stored

Schema: `infra/postgres/10-invoice-intake.sql` (application database; n8n's own database is
created by `00-create-n8n-db.sql`).

| Table | Content | Not stored |
| --- | --- | --- |
| `invoices` | idempotency key (unique), PDF sha256 (indexed, not unique; NULL for rows stored before schema v2), Gmail message id, attachment key, filename, invoice number, sender, amount, currency, normalized JSON, fingerprint, n8n execution id | email body, subject, sender address, PDF bytes, PDF text |
| `ai_call_ledger` | (day, provider) -> number of reserved calls | prompts, responses |
| `incident_log` | ids, node name, error class, masked message, `acknowledged_at` | item data |

The PDF text is sent to Gemini (Google). Check the Gemini API terms and data region before
using real invoices. The Sheet export copies invoice number, sender (the issuer name from the
invoice), amount, currency and filename into a Google Sheet; whoever the Sheet is shared with
can read them.

## Mocked vs real

| Part | State |
| --- | --- |
| Gmail Trigger, Gmail send | Real n8n nodes, credential "Gmail (secondary account)". Run against the owner's secondary Gmail account on 2026-12-04 (trigger read the test emails, notifications arrived). In the 2026-11-27 smoke test they were replaced by a Code node and a No-Op node. |
| Gemini call | Real HTTP Request node to `generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, credential "Gemini API" (type `googlePalmApi`). Called live on 2026-12-04 with `gemini-3.5-flash`: the strict response schema was accepted and the answer parsed into a stored record. Request schema and parsing are also unit-tested. |
| Google Sheets append | Real Google Sheets node (v4.7), credential "Google Sheets (secondary account)". Run live on 2026-12-04: one row appended; with a missing tab it failed, was logged and alerted, and the notification still went out. |
| PDF text, hashing, routing, Postgres writes, cap, incident row | Run for real in the smoke test (local n8n + local Postgres). |
| Credentials | Name placeholders only; on import n8n attaches credentials by name and type. |

## Ported rules (from the Python modules)

Kept as they were: every rule and code of `data.validate` (required fields, `UNSUPPORTED_FIELD`,
`EXTRACTION_REQUIRES_REVIEW`, amount/currency/confidence/source_ids checks, thresholds,
duplicate record keys, issue de-duplication); store normalization (stored field list,
`document_type` default `invoice`, `status` default `EXTRACTED`, amount as decimal text,
confidence 0..1); first-write-wins with fingerprint comparison; the extraction prompt, the
strict output schema and `_validate_output` (null fields always listed as missing, conflicting
fields nulled and sent to review); `OCR_REQUIRED` and the 500 000-char text limit.

Changed:

1. Duplicate key: was the tuple (source system, account, message id, attachment id); now
   `sha256(message id, PDF sha256)`. Two byte-identical PDFs in one email are now one invoice.
2. `record_key`: now `invoice:` + first 24 hex chars of the idempotency key.
3. Normalization: numeric strings like `"10.50"` are accepted (exponent forms like `"1e3"`
   are not); currency is trimmed and upper-cased instead of rejected when lowercase;
   `invoice_number` and `sender` are trimmed. Fingerprints are computed in JavaScript and are
   not byte-compatible with rows written by the Python store.
4. Amount and confidence must be JSON numbers (Python also took `Decimal`).
5. PDF handling is n8n's Extract From File: no 10 MB size check; pages beyond 100 are
   ignored instead of `PAGE_LIMIT_EXCEEDED`; encrypted and malformed PDFs share
   `UNREADABLE_PDF`; non-PDF attachments are skipped silently instead of
   `UNSUPPORTED_DOCUMENT_TYPE` / `MIME_TYPE_MISMATCH` review.
6. Provider: OpenAI Responses API -> Gemini `generateContent` with `responseSchema`. HTTP
   errors give `PROVIDER_REQUEST_FAILED` without the old timeout/429/5xx split, and there is
   no automatic retry. The deterministic local parser used in Python `DRY_RUN` is not ported.
7. Notification: the Python durable outbox (claim, states, redaction) is replaced by a
   direct Gmail send. See limit L1.

## Known limits

- L1: if Gmail send fails after a successful store, the error handler alerts, but re-running
  the execution finds the invoice as a duplicate and skips the notification.
- L2: the cap counts reserved attempts; a failed Gemini call still uses one.
- L3: `current_date` of the database decides the day; set the server TimeZone deliberately.
- L4: the Gmail Trigger polls every minute and only sees mail after the workflow is
  published; mail that arrived while it was unpublished is not backfilled.
- L6: byte-identical PDFs in different emails are now skipped (schema v2). Still stored twice:
  the same invoice re-rendered as a different PDF (same invoice number, other bytes); two
  emails with the same PDF processed at the same moment (no unique index on the hash); and a
  resend of a PDF stored before schema v2 (hash NULL). Seen live on 2026-12-04 before the fix.
- L7: after re-importing and re-publishing `invoice intake` on 2026-12-04 the Gmail Trigger
  read again two emails it had processed six minutes earlier; a later re-import did not. The
  cause is not established. Stored items are skipped as duplicates (no AI call); items that
  ended in review are processed and notified again.
- L8: a failed Sheet export is alerted but not retried; a re-run finds the invoice as a
  duplicate and skips it. Add the missing row by hand (the data is in `invoices`).
- L5: sub-workflows must be **published** before the orchestrator can call them
  (n8n 2.x: "Workflow is not active and cannot be executed"); publishing needs the
  referenced credentials to exist.

## Changing a workflow

Edit `code/tools/build-workflows.js` (structure) or `code/src/*.js` (rules), then:

```bash
node code/tools/build-workflows.js        # writes normalized workflows/**/workflow.json
node scripts/n8n-docs.js                  # refresh per-workflow README.md
cd code && node --test                    # unit tests + drift check against the generator
```

Editing in the n8n UI and exporting with `scripts/n8n-export.js` also works, but the next
generator run overwrites those edits; port them into the generator.

## Live run 2: Sheet export, same-PDF dedupe, error path (2026-12-04)

Same instance, eight workflows imported and published, schema v2 applied by hand to the
existing volume (and checked on a fresh throwaway Postgres: initdb ran 00, 10, 20 in order,
`schema_version` 2). A spreadsheet with an `Invoices` tab and the header row was created in
the secondary account and its id set in **Sheet settings** in the local copy only.

- `synthetic_invoice.pdf` in a new email -> `STORED` (row 3, PDF hash saved) -> one row in the
  Sheet (`INV-1001`, `1200`, `USD`, execution id) -> "Invoice stored" email.
- The same PDF in another new email -> only check duplicate ran (no extract, ledger unchanged,
  no new row): skipped as `SAME_PDF_OTHER_EMAIL`.
- **Sheet settings** pointed at a missing tab, a second synthetic invoice (`INV-2002`, 450 EUR)
  sent -> `STORED` (row 4) -> export failed ("Sheet with name NoSuchTab not found") -> one
  `incident_log` row (workflow, node, error class, message only) and one alert email -> the
  "Invoice stored" email still went out. Tab restored afterwards.
- Not run live: `CONFLICT`, `OCR_REQUIRED`, the daily cap, n8n UI editing.

## Live run (2026-12-04)

Owner's local n8n 2.49.8 + Postgres 18 (`infra/docker-compose.yml`), all seven workflows
imported with `scripts/n8n-import.js` and published, recipients set to the owner's own
secondary mailbox in the local copy only. Synthetic emails were sent from that mailbox to
itself with the fixture PDFs attached:

- `synthetic_corrupt.pdf` -> `UNREADABLE_PDF`, review notification, no Gemini call.
- `synthetic_invoice.pdf` with `gemini-2.5-flash` -> Gemini 404 (model retired for new users)
  -> `PROVIDER_REQUEST_FAILED` -> review notification, nothing stored. The model default was
  changed to `gemini-3.5-flash`.
- `synthetic_invoice.pdf` with `gemini-3.5-flash` (two emails) -> `STORED` twice (INV-1001,
  1200 USD, one row per email, see L6), "Invoice stored" notification for each.
- Trigger poll state moved back 20 minutes and n8n restarted: three emails re-read, both
  stored invoices -> `DUPLICATE_SKIPPED` (ledger stayed at 3 calls, no new row), corrupt PDF
  -> review again (see L7).
- Inbox afterwards: 2 "Invoice stored" and 4 "Invoice needs manual review" messages, matching
  the runs above. `incident_log` stayed empty.
- Not run live: the error handler (no workflow failed), `CONFLICT`, `OCR_REQUIRED`, the daily
  cap, n8n UI editing.

## How this was verified (2026-11-27)

- `cd code && node --test`: unit tests for every module plus structural checks of the
  workflow files (node types/versions present in n8n 2.49.8, no default names, inputs of
  every call match the sub-workflow's declared inputs, credentials name-only).
- `scripts/n8n-lint.js`, `scripts/n8n-normalize.js --check`, `scripts/n8n-docs.js --check`
  from the tooling branch: no problems.
- Throwaway n8n 2.49.8 (Node 24, SQLite) + throwaway Postgres 16 with the schema:
  `scripts/n8n-import.js` imported 7/7 workflows, credentials attached by name; the sub-
  workflows were published; `code/tools/smoke-harness.js` workflows were run with
  `n8n execute`: validate (valid / below minimum / review), store (STORED, DUPLICATE,
  CONFLICT on one key), check duplicate (stored key true, unknown key false), extract
  (text PDF -> cap reached with the ledger seeded at 50, image-only PDF -> `OCR_REQUIRED`,
  corrupt PDF -> `UNREADABLE_PDF`; ledger stayed at 50), orchestrator copy with Gmail
  replaced (duplicate email skipped, new email -> review notification prepared), error
  handler copy (incident row written, e-mail and number masked).
- Not run: Gmail read/send, Gemini, the `STORED` path through the full orchestrator (needs a
  Gemini answer), n8n UI editing.
