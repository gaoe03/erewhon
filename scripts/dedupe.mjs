// Phase 3: classify each live candidate against the archive.
// productId is a JOIN HINT, not a unique key: Erewhon reuses listing ids across
// relaunches, so a matching id with a changed name is a new edition, not "still live".
// The archive's own slug `id` is the real primary key.

// Build-your-own and other non-smoothies to never ingest.
export const EXCLUDE = new Set(['6852951000']); // Custom Smoothie

export function normName(name) {
  return String(name)
    .toLowerCase()
    .replace(/\bsmoothie\b/g, '')
    .replace(/\borganic\b/g, '')
    .replace(/\bby [a-z0-9 .'-]+$/i, '') // "by Jolie", "by Simplehuman"
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// The credited collaborator, such as Ann in "Glow Smoothie by Ann".
export const makerOf = (name) => String(name).match(/\bby (.+)$/i)?.[1] || '';

const words = (text) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// normName drops the collaborator, so two collaborations can share a base name. A listing
// that credits someone the archived drink does not is another drink. A shorter or longer
// form of one name, such as Lifeway and Lifeway Foods, is the same collaborator.
function otherMaker(cand, drink) {
  const listed = words(makerOf(cand.name));
  if (!listed.length) return false;
  return ![makerOf(drink.name), ...(drink.collaborator || '').split('×')].map(words).filter((known) => known.length)
    .some((known) => listed.every((w) => known.includes(w)) || known.every((w) => listed.includes(w)));
}

// returns one of: skip | still-live | relaunch | rename | new
export function classify(cand, archive) {
  if (EXCLUDE.has(cand.productId)) return { action: 'skip', reason: 'exclude list' };

  const sameBase = (s) => normName(s.name) === normName(cand.name);
  const sameDrink = (s) => sameBase(s) && !otherMaker(cand, s);
  const sameName = archive.find(sameDrink);
  const byPid = archive.filter((s) => s.productId && s.productId === cand.productId);
  if (byPid.length) {
    const sameEdition = byPid.find(sameDrink);
    if (sameEdition) return { action: 'still-live', matchId: sameEdition.id };
    if (sameName) return { action: 'rename', matchId: sameName.id, reusedFrom: byPid[0].id };
    return { action: 'relaunch', reusedFrom: byPid[0].id, ...(byPid.some(sameBase) ? { otherMaker: true } : {}) };
  }

  // no id match: fall back to fuzzy name, mainly to catch legacy entries with no productId
  if (sameName) return { action: 'rename', matchId: sameName.id };

  return { action: 'new' };
}
