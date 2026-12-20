// Seeded, serializable PRNG (mulberry32). The whole battle state, including the RNG
// state, is plain JSON, so a battle can be stored between turns and replayed from
// (seed, actions) for audits. Seeds stay on the server: a client that knew one could
// predict crits and drops.

/** 32-bit FNV-1a hash of a string. */
export function hashString(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface RngState {
  s: number;
}

export function seedRng(seed: string): RngState {
  return { s: hashString(seed) };
}

/** Returns a float in [0, 1) and advances the state in place. */
export function nextFloat(rng: RngState): number {
  rng.s = (rng.s + 0x6d2b79f5) >>> 0;
  let t = rng.s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Integer in [min, max], inclusive. */
export function nextInt(rng: RngState, min: number, max: number): number {
  return min + Math.floor(nextFloat(rng) * (max - min + 1));
}

export function chance(rng: RngState, p: number): boolean {
  return nextFloat(rng) < p;
}

/** Picks an index with probability proportional to its weight. Returns -1 if all are 0. */
export function weightedIndex(rng: RngState, weights: number[]): number {
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) return -1;
  let roll = nextFloat(rng) * total;
  for (let i = 0; i < weights.length; i++) {
    roll -= Math.max(0, weights[i] ?? 0);
    if (roll < 0) return i;
  }
  return weights.length - 1;
}
