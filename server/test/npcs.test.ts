import { describe, expect, it } from 'vitest';
import { forbiddenTerms, parseMessage, parseNpcInput } from '../src/core/npcs';

const NPC = { name: 'Test Character', persona: 'A test.', lat: 30.45, lng: -91.18 };
const CARD = '00000000-0000-4000-8000-00000000000A';

describe('NPC input', () => {
  it('fills defaults and starts inactive', () => {
    expect(parseNpcInput(NPC)).toMatchObject({
      radiusM: 40,
      dailyTurnLimit: 10,
      hints: [],
      gift: null,
      model: null,
      active: false,
    });
    expect(parseNpcInput({ ...NPC, gift: { cardId: CARD, when: 'Test.' } }).gift).toEqual({
      cardId: CARD.toLowerCase(),
      qty: 1,
      when: 'Test.',
    });
  });

  it.each([
    { persona: '' },
    { lat: 0 },
    { radiusM: 5000 },
    { hints: ['ok', ''] },
    { hints: 'x' },
    { gift: { cardId: CARD } },
    { gift: { cardId: 'x', when: 'Test.' } },
    { dailyTurnLimit: 0 },
  ])('refuses %j', (bad) => {
    expect(() => parseNpcInput({ ...NPC, ...bad })).toThrow();
  });
});

it('cleans up messages', () => {
  expect(parseMessage('  hi\n\u0000there ')).toBe('hi there');
  expect(() => parseMessage(' \n ')).toThrow();
  expect(() => parseMessage('x'.repeat(301))).toThrow();
  expect(() => parseMessage(5)).toThrow();
});

it('forbids every secret name that is not on the sheet', () => {
  const names = ['Test Card One', 'Test Card Two', 'Tést-Card Three', 'Ab'];
  expect(forbiddenTerms(names, ['Ask about test card two!', 'test card three'])).toEqual([
    'Test Card One',
  ]);
  // Part of a longer word on the sheet doesn't count as knowing it.
  expect(forbiddenTerms(['Ash'], ['a flash of light'])).toEqual(['Ash']);
});
