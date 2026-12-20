import { describe, expect, it } from 'vitest';
import { Codes } from '../src/core/errors';
import { parseObjectPayload } from '../src/core/payload';

describe('parseObjectPayload', () => {
  it('treats an empty payload as an empty object', () => {
    expect(parseObjectPayload('')).toEqual({});
    expect(parseObjectPayload('   ')).toEqual({});
  });

  it('parses a JSON object', () => {
    expect(parseObjectPayload('{"a":1}')).toEqual({ a: 1 });
  });

  it.each(['not json', '[1,2]', 'null', '42', '"text"'])('rejects %s', (input) => {
    expect(() => parseObjectPayload(input)).toThrow(
      expect.objectContaining({ code: Codes.INVALID_ARGUMENT }),
    );
  });
});
