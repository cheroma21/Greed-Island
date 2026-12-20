import { describe, expect, it } from 'vitest';
import { CONSOLE_CODE, consoleVerifier, twilioVerifier, type HttpRequest } from '../src/core/sms';

const config = { accountSid: 'AC123', authToken: 'secret', verifyServiceSid: 'VA456' };
const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('consoleVerifier', () => {
  it('accepts only the fixed dev code and never logs the full number', () => {
    const logs: string[] = [];
    const v = consoleVerifier((m) => logs.push(m));
    v.start('+12255550123');
    expect(logs[0]).toContain('0123');
    expect(logs[0]).not.toContain('2255550123');
    expect(v.check('+12255550123', CONSOLE_CODE)).toBe(true);
    expect(v.check('+12255550123', '123456')).toBe(false);
  });
});

describe('twilioVerifier', () => {
  it('starts a verification with basic auth and form encoding', () => {
    const calls: HttpRequest[] = [];
    const v = twilioVerifier(config, (req) => (calls.push(req), { code: 201, body: '{}' }), b64);
    v.start('+12255550123');
    expect(calls[0]).toMatchObject({
      url: 'https://verify.twilio.com/v2/Services/VA456/Verifications',
      method: 'post',
      body: 'To=%2B12255550123&Channel=sms',
    });
    expect(calls[0]?.headers.Authorization).toBe('Basic ' + b64('AC123:secret'));
  });

  it('checks codes and reads the approval status', () => {
    const v = (code: number, body: string) => twilioVerifier(config, () => ({ code, body }), b64);
    expect(v(200, '{"status":"approved"}').check('+12255550123', '111111')).toBe(true);
    expect(v(200, '{"status":"pending"}').check('+12255550123', '111111')).toBe(false);
    expect(v(404, '').check('+12255550123', '111111')).toBe(false);
    expect(() => v(500, '').check('+12255550123', '111111')).toThrow(/HTTP 500/);
    expect(() => v(401, '').start('+12255550123')).toThrow(/HTTP 401/);
  });
});
