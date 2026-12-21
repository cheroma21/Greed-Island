import { describe, expect, it } from 'vitest';
import { groupBlocker, inviteBlocker, SOLO, takesParty } from '../src/core/parties';

const leader = (present: number) => ({ inParty: true, isLeader: true, present });
const member = { inParty: true, isLeader: false, present: 1 };

describe('groupBlocker', () => {
  it('ignores parties for solo challenges', () => {
    expect(groupBlocker(1, 1, SOLO)).toBeNull();
    expect(groupBlocker(1, 1, leader(4))).toBeNull();
    expect(groupBlocker(1, 1, member)).toBeNull();
    expect(takesParty(1, leader(4))).toBe(false);
  });

  it('needs a party, led by the caller, with enough members here together', () => {
    expect(groupBlocker(3, 4, SOLO)).toBe('this challenge needs a party of 3');
    expect(groupBlocker(3, 4, member)).toMatch(/leader/);
    expect(groupBlocker(3, 4, leader(2))).toBe('2 of 3 party members are here together');
    expect(groupBlocker(3, 4, leader(3))).toBeNull();
    expect(groupBlocker(3, 4, leader(5))).toMatch(/at most 4/);
    expect(takesParty(4, leader(3))).toBe(true);
  });

  it('lets anyone but a leader play an optional-group challenge alone', () => {
    expect(groupBlocker(1, 4, SOLO)).toBeNull();
    expect(groupBlocker(1, 4, member)).toBeNull();
    expect(groupBlocker(1, 4, leader(1))).toBeNull();
    expect(groupBlocker(1, 4, leader(6))).toMatch(/at most 4/);
    expect(takesParty(4, member)).toBe(false);
  });
});

describe('inviteBlocker', () => {
  const ok = {
    self: false,
    blocked: false,
    targetInParty: false,
    seatsTaken: 2,
    maxSize: 6,
    isLeader: true,
  };

  it('allows a valid invite', () => {
    expect(inviteBlocker(ok)).toBeNull();
  });

  it('explains each refusal', () => {
    expect(inviteBlocker({ ...ok, self: true })).toMatch(/yourself/);
    expect(inviteBlocker({ ...ok, isLeader: false })).toMatch(/leader/);
    expect(inviteBlocker({ ...ok, blocked: true })).toMatch(/can\u2019t invite/);
    expect(inviteBlocker({ ...ok, targetInParty: true })).toMatch(/already in a party/);
    expect(inviteBlocker({ ...ok, seatsTaken: 6 })).toBe('parties hold at most 6');
  });
});
