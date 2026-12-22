/** Lower case, no accents, single spaces between words: "Tést—Card!" becomes "test card". */
export function plain(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Longer names are also caught when spelled out with spaces or dashes. */
const SPELLED_OUT_MIN = 8;

/** Whether a reply says any of the forbidden names. */
export function saysForbidden(reply: string, forbidden: string[]): boolean {
  const words = ` ${plain(reply)} `;
  const squeezed = words.replaceAll(' ', '');
  return forbidden.some((term) => {
    const t = plain(term);
    if (t === '') return false;
    if (words.includes(` ${t} `)) return true;
    const s = t.replaceAll(' ', '');
    return s.length >= SPELLED_OUT_MIN && squeezed.includes(s);
  });
}
