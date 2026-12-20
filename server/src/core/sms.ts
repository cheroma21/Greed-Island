import type { TwilioConfig } from './config';

/** A one-time-code delivery service. The provider generates and checks the code. */
export interface SmsVerifier {
  start(phoneE164: string): void;
  /** True if the code is correct for this phone. */
  check(phoneE164: string, code: string): boolean;
}

export interface HttpRequest {
  url: string;
  method: 'post';
  headers: Record<string, string>;
  body: string;
}

export interface HttpResult {
  code: number;
  body: string;
}

export type HttpClient = (req: HttpRequest) => HttpResult;

/** Dev/test stand-in: sends nothing and accepts only this fixed code. */
export const CONSOLE_CODE = '000000';

export function consoleVerifier(log: (msg: string) => void): SmsVerifier {
  return {
    start(phone) {
      log(`[console sms] verification code for ${phone.slice(-4)} is ${CONSOLE_CODE}`);
    },
    check(_phone, code) {
      return code === CONSOLE_CODE;
    },
  };
}

function formEncode(fields: Record<string, string>): string {
  return Object.keys(fields)
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(fields[k] ?? ''))
    .join('&');
}

/** Twilio Verify (https://www.twilio.com/docs/verify/api). */
export function twilioVerifier(
  config: TwilioConfig,
  http: HttpClient,
  base64: (s: string) => string,
): SmsVerifier {
  const base = `https://verify.twilio.com/v2/Services/${config.verifyServiceSid}`;
  const headers = {
    Authorization: 'Basic ' + base64(`${config.accountSid}:${config.authToken}`),
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  return {
    start(phone) {
      const res = http({
        url: `${base}/Verifications`,
        method: 'post',
        headers,
        body: formEncode({ To: phone, Channel: 'sms' }),
      });
      if (res.code < 200 || res.code >= 300) {
        throw new Error(`twilio start failed with HTTP ${res.code}`);
      }
    },
    check(phone, code) {
      const res = http({
        url: `${base}/VerificationCheck`,
        method: 'post',
        headers,
        body: formEncode({ To: phone, Code: code }),
      });
      // Twilio answers 404 once a verification has expired or been approved already.
      if (res.code === 404) return false;
      if (res.code < 200 || res.code >= 300) {
        throw new Error(`twilio check failed with HTTP ${res.code}`);
      }
      const parsed = JSON.parse(res.body) as { status?: string };
      return parsed.status === 'approved';
    },
  };
}
