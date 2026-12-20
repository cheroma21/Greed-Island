import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/core/config';

describe('parseConfig', () => {
  it('defaults to a permissive-but-safe dev config', () => {
    expect(parseConfig({})).toEqual({
      environment: 'dev',
      allowDevAuth: false,
      phoneHashKey: 'dev-only-phone-hash-key',
      smsProvider: 'console',
      attestMode: 'off',
      contentKey: 'dev-only-content-key-not-secret!',
    });
  });

  it('requires Twilio and integrity settings when those modes are on', () => {
    expect(() => parseConfig({ SMS_PROVIDER: 'twilio' })).toThrow(/TWILIO_ACCOUNT_SID/);
    expect(() => parseConfig({ ATTEST_MODE: 'strict' })).toThrow(/INTEGRITY_URL/);
    const config = parseConfig({
      ATTEST_MODE: 'strict',
      INTEGRITY_URL: 'http://integrity:8081/',
      INTEGRITY_TOKEN: 't',
    });
    expect(config.integrityUrl).toBe('http://integrity:8081');
  });

  it('rejects unknown enum values', () => {
    expect(() => parseConfig({ GI_ENV: 'staging' })).toThrow(/GI_ENV/);
  });

  it('refuses unsafe settings in prod', () => {
    const prod = {
      GI_ENV: 'prod',
      PHONE_HASH_KEY: 'real-key',
      SMS_PROVIDER: 'twilio',
      TWILIO_ACCOUNT_SID: 'AC1',
      TWILIO_AUTH_TOKEN: 'tok',
      TWILIO_VERIFY_SERVICE_SID: 'VA1',
      ATTEST_MODE: 'strict',
      INTEGRITY_URL: 'http://i',
      INTEGRITY_TOKEN: 't',
      CONTENT_KEY: 'k'.repeat(32),
    };
    expect(parseConfig(prod).environment).toBe('prod');
    expect(() => parseConfig({ ...prod, ALLOW_DEV_AUTH: 'true' })).toThrow(/ALLOW_DEV_AUTH/);
    expect(() => parseConfig({ ...prod, SMS_PROVIDER: 'console' })).toThrow(/console/);
    expect(() => parseConfig({ ...prod, ATTEST_MODE: 'off' })).toThrow(/ATTEST_MODE/);
    expect(() => parseConfig({ ...prod, PHONE_HASH_KEY: '' })).toThrow(/PHONE_HASH_KEY/);
    expect(() => parseConfig({ ...prod, CONTENT_KEY: '' })).toThrow(/CONTENT_KEY/);
    expect(() => parseConfig({ ...prod, CONTENT_KEY: 'short' })).toThrow(/32 characters/);
  });
});
