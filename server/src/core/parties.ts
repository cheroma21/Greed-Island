// Party rules that don't need the database: who may start a group challenge, and the
// checks for invites. Parties form in person only; the proof itself is in proximity.ts.

/** The caller's party, as far as a challenge is concerned. */
export interface GroupFacts {
  inParty: boolean;
  isLeader: boolean;
  /** Party members standing at the challenge together with the leader, leader included. */
  present: number;
}

export const SOLO: GroupFacts = { inParty: false, isLeader: false, present: 1 };

/**
 * Why the caller can't start a challenge of this group size, or null.
 * Solo challenges (groupMax 1) ignore parties. For optional-group challenges
 * (groupMin 1, groupMax > 1) a non-leader may still play alone.
 */
export function groupBlocker(groupMin: number, groupMax: number, g: GroupFacts): string | null {
  if (groupMax <= 1) return null;
  if (groupMin <= 1 && !(g.inParty && g.isLeader)) return null;
  if (!g.inParty) return `this challenge needs a party of ${groupMin}`;
  if (!g.isLeader) return 'only your party leader can start this challenge';
  if (g.present < groupMin) {
    return `${g.present} of ${groupMin} party members are here together`;
  }
  if (g.present > groupMax) return `at most ${groupMax} can take part in this challenge`;
  return null;
}

/** Whether a challenge of this size takes the leader's party along. */
export function takesParty(groupMax: number, g: GroupFacts): boolean {
  return groupMax > 1 && g.inParty && g.isLeader;
}

export interface InviteFacts {
  self: boolean;
  blocked: boolean;
  targetInParty: boolean;
  /** Members plus open invitations. */
  seatsTaken: number;
  maxSize: number;
  isLeader: boolean;
}

/** Why the leader can't invite this player, or null. (Proximity is checked separately.) */
export function inviteBlocker(f: InviteFacts): string | null {
  if (f.self) return 'you can\u2019t invite yourself';
  if (!f.isLeader) return 'only the party leader can invite';
  if (f.blocked) return 'you can\u2019t invite this player';
  if (f.targetInParty) return 'that player is already in a party';
  if (f.seatsTaken >= f.maxSize) return `parties hold at most ${f.maxSize}`;
  return null;
}
