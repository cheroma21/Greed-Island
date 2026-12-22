export type Backend =
  { kind: 'stand-in' } | { kind: 'claude'; /** First is the default. */ models: string[] };

/**
 * NPC_BACKEND is `claude` unless set to `stand-in`, which writes canned replies for local
 * development and refuses to run in beta or prod.
 */
export function backendFrom(env: Record<string, string | undefined>): Backend {
  const kind = env.NPC_BACKEND || 'claude';
  if (kind === 'stand-in') {
    if (env.GI_ENV !== 'dev') throw new Error('NPC_BACKEND=stand-in is only allowed in dev');
    return { kind };
  }
  if (kind !== 'claude') throw new Error('NPC_BACKEND must be claude or stand-in');
  const models = (env.NPC_MODELS ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  if (models.length === 0)
    throw new Error('NPC_MODELS is required: allowed model IDs, default first');
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is required');
  return { kind, models };
}
