/**
 * Defense-in-depth PII redaction for data sent to a third-party LLM.
 *
 * The replenishment tools are already written to return only operational fields
 * (SKU, stock, lead time, …). This layer guarantees that if a tool, a schema change
 * or free text (product names, notes) ever carries personal data, it is removed
 * before leaving the backend:
 *   - keys that are personal by definition are dropped (email, phone, address, …)
 *   - email addresses and phone-number-like strings inside any text are masked
 */
const PII_KEYS = new Set([
  'email', 'phone', 'mobile', 'address', 'contactinfo', 'contactperson', 'contact',
  'password', 'token', 'resettoken', 'verificationtoken', 'createdby', 'performedby',
  'approvedby', 'user', 'userid', 'ip', 'ipaddress', 'street', 'zipcode', 'postalcode'
]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// 8+ digits allowing spaces, dashes, dots, parentheses and a leading +; avoids SKUs like "SKU-1001"
const PHONE_RE = /(?<![A-Za-z0-9-])\+?\d[\d\s().-]{6,}\d(?![A-Za-z0-9-])/g;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const redactText = (text) =>
  text.replace(EMAIL_RE, '[redacted-email]').replace(PHONE_RE, (m) =>
    (!ISO_DATE_RE.test(m) && m.replace(/\D/g, '').length >= 8 ? '[redacted-phone]' : m));

export function redactPII(value, stats = { keys: 0, strings: 0 }) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const out = redactText(value);
    if (out !== value) stats.strings += 1;
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => redactPII(v, stats));
  if (typeof value === 'object') {
    if (value instanceof Date) return value;
    if (typeof value.toHexString === 'function') return value.toHexString(); // ObjectId
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (PII_KEYS.has(k.toLowerCase())) {
        stats.keys += 1;
        continue;
      }
      out[k] = redactPII(v, stats);
    }
    return out;
  }
  return value;
}
