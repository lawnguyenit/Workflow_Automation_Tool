'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SHEET_COLUMNS, sheetConfigIssue, sheetRow } = require('../src/sheet-row');

test('sheetConfigIssue: placeholder or empty id means not configured', () => {
  assert.equal(sheetConfigIssue({ spreadsheet_id: 'REPLACE_WITH_SPREADSHEET_ID', sheet_name: 'Invoices' }), 'SHEET_NOT_CONFIGURED');
  assert.equal(sheetConfigIssue({ spreadsheet_id: '', sheet_name: 'Invoices' }), 'SHEET_NOT_CONFIGURED');
  assert.equal(sheetConfigIssue({}), 'SHEET_NOT_CONFIGURED');
  assert.equal(sheetConfigIssue(undefined), 'SHEET_NOT_CONFIGURED');
});

test('sheetConfigIssue: rejects ids that are not spreadsheet ids, and empty tab names', () => {
  assert.equal(sheetConfigIssue({ spreadsheet_id: 'https://docs.google.com/x', sheet_name: 'Invoices' }), 'SHEET_ID_INVALID');
  assert.equal(sheetConfigIssue({ spreadsheet_id: 'short', sheet_name: 'Invoices' }), 'SHEET_ID_INVALID');
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcd';
  assert.equal(sheetConfigIssue({ spreadsheet_id: id, sheet_name: ' ' }), 'SHEET_NAME_INVALID');
  assert.equal(sheetConfigIssue({ spreadsheet_id: id, sheet_name: 'x'.repeat(101) }), 'SHEET_NAME_INVALID');
  assert.equal(sheetConfigIssue({ spreadsheet_id: ` ${id} `, sheet_name: 'Invoices' }), null);
});

test('sheetRow: fixed columns, trimmed text, upper-case currency, no extra fields', () => {
  const now = new Date('2026-12-04T10:00:00Z');
  const row = sheetRow({ invoice_id: 12, invoice_number: ' INV-1 ', sender: 'Example Co', amount: '1200', currency: 'usd', filename: 'a.pdf', body: 'x' }, 77, now);
  assert.deepEqual(Object.keys(row), SHEET_COLUMNS);
  assert.deepEqual(row, {
    exported_at: '2026-12-04T10:00:00.000Z', invoice_id: '12', invoice_number: 'INV-1', sender: 'Example Co',
    amount: '1200', currency: 'USD', filename: 'a.pdf', n8n_execution_id: '77',
  });
  assert.equal(sheetRow({ invoice_id: '1', sender: null }, null, now).sender, '');
});

test('sheetRow: invoice_id is required', () => {
  assert.throws(() => sheetRow({ invoice_number: 'INV-1' }, 1), /invoice_id/);
  assert.throws(() => sheetRow(null, 1), /invoice_id/);
});
