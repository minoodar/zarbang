// The one place an address is hidden. A contact value is shown to the Owner in exactly two shapes — masked wherever a
// list only has to tell people apart, and whole behind a named, audited act — so the masked shape has to exist once.
// First character plus domain: enough to recognise an account without putting a whole address on a screen that the
// panel refetches on every refresh.
export function maskEmail(email) {
  const text = String(email || '');
  const at = text.lastIndexOf('@');
  if (at < 1) return text ? '•' : '';
  const local = Array.from(text.slice(0, at));
  return local[0] + '•'.repeat(Math.max(1, local.length - 1)) + text.slice(at);
}
