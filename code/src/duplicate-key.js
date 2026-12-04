'use strict';
// Duplicate / idempotency key for one invoice attachment:
//   sha256("<gmail message id>\n<sha256 of the attachment bytes>")
// The same email re-delivered or re-polled gets the same key. The same PDF re-sent in a new
// email gets a new key, so sub: check duplicate also looks the PDF hash up on its own
// (invoices.attachment_sha256) and reports SAME_PDF_OTHER_EMAIL before any AI call.

const { sha256Hex } = require('./sha256');

const HEX64 = /^[a-f0-9]{64}$/;

function duplicateKey(messageId, attachmentSha256) {
  if (typeof messageId !== 'string' || !messageId.trim()) throw new Error('message_id must be a non-empty string');
  if (typeof attachmentSha256 !== 'string' || !HEX64.test(attachmentSha256)) {
    throw new Error('attachment_sha256 must be 64 lowercase hex characters');
  }
  return sha256Hex(`${messageId.trim()}\n${attachmentSha256}`);
}

const DUPLICATE_REASONS = ['SAME_EMAIL_AND_PDF', 'SAME_PDF_OTHER_EMAIL'];

/**
 * Interpret the rows of the duplicate lookup query ({ id, match }). A row matching the key
 * wins over one matching only the PDF hash. Rows without a known match are read as a key
 * match (older query shape: SELECT id ... WHERE idempotency_key = $1).
 */
function duplicateCheckResult(key, rows) {
  const found = (Array.isArray(rows) ? rows : []).filter((r) => r && r.id !== undefined && r.id !== null);
  const reasonOf = (r) => (DUPLICATE_REASONS.includes(r.match) ? r.match : 'SAME_EMAIL_AND_PDF');
  const row = found.find((r) => reasonOf(r) === 'SAME_EMAIL_AND_PDF') ?? found[0];
  return {
    idempotency_key: key,
    is_duplicate: Boolean(row),
    existing_invoice_id: row ? String(row.id) : null,
    duplicate_reason: row ? reasonOf(row) : null,
  };
}

module.exports = { duplicateKey, duplicateCheckResult, DUPLICATE_REASONS, HEX64 };
