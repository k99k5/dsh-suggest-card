export const childSessionPath = 'api/dsh-suggest-card.spawn';
export function newChildSessionId() { return 'suggest-agent-' + crypto.randomUUID(); }
export function isChildSessionId(id) {
  return typeof id === 'string' && /^suggest-agent-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id);
}
