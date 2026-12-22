import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeWriter, parseDraft, systemPrompt } from '../src/claude';
import { backendFrom } from '../src/config';
import { saysForbidden } from '../src/filter';
import { DEFLECTION, standIn, talk, type Draft, type TalkRequest } from '../src/reply';
import { createNpcServer } from '../src/server';

const REQ: TalkRequest = {
  model: null,
  npc: { name: 'Test Character', persona: 'A test persona.', hints: ['Test hint one.'] },
  gift: { what: '1 x Test Item', when: 'the player says the test phrase.' },
  history: [{ said: 'hello', reply: 'Hi.' }],
  message: 'what do you know?',
  forbidden: ['Test Secret Card'],
};
const draft = (say: string | null, gift = false): Draft => ({
  say,
  gift,
  usage: { input: 10, output: 5 },
});
const quiet = { ...console, warn: () => {}, error: () => {} };

describe('filter', () => {
  it('catches names however they are dressed up, but not parts of words', () => {
    const says = (s: string) => saysForbidden(s, ['Test Secret Card', 'Ash']);
    expect(says('You want the TÉST-secret card!')).toBe(true);
    expect(says('t e s t s e c r e t c a r d')).toBe(true);
    expect(says('Try the ash.')).toBe(true);
    expect(says('A flash of light')).toBe(false);
    expect(says('A secret test')).toBe(false);
  });
});

describe('talk', () => {
  it('redrafts once, then deflects without giving anything', async () => {
    const drafts = [draft('It is Test Secret Card', true), draft('Look by the test hint', true)];
    const flags: boolean[] = [];
    const ok = await talk(REQ, async (_r, retry) => {
      flags.push(retry);
      return drafts.shift() ?? draft(null);
    });
    expect(flags).toEqual([false, true]);
    expect(ok).toMatchObject({ outcome: 'ok', gift: true, usage: { input: 20, output: 10 } });

    const leaky = await talk(REQ, async () => draft('Test Secret Card', true));
    expect(leaky).toMatchObject({ outcome: 'deflected', reply: DEFLECTION, gift: false });
  });

  it('never gives a gift the character does not have, and deflects a refusal', async () => {
    expect((await talk({ ...REQ, gift: null }, async () => draft('Here', true))).gift).toBe(false);
    expect(await talk(REQ, async () => draft(null, true))).toMatchObject({
      outcome: 'refused',
      gift: false,
    });
  });

  it('keeps the first draft’s token count when the second call fails', async () => {
    const r = await talk(REQ, async (_r, retry) => {
      if (retry) throw new Error('down');
      return draft('Test Secret Card');
    });
    expect(r).toMatchObject({ outcome: 'deflected', usage: { input: 10, output: 5 } });
    await expect(
      talk(REQ, async () => {
        throw new Error('down');
      }),
    ).rejects.toThrow('down');
  });
});

describe('claude writer', () => {
  function client(reply: object) {
    const sent: Record<string, unknown>[] = [];
    const anthropic = new Anthropic({
      apiKey: 'test',
      maxRetries: 0,
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'test-model',
            stop_reason: 'end_turn',
            usage: { input_tokens: 50, output_tokens: 7 },
            ...reply,
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      },
    });
    return { sent, write: claudeWriter(anthropic, ['test-model', 'other-model'], quiet) };
  }
  const signal = AbortSignal.timeout(5000);

  it('sends the sheet and the talk so far, never the forbidden names', async () => {
    const text = JSON.stringify({ say: ' Hm. ', give_gift: true });
    const c = client({ content: [{ type: 'text', text }] });
    expect(await c.write(REQ, false, signal)).toEqual({
      say: 'Hm.',
      gift: true,
      usage: { input: 50, output: 7 },
    });
    expect(c.sent[0]).toMatchObject({ model: 'test-model', output_config: { effort: 'low' } });
    expect((c.sent[0]?.messages as { role: string }[]).map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(JSON.stringify(c.sent[0])).toContain('Test hint one.');
    await c.write({ ...REQ, model: 'other-model' }, true, signal);
    await c.write({ ...REQ, model: 'unlisted' }, false, signal);
    expect(c.sent.map((s) => s.model)).toEqual(['test-model', 'other-model', 'test-model']);
    expect(JSON.stringify(c.sent)).not.toContain('Secret Card');
  });

  it.each(['refusal', 'max_tokens', 'schema_enforcement_failed'])(
    'uses nothing from a reply that stopped with %s',
    async (stop_reason) => {
      const text = JSON.stringify({ say: 'x', give_gift: true });
      const c = client({ stop_reason, content: [{ type: 'text', text }] });
      expect(await c.write(REQ, false, signal)).toMatchObject({ say: null, gift: false });
    },
  );

  it('reads malformed output as no reply, and says when there is no gift', () => {
    expect(parseDraft('{"say":"cut o')).toEqual({ say: null, gift: false });
    expect(parseDraft('{"say":"  "}').say).toBeNull();
    expect(systemPrompt({ ...REQ, gift: null })).toContain('nothing to give');
  });
});

describe('service', () => {
  const server = createNpcServer({ token: 't', write: standIn, backend: 'stand-in' }, quiet);
  afterEach(() => server.close());

  it('checks the token and the body', async () => {
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (body: unknown, token = 't') =>
      fetch(`${base}/v1/reply`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect((await post(REQ, 'x')).status).toBe(401);
    expect((await post({ ...REQ, npc: null })).status).toBe(400);
    expect(await (await post(REQ)).json()).toMatchObject({ outcome: 'ok', gift: false });
  });
});

it('only runs the stand-in in dev, and needs models and a key otherwise', () => {
  expect(backendFrom({ NPC_BACKEND: 'stand-in', GI_ENV: 'dev' }).kind).toBe('stand-in');
  expect(() => backendFrom({ NPC_BACKEND: 'stand-in', GI_ENV: 'prod' })).toThrow(/dev/);
  expect(() => backendFrom({ NPC_BACKEND: 'stand-in' })).toThrow(/dev/);
  expect(() => backendFrom({ ANTHROPIC_API_KEY: 'x' })).toThrow(/NPC_MODELS/);
  expect(() => backendFrom({ NPC_MODELS: 'a' })).toThrow(/ANTHROPIC_API_KEY/);
  expect(backendFrom({ NPC_MODELS: ' a, b', ANTHROPIC_API_KEY: 'x' })).toEqual({
    kind: 'claude',
    models: ['a', 'b'],
  });
});
