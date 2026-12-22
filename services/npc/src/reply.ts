import { saysForbidden } from './filter';

export interface TalkRequest {
  model: string | null;
  npc: { name: string; persona: string; hints: string[] };
  gift: { what: string; when: string } | null;
  history: { said: string; reply: string }[];
  message: string;
  forbidden: string[];
}

export interface Draft {
  /** Null when the model declined or its output was unusable. */
  say: string | null;
  gift: boolean;
  usage: { input: number; output: number };
}

export interface TalkReply {
  outcome: 'ok' | 'deflected' | 'refused';
  reply: string;
  gift: boolean;
  usage: { input: number; output: number };
}

/** Writes one reply. `retry` is true after an earlier draft said a forbidden name. */
export type Writer = (req: TalkRequest, retry: boolean, signal: AbortSignal) => Promise<Draft>;

export const DEFLECTION = 'Hmm. I have said all I can about that.';
const MAX_REPLY = 1000;
/** For both drafts together. Nakama waits a little longer than this. */
export const DEADLINE_MS = 20_000;

/** Drafts a reply, once more if it says something it shouldn't, then deflects. */
export async function talk(req: TalkRequest, write: Writer): Promise<TalkReply> {
  const signal = AbortSignal.timeout(DEADLINE_MS);
  const usage = { input: 0, output: 0 };
  for (const retry of [false, true]) {
    let draft: Draft;
    try {
      draft = await write(req, retry, signal);
    } catch (err) {
      // The first draft was paid for: report it, rather than losing the count.
      if (retry) break;
      throw err;
    }
    usage.input += draft.usage.input;
    usage.output += draft.usage.output;
    if (draft.say === null) return { outcome: 'refused', reply: DEFLECTION, gift: false, usage };
    if (!saysForbidden(draft.say, req.forbidden)) {
      const gift = draft.gift && req.gift !== null;
      return { outcome: 'ok', reply: draft.say.slice(0, MAX_REPLY), gift, usage };
    }
  }
  return { outcome: 'deflected', reply: DEFLECTION, gift: false, usage };
}

/** Development only: repeats the message and gives the gift when asked for "gift". */
export const standIn: Writer = async (req) => ({
  say: `(stand-in) ${req.npc.name} heard: ${req.message}`,
  gift: /\bgift\b/i.test(req.message),
  usage: { input: 100, output: 20 },
});
