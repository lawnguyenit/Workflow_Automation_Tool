'use strict';
// One spreadsheet row per stored invoice, for sub: export to sheet.
// Only fields that are already stored in Postgres (invoices) plus the export time:
// no email body, subject, sender address or PDF text.

const SHEET_COLUMNS = ['exported_at', 'invoice_id', 'invoice_number', 'sender', 'amount', 'currency', 'filename', 'n8n_execution_id'];

const PLACEHOLDER = /^REPLACE_|^$/;
// Google spreadsheet ids are URL-safe base64-like strings, typically 44 chars.
const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

/** null when the export is configured, otherwise the reason code it is skipped. */
function sheetConfigIssue(settings) {
  const id = typeof settings?.spreadsheet_id === 'string' ? settings.spreadsheet_id.trim() : '';
  const tab = typeof settings?.sheet_name === 'string' ? settings.sheet_name.trim() : '';
  if (PLACEHOLDER.test(id)) return 'SHEET_NOT_CONFIGURED';
  if (!SPREADSHEET_ID.test(id)) return 'SHEET_ID_INVALID';
  if (!tab || tab.length > 100) return 'SHEET_NAME_INVALID';
  return null;
}

const text = (v) => (v === undefined || v === null ? '' : String(v).trim());

function sheetRow(input, executionId, now = new Date()) {
  if (!text(input?.invoice_id)) throw new Error('invoice_id is required for a sheet row');
  return {
    exported_at: now.toISOString(),
    invoice_id: text(input.invoice_id),
    invoice_number: text(input.invoice_number),
    sender: text(input.sender),
    amount: text(input.amount),
    currency: text(input.currency).toUpperCase(),
    filename: text(input.filename),
    n8n_execution_id: text(executionId),
  };
}

module.exports = { SHEET_COLUMNS, sheetConfigIssue, sheetRow };
