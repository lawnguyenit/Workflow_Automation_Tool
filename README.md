# Invoice intake automation on n8n

An n8n automation that reads invoice PDFs from Gmail, extracts the fields with Gemini, validates them, stores them in PostgreSQL without duplicates, and sends a notification email.

**Status:** built and tested locally with synthetic fixtures, then run end to end against live Gmail and Gemini on the author's local n8n with synthetic invoice emails (2026-12-04). Not a client deployment. Details in [Status](#status).

Author: Lam-Nguyen Nguyen. CV: https://cv.lnit.id.vn

![Canvas of the invoice intake workflow in the n8n editor](docs/images/canvas-invoice-intake.png)

## Tóm tắt (Tiếng Việt)

- Đây là một automation trên n8n: nhận email có hóa đơn PDF qua Gmail, trích xuất thông tin bằng Gemini, kiểm tra, lưu vào PostgreSQL (không lưu trùng), ghi thêm một dòng vào Google Sheets, rồi gửi email thông báo. Email trùng và cùng một file PDF gửi lại trong email khác được bỏ qua trước khi gọi AI; mọi lỗi được ghi vào bảng sự cố và gửi cảnh báo.
- Cấu trúc: một workflow điều phối (`invoice intake`), 6 sub-workflow (kiểm tra trùng, trích xuất, kiểm tra hợp lệ, lưu, ghi Google Sheets, thông báo) và một workflow xử lý lỗi. Các luật nghiệp vụ nằm trong `code/` (JavaScript thuần, có test) và được nhúng vào các node Code.
- Trạng thái: đã xây và kiểm thử cục bộ bằng dữ liệu giả (49 test code, 28 test công cụ, chạy thử trên n8n 2.49.8 và Postgres thật). Ngày 2026-12-04 đã chạy thật từ đầu đến cuối với Gmail, Gemini và Google Sheets thật (email hóa đơn giả gửi vào hộp thư phụ của tác giả): lưu hóa đơn, ghi dòng vào Sheet, bỏ qua email trùng và PDF gửi lại, PDF hỏng chuyển sang xem lại, lỗi Sheets được ghi sự cố và gửi cảnh báo mà email thông báo vẫn đi. Chưa triển khai cho khách hàng.
- Mã được viết bằng công cụ AI (Claude, Codex) theo thiết kế và yêu cầu của tác giả; tác giả và các agent kiểm tra độc lập rà soát và kiểm thử. Giai đoạn trước (thư viện Python) được giữ trong `docs/history/` và `legacy/`.

## What it does

1. A new email with a PDF attachment arrives in a Gmail inbox. Each PDF becomes one item and its bytes are hashed.
2. If the same email and the same PDF were already stored, or the same PDF bytes were already stored from another email, the item is skipped (no AI call, no second notification).
3. The PDF text is sent to Gemini, which returns the invoice fields in a fixed JSON schema. A daily cap limits the number of Gemini calls.
4. The fields are validated (required fields, amount, currency, confidence, thresholds). Anything uncertain, unreadable or image-only is marked `REVIEW_REQUIRED` and is not stored.
5. Valid invoices are inserted into PostgreSQL once per idempotency key. A same-key row with different content is reported as a conflict; the first row is kept.
6. Each stored invoice is appended as one row to a Google Sheet (optional; skipped until a spreadsheet id is set).
7. An email reports the outcome (stored, conflict, or needs review).
8. Any failure in any workflow writes a row without personal data to `incident_log` and sends one alert email.

## Architecture

```mermaid
flowchart LR
  G([Gmail trigger]) --> O[invoice intake<br/>orchestrator]
  O --> D[[sub: check duplicate]]
  O --> E[[sub: extract invoice]]
  O --> V[[sub: validate invoice]]
  O --> S[[sub: store invoice]]
  O --> X[[sub: export to sheet]]
  O --> N[[sub: notify]]
  D --> PG[(PostgreSQL)]
  E --> AI{{Gemini API}}
  E --> PG
  S --> PG
  X --> GS{{Google Sheets}}
  N --> GM{{Gmail send}}
  O & D & E & V & S & X & N -. any failure .-> H[error handler]
  H --> PG
  H --> GM
```

The orchestrator only routes; each sub-workflow has one responsibility, declared typed inputs and a fixed output shape. The full flow, contracts, stored data and known limits are in [docs/architecture.md](docs/architecture.md).

| Workflow | Responsibility | Input | Output |
| --- | --- | --- | --- |
| [`invoice intake`](workflows/invoice-intake/README.md) | Read Gmail, split one item per PDF, hash, call the sub-workflows, route by result | New email with PDF attachment(s) | Final status per PDF: `DUPLICATE_SKIPPED` or `NOTIFIED` |
| [`sub: check duplicate`](workflows/sub/check-duplicate/README.md) | Look up the idempotency key | `message_id`, `attachment_sha256` | `{ idempotency_key, is_duplicate, existing_invoice_id }` |
| [`sub: extract invoice`](workflows/sub/extract-invoice/README.md) | PDF text, reserve a Gemini call under the daily cap, call Gemini, parse | key, message and attachment ids, filename, PDF binary | `{ record, extraction_status, error_code }` |
| [`sub: validate invoice`](workflows/sub/validate-invoice/README.md) | Apply the validation rules | `invoice` object | `{ valid, status, invoice, issues }` |
| [`sub: store invoice`](workflows/sub/store-invoice/README.md) | Idempotent insert, compare fingerprint, keep the PDF hash | key, ids, PDF hash, filename, `invoice` | `{ outcome: STORED / DUPLICATE / CONFLICT, invoice_id, reason }` |
| [`sub: export to sheet`](workflows/sub/export-to-sheet/README.md) | Append one row per stored invoice to a Google Sheet; skipped while not configured | invoice id and fields, filename | `{ exported, reason }` |
| [`sub: notify`](workflows/sub/notify/README.md) | Compose and send the outcome email | status, invoice fields, issue codes | `{ notified, channel, provider_message_id }` |
| [`error handler`](workflows/error-handler/README.md) | Write a masked `incident_log` row, send an alert | n8n error trigger data | incident row + one alert email |

| Canvas: `sub: extract invoice` | Canvas: `error handler` |
| --- | --- |
| ![sub: extract invoice canvas](docs/images/canvas-sub-extract-invoice.png) | ![error handler canvas](docs/images/canvas-error-handler.png) |

## Reliability features and how each is verified

| Feature | Verified by |
| --- | --- |
| Idempotent store: key = `sha256(message_id + PDF sha256)`, `INSERT .. ON CONFLICT DO NOTHING`, fingerprint compare (STORED / DUPLICATE / CONFLICT) | Unit tests in `code/test/`; smoke run on n8n 2.49.8 + Postgres: one key gave STORED, DUPLICATE, CONFLICT and one row |
| Duplicate email skipped before any AI call; the same PDF in another email too | Smoke run of an orchestrator copy with Gmail replaced by a fixture: duplicate email gave `DUPLICATE_SKIPPED`; live run 2026-12-04: the same PDF resent in a new email stopped after the duplicate check, AI-call ledger unchanged |
| Daily Gemini call cap, reserved atomically in Postgres | Unit tests; smoke run with the ledger seeded at the limit: `DAILY_AI_CAP_REACHED`, ledger unchanged; SQL reservation run directly with limit 2 (1, 2, then no row) |
| Unreadable input never stored: image-only PDF, corrupt PDF, uncertain fields go to `REVIEW_REQUIRED` | Unit tests; smoke runs gave `OCR_REQUIRED` and `UNREADABLE_PDF` |
| Failures logged without personal data and alerted | Unit tests of masking; smoke run of an error handler copy wrote an incident row with e-mail address and digit runs masked; live run 2026-12-04: a Sheets error (missing tab) wrote one incident row, sent one alert email, and the invoice notification still went out |
| Live end to end (Gmail trigger -> Gemini -> Postgres -> Google Sheets -> Gmail notification) | 2026-12-04 runs on the author's local n8n with synthetic invoice emails to a secondary mailbox: STORED with a row in the Sheet, DUPLICATE_SKIPPED on re-read and for the resent PDF (no extra AI call), corrupt PDF to review, notifications and alert received. Details in [architecture.md](docs/architecture.md#live-run-2026-12-04) |
| Workflows stable in git | `scripts/n8n-normalize.js --check`, `n8n-lint.js`, `n8n-docs.js --check`; round trip import/export on n8n 2.49.8 gave identical files (recorded in the tooling report) |

Counts re-run on 2026-12-04: `cd code && node --test` 49 tests, 49 pass; `node --test scripts/test/*.test.js` 28 tests, 28 pass; lint, normalize check and docs check pass on 8 workflow files. CI runs the same static checks plus the round trip (`.github/workflows/n8n-checks.yml`). Gmail read/send, Gemini and Sheets were replaced in the smoke runs; the live-run rows are the only ones that cover those calls.

## Status

- Built and tested locally with synthetic fixtures (`tests/fixtures/`) on a throwaway n8n 2.49.8 and Postgres.
- **Run once against live Gmail and Gemini** (2026-12-04, synthetic invoices, the author's secondary mailbox): the `STORED` path through the whole orchestrator worked with `gemini-3.5-flash`. The first attempt failed because Google had retired `gemini-2.5-flash` for new API users; it went to review as designed and the default model was changed. Not run live: the error handler, `CONFLICT`, the daily cap.
- Not a client deployment and not used in production.
- Open limits (full list in [architecture.md](docs/architecture.md#known-limits)): if Gmail send fails after a successful store, a re-run skips the notification (L1); the same invoice in two different emails is stored twice (L6); re-publishing the orchestrator re-reads recent mail (L7); PDFs beyond 100 pages are truncated without a review flag; the call cap counts attempts, not money.
- The PDF text goes to Gemini. Check Google's API terms and data region before using real invoices.

## Run it in 10 minutes

Needs Docker with Compose v2 and Node.js 22+ for the scripts.

```bash
cp .env.example .env        # set POSTGRES_PASSWORD (URL-safe) and N8N_ENCRYPTION_KEY (>= 32 chars)
docker compose up -d        # n8n 2.49.8 on http://127.0.0.1:5678, Postgres with the schema
```

1. Open http://localhost:5678 (use `localhost`: it is the host in the Google OAuth redirect URI) and create the owner account.
2. Create the credentials with exactly these names (details in [docs/run-guide.md](docs/run-guide.md)): `Postgres (local)`, `Gemini API`, `Gmail (secondary account)`, and optionally `Google Sheets (secondary account)`.
3. Import: `node scripts/n8n-import.js --docker "$(docker compose ps -q n8n)"`. It reports `expected 8, found on target 8`.
4. Publish in this order: the six `sub:` workflows and `error handler` first, then `invoice intake`. Set real recipients in the **Notification settings** and **Alert settings** nodes first (they hold `example.invalid`), and the spreadsheet id in **Sheet settings** if you want the Sheet export.

Back up `N8N_ENCRYPTION_KEY`. Upgrading an existing Postgres volume: apply `infra/postgres/20-invoice-pdf-hash.sql` by hand ([run guide](docs/run-guide.md#schema-changes)).

## Edit a workflow and save it to git

1. Edit in the n8n editor (or change `code/src/*.js` and run `node code/tools/build-workflows.js`).
2. Export: `node scripts/n8n-export.js --docker "$(docker compose ps -q n8n)"` (writes normalized `workflows/**/workflow.json`; credentials are never exported).
3. Regenerate docs: `node scripts/n8n-docs.js`.
4. Check: `node scripts/n8n-lint.js && node scripts/n8n-normalize.js --check && node --test scripts/test/*.test.js && (cd code && node --test)`.
5. Review the diff and commit. Note: the generator overwrites UI edits of generated workflows on its next run, so port UI changes into `code/tools/build-workflows.js`. See [docs/tooling.md](docs/tooling.md).

## Repository layout

| Path | Content |
| --- | --- |
| `workflows/` | n8n workflows as normalized JSON + generated README per workflow |
| `code/` | Business rules as plain JavaScript (`src/`), `node:test` tests (`test/`), workflow generator and smoke harness (`tools/`) |
| `scripts/` | n8n export / import / normalize / docs / lint scripts and their tests |
| `infra/` | `docker-compose.yml` (pinned n8n + Postgres), `postgres/` init SQL |
| `tests/fixtures/` | Synthetic emails and PDFs |
| `docs/` | [architecture](docs/architecture.md), [tooling](docs/tooling.md), [run guide](docs/run-guide.md), [incident runbook](docs/runbooks/incidents.md), [images](docs/images/) |
| `docs/history/`, `legacy/`, `examples/` | Earlier phases, see below |
| `AGENTS.md` | Rules for AI coding agents (`CLAUDE.md` and `GEMINI.md` point to it) |

## History

The repository started as a Python module library with a FastAPI layer. That code is in [`legacy/python-modules/`](legacy/python-modules/) (still runnable, no new features), its documents in [docs/history/](docs/history/README.md), and the never-run lead-management workflows in [`examples/lead-management/`](examples/lead-management/).

## How it was built

Designed and directed by Lam-Nguyen Nguyen. The code was written with the AI coding agents Claude and Codex. He reviewed and tested it, and independent agent reviews checked it.

Contact: https://cv.lnit.id.vn
