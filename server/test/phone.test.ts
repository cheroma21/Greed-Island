import { describe, expect, it } from 'vitest';
import { isValidCodeFormat, maskPhone, normalizeUsPhone } from '../src/core/phone';

describe('normalizeUsPhone', () => {
  it.each([
    ['(225) 555-0123', '+12255550123'],
    ['225-555-0123', '+12255550123'],
    ['225.555.0123', '+12255550123'],
    ['+1 225 555 0123', '+12255550123'],
    ['12255550123', '+12255550123'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeUsPhone(input)).toBe(expected);
  });

  it.each([
    '555-0123', // too short
    '+44 20 7946 0958', // not US
    '125-555-0123', // area code can't start with 1
    '225-155-0123', // exchange can't start with 1
    '911-555-0123', // N11 area code
    '225-411-0123', // N11 exchange
    'call me', // junk
    '225-555-0123 ext 4',
  ])('rejects %s', (input) => {
    expect(normalizeUsPhone(input)).toBeNull();
  });
});

describe('phone helpers', () => {
  it('masks all but the last four digits', () => {
    expect(maskPhone('+12255550123')).toBe('•••-•••-0123');
  });

  it('accepts only digit codes of plausible length', () => {
    expect(isValidCodeFormat('000000')).toBe(true);
    expect(isValidCodeFormat('12a456')).toBe(false);
    expect(isValidCodeFormat('123')).toBe(false);
  });
});
