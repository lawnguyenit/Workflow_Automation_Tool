-- Schema version 2 of the invoice intake: the PDF hash of every stored invoice, so
-- workflows/sub/check-duplicate can skip the same PDF bytes arriving in another email
-- (DUPLICATE reason SAME_PDF_OTHER_EMAIL) before any AI call.
-- Repeatable: safe to run twice. initdb runs it after 10-invoice-intake.sql on an empty volume;
-- on an existing volume apply it by hand (docs/run-guide.md, "Schema changes").
-- Rows stored before this file have attachment_sha256 NULL and are found by key only.
-- No unique index: two emails with the same PDF processed at the same moment can both be
-- stored (docs/architecture.md, known limits).
BEGIN;

ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS attachment_sha256 CHAR(64)
    CHECK (attachment_sha256 IS NULL OR attachment_sha256 ~ '^[a-f0-9]{64}$');

CREATE INDEX IF NOT EXISTS invoices_attachment_sha256
    ON invoices (attachment_sha256)
    WHERE attachment_sha256 IS NOT NULL;

INSERT INTO schema_version (component, version)
VALUES ('invoice_intake', 2)
ON CONFLICT (component) DO UPDATE SET version = GREATEST(schema_version.version, EXCLUDED.version), installed_at = now();

COMMIT;
