export const childSessionPath = 'api/dsh-suggest-card.child-session';
export function newChildSessionId() { return 'suggest-child-' + crypto.randomUUID(); }
export function isChildSessionId(id) {
  return typeof id === 'string' && /^suggest-child-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id);
}
