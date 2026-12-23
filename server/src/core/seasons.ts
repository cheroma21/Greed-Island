import { Codes, rpcError } from './errors';

export const SEASON_STATUSES = ['draft', 'live', 'post_win', 'archived'] as const;
export type SeasonStatus = (typeof SEASON_STATUSES)[number];

// What a Game Master may do. Only winning the finale makes a live season post_win (the
// database does that); a running season is archived when the owner resets. There is no way back to an earlier status.
const TRANSITIONS: Record<SeasonStatus, readonly SeasonStatus[]> = {
  draft: ['live', 'archived'],
  live: ['archived'],
  post_win: ['archived'],
  archived: [],
};

export function isSeasonStatus(v: unknown): v is SeasonStatus {
  return typeof v === 'string' && (SEASON_STATUSES as readonly string[]).includes(v);
}

export function assertSeasonTransition(from: SeasonStatus, to: SeasonStatus): void {
  if (!TRANSITIONS[from].includes(to)) {
    throw rpcError(Codes.FAILED_PRECONDITION, `a ${from} season can't become ${to}`);
  }
}

export function parseSeasonName(v: unknown): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (name.length < 1 || name.length > 80) {
    throw rpcError(Codes.INVALID_ARGUMENT, 'name must be 1-80 characters');
  }
  return name;
}
