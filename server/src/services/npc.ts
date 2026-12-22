import type { Config } from '../core/config';
import { Codes, rpcError } from '../core/errors';

// Client for services/npc, the only place that talks to the language model.

export interface NpcRequest {
  model: string | null;
  npc: { name: string; persona: string; hints: string[] };
  /** Null when this character has nothing (left) for this player. */
  gift: { what: string; when: string } | null;
  history: { said: string; reply: string }[];
  message: string;
  /** Names the reply must not contain. Used by the service's filter, not sent to the model. */
  forbidden: string[];
}

export interface NpcReply {
  outcome: 'ok' | 'deflected' | 'refused';
  reply: string;
  gift: boolean;
  usage: { input: number; output: number };
}

/** Longer than the service's own deadline, so its answer (or error) always gets here. */
const TIMEOUT_MS = 25_000;

export function askNpc(nk: nkruntime.Nakama, config: Config, req: NpcRequest): NpcReply {
  if (!config.npcUrl || !config.npcToken) {
    throw rpcError(Codes.UNAVAILABLE, 'characters are not available right now');
  }
  const res = nk.httpRequest(
    config.npcUrl + '/v1/reply',
    'post',
    { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.npcToken },
    JSON.stringify(req),
    TIMEOUT_MS,
  );
  if (res.code !== 200) throw new Error(`npc service returned HTTP ${res.code}: ${res.body}`);
  const r = JSON.parse(res.body) as NpcReply;
  if (['ok', 'deflected', 'refused'].indexOf(r.outcome) < 0 || typeof r.reply !== 'string') {
    throw new Error('npc service returned an unexpected body');
  }
  return r;
}
