// Transactional menu refresh. Dry run is the default and writes nothing.
import { readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync, rmSync, rmdirSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import { fetchLiveSmoothies, hitToCandidate } from './fetch-live.mjs';
import { classify, normName, EXCLUDE } from './dedupe.mjs';
import { checkGuards } from './guards.mjs';
import { planClassifications, slugify } from './append.mjs';
import { fetchIngredients } from './fetch-ingredients.mjs';
import { loadArchiveIngredients } from './enrich.mjs';
import { fetchImage } from './images.mjs';
import { renderData } from './build-data.mjs';
import { healthCheck } from './health.mjs';
import { checkDuplicates, describeCandidate } from './duplicates.mjs';

const DEFAULT_REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const complete = (raw) => Array.isArray(raw) && raw.length >= 2;
const unique = (values) => [...new Set(values.filter(Boolean))];
const reasonFor = (prefix) => (reason) => String(reason).startsWith(prefix);
const mostCommon = (values) => {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0][0];
};

function menuIdFor(cand, cls) {
  if (cls.action === 'still-live' || cls.action === 'rename') return cls.matchId;
  return slugify(cand.name);
}

function syncReview(entry, currentReasons, unresolved) {
  const oldReasons = entry.reviewReasons || [];
  const preserved = oldReasons.filter((r) => !reasonFor('Recipe fetch failed:')(r) && !reasonFor('Unresolved ingredient:')(r) && !reasonFor('Photo missing:')(r));
  if (entry.needsReview && oldReasons.length === 0) preserved.push('Existing editorial review still required');
  entry.reviewReasons = unique([...preserved, ...currentReasons, ...unresolved.map((raw) => `Unresolved ingredient: ${raw}`)]);
  entry.needsReview = entry.reviewReasons.length > 0;
}

function makePrBody(report) {
  const body = ['Automated Grove tonic bar menu refresh.', '', `Menu checked: ${report.menu.checkedAt}`, `Source: ${report.menu.source}`, `Current menu: ${report.menu.smoothieIds.length} smoothies`, ''];
  if (report.recipeOutage) body.push('Recipe check failed for every drink:',
    `- Reason: ${report.recipeOutage}.`,
    '- Every saved recipe was kept as it was. The next refresh checks them again.',
    '- The menu, price and photo changes below are still from the live feed.', '');
  if (report.added.length) body.push('New archive entries:', ...report.added.map((x) => `- ${x}`), '');
  if (report.duplicates.length) body.push('Possible duplicates to check:',
    'Each new drink is compared with archived drinks when at least 40% of the ingredients across both recipes are shared, or when every word of the shorter name appears in the other. Merge only if it is the same menu item under a new name.',
    ...report.duplicates.flatMap((x) => [`- ${x.entry.name}`, ...x.candidates.map((c) => `  - ${describeCandidate(c)}`),
      ...(x.error ? [`  - Jev check unavailable: ${x.error}. Every match above is flagged.`] : [])]), '');
  if (report.relaunches.length) body.push('New editions on a reused Erewhon listing:',
    ...report.relaunches.map((x) => `- ${x.name} took over the listing of ${x.fromName}. ${x.otherMaker
      ? 'The name credits someone else, so it is saved as a new drink.'
      : x.compared
      ? 'The recipe changed, so it is saved as a new drink.'
      : 'The recipe could not be compared, so it is saved as a new drink and flagged.'} Merge them if it is only a rename.`), '');
  if (report.renamed.length) body.push('Renamed on the menu, kept as the same drink:',
    ...report.renamed.map((x) => `- ${x.name} is now listed as ${x.listedAs}`), '');
  if (report.returned.length) body.push('Returned to the current menu:', ...report.returned.map((x) => `- ${x}`), '');
  if (report.removed.length) body.push('No longer on the current Grove menu:', ...report.removed.map((x) => `- ${x}`), '');
  if (report.prices.length) body.push('Price changes:', ...report.prices.map((x) => `- ${x.name}: ${x.before || 'not recorded'} to ${x.after}`), '');
  if (report.recipes.length) body.push('Recipe changes:', ...report.recipes.flatMap((x) => [
    `- ${x.name}`,
    `  - Before: ${x.before.join(', ') || 'not recorded'}`,
    `  - After: ${x.after.join(', ')}`,
    `  - Source: ${x.source}`,
  ]), '');
  if (report.wording.length) body.push('Source wording updated, ingredients unchanged:',
    ...report.wording.map((x) => `- ${x}`), '');
  if (report.ingredientReview.length) body.push('Ingredient mappings to review:',
    'These labels remain ungrouped until reviewed. Suggested matches are not approvals.',
    ...report.ingredientReview.map((x) => `- ${x.raw}: ${x.suggestion ? `suggested ${x.suggestion.name} (${x.suggestion.id})` : 'no suggested profile'}. Appears in ${x.smoothies.join(', ')}.`),
    '', 'Reuse an existing ingredient type where it fits. Keep juices, milks, oils and whole ingredients distinct. Collagen-containing mixes share Collagen, while collagen boosters without collagen do not. Brands and low usage alone do not create profiles.',
    'Review README.md and docs/ingredient-audit-2026-09-05.md, then add approved labels to data/ingredient-labels.js. Do not infer components from a product name.', '');
  // Duplicate flags are detailed above only on the run that found them. Later runs list them here.
  const detailed = new Set(report.duplicates.map((x) => x.entry.name));
  const otherReview = report.review.flatMap((x) => x.reasons
    .filter((r) => !r.startsWith('Unresolved ingredient:') && !(r.startsWith('Possible duplicate:') && detailed.has(x.name)))
    .map((r) => `- ${x.name}: ${r}`));
  if (otherReview.length) body.push('Other review needed:', ...otherReview, '');
  return body.join('\n').trim() + '\n';
}

export async function planRefresh({
  repoRoot = DEFAULT_REPO,
  now = new Date(),
  liveHits,
  fetchLive = fetchLiveSmoothies,
  fetchRecipe = fetchIngredients,
  fetchImageBytes = fetchImage,
  typesafeKey = process.env.TYPESAFE_API_KEY,
  fetchJudge = fetch,
} = {}) {
  const original = JSON.parse(readFileSync(resolve(repoRoot, 'data/smoothies.json'), 'utf8'));
  const previousMenu = JSON.parse(readFileSync(resolve(repoRoot, 'data/menu.json'), 'utf8'));
  const hits = liveHits || await fetchLive();
  const sourceMeta = hits.sourceMeta || null;
  const candidates = hits.map(hitToCandidate).filter((c) => !EXCLUDE.has(c.productId));
  const classifications = candidates.map((c) => classify(c, original));
  const { matchCanon, suggestCanon, normalizeRaw, ingredientLabelKey, canon } = loadArchiveIngredients(repoRoot);

  // Each listing's recipe is fetched once. A page load can time out once and work
  // on the next try, so allow a second attempt.
  const recipes = new Map();
  const loadRecipe = async (cand, slug) => {
    if (!recipes.has(cand.productId)) {
      let raw = null;
      let error = null;
      for (let attempt = 0; attempt < 2 && !complete(raw); attempt++) {
        try { raw = await fetchRecipe(cand.productId, slug, { matchIngredient: matchCanon }); error = null; } catch (e) { error = e; }
      }
      recipes.set(cand.productId, { raw, error });
    }
    return recipes.get(cand.productId);
  };

  // Erewhon reuses a listing id for relaunches and also for plain renames, such as
  // Coconut Cloud Smoothie becoming Cloud Smoothie. The same recipe means the same drink.
  const recipeKey = (list) => list.map(ingredientLabelKey).sort().join('|');
  for (let i = 0; i < candidates.length; i++) {
    const cls = classifications[i];
    // Someone else's name on the listing is a new drink even when the recipe is the same.
    if (cls.action !== 'relaunch' || cls.otherMaker) continue;
    const prev = original.find((s) => s.id === cls.reusedFrom);
    const { raw } = await loadRecipe(candidates[i], menuIdFor(candidates[i], cls));
    if (!prev?.ingredients?.length || !complete(raw)) classifications[i] = { ...cls, uncompared: true };
    else if (recipeKey(raw) === recipeKey(prev.ingredients)) {
      classifications[i] = { action: 'rename', matchId: prev.id, reusedFrom: prev.id };
    }
  }

  const guard = checkGuards(candidates, classifications, { previousMenu, sourceMeta });
  if (!guard.ok) throw new Error('GUARDS FAILED: ' + guard.errors.join('; '));

  const archive = structuredClone(original);
  const planned = planClassifications(archive, candidates, classifications, { now });
  const menuIds = candidates.map((cand, i) => menuIdFor(cand, classifications[i]));
  if (new Set(menuIds).size !== menuIds.length) throw new Error('menu id collision after classification');
  const previousIds = new Set(previousMenu.smoothieIds || []);
  const menu = {
    checkedAt: now.toISOString(),
    source: previousMenu.source,
    scope: previousMenu.scope,
    ...(previousMenu.index ? { index: previousMenu.index } : {}),
    smoothieIds: menuIds,
  };
  if (sourceMeta && menu.index && sourceMeta.index !== menu.index) throw new Error('live source does not match the saved Grove menu source');

  // When no recipe page works, the scraper is broken, not 22 drinks. Report it once
  // instead of flagging every saved recipe. Drinks without a recipe stay flagged.
  for (let i = 0; i < candidates.length; i++) await loadRecipe(candidates[i], menuIds[i]);
  const fetched = candidates.map((cand) => recipes.get(cand.productId));
  const recipeOutage = candidates.length >= 3 && fetched.every((x) => !complete(x.raw))
    ? mostCommon(fetched.map((x) => x.error?.message || 'no complete ingredient list returned'))
    : null;

  const report = { menu, recipeOutage, added: planned.added, duplicates: [], renamed: [], relaunches: planned.relaunches, returned: [], removed: [], prices: [], recipes: [], wording: [], review: [], ingredientReview: [] };
  const pendingIngredients = new Map();
  const imageWrites = [];
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const id = menuIds[i];
    const entry = archive.find((s) => s.id === id);
    if (!entry) throw new Error(`planned menu id is missing from archive: ${id}`);
    const before = original.find((s) => s.id === id);
    if (before && normName(before.name) !== normName(cand.name)) report.renamed.push({ name: before.name, listedAs: cand.name });
    if (before && !previousIds.has(id)) report.returned.push(entry.name);
    if (before && before.price !== cand.price) report.prices.push({ name: entry.name, before: before.price, after: cand.price });
    entry.price = cand.price;
    entry.lastSeen = now.toISOString().slice(0, 10);
    entry.productId = cand.productId;
    entry.productIds = unique([...(entry.productIds || []), cand.productId]);

    const reasons = [];
    const { raw, error: recipeError } = await loadRecipe(cand, id);
    if (complete(raw)) {
      const recipeSource = `https://erewhon.com/product/${cand.productId}/${id}`;
      if (!same(entry.ingredients || [], raw)) {
        const old = entry.ingredients || [];
        if (old.length) entry.recipeHistory = [...(entry.recipeHistory || []), { observedAt: entry.ingredientsCheckedAt || null, source: entry.ingredientsSource || null, ingredients: old }];
        entry.ingredients = raw;
        const wordingOnly = old.length === raw.length && old.every((label, index) =>
          ingredientLabelKey(label) === ingredientLabelKey(raw[index]));
        if (wordingOnly) report.wording.push(entry.name);
        else report.recipes.push({ name: entry.name, before: old, after: raw, source: recipeSource });
      }
      entry.ingredientsSource = recipeSource;
      if (!entry.sources.includes(recipeSource)) entry.sources.unshift(recipeSource);
      entry.ingredientsComplete = true;
      entry.ingredientsCheckedAt = now.toISOString();
    } else if (recipeOutage && entry.ingredients?.length) {
      reasons.push(...(entry.reviewReasons || []).filter(reasonFor('Recipe fetch failed:')));
    } else reasons.push(`Recipe fetch failed: ${recipeError?.message || 'no complete ingredient list returned'}`);

    const unresolved = (entry.ingredients || []).filter((ingredient) => !matchCanon(ingredient));
    for (const raw of unresolved) {
      const key = normalizeRaw(raw);
      if (!pendingIngredients.has(key)) pendingIngredients.set(key, { raw, suggestion: canon.find((c) => c.id === suggestCanon(raw)) || null, smoothies: [] });
      const pending = pendingIngredients.get(key);
      if (!pending.smoothies.includes(entry.name)) pending.smoothies.push(entry.name);
    }
    // Erewhon can list a drink before its photo exists. Save the drink without one
    // and retry on later refreshes. The site draws a cup until the photo arrives.
    if (!entry.image) {
      let image = { status: 'failed', reason: 'no image URL in the listing yet' };
      if (cand.imageUrl) {
        try { image = await fetchImageBytes(cand.imageUrl); } catch (error) { image = { status: 'failed', reason: error.message }; }
      }
      if (image.status === 'downloaded') {
        const path = `img/${id}.${image.extension}`;
        entry.image = path;
        imageWrites.push({ path, bytes: image.bytes });
      } else reasons.push(`Photo missing: ${image.reason}`);
    }

    syncReview(entry, reasons, unresolved);
    if (entry.needsReview) report.review.push({ name: entry.name, reasons: entry.reviewReasons || ['Editorial review needed'] });
  }
  report.duplicates = await checkDuplicates(planned.addedEntries, archive, { labelKey: ingredientLabelKey, apiKey: typesafeKey, previousMenuIds: previousMenu.smoothieIds || [], fetchImpl: fetchJudge });
  for (const { entry, candidates } of report.duplicates) {
    const reasons = candidates.filter((c) => c.flagged).map((c) => `Possible duplicate: ${c.drink.name}`);
    if (!reasons.length) continue;
    entry.reviewReasons = unique([...(entry.reviewReasons || []), ...reasons]);
    entry.needsReview = true;
    const listed = report.review.find((x) => x.name === entry.name);
    if (listed) listed.reasons = entry.reviewReasons;
    else report.review.push({ name: entry.name, reasons: entry.reviewReasons });
  }
  report.removed = (previousMenu.smoothieIds || []).filter((id) => !menuIds.includes(id)).map((id) => original.find((s) => s.id === id)?.name || id);
  report.ingredientReview = [...pendingIngredients.values()];
  const generated = renderData(archive, menu);
  const imageMap = new Map(imageWrites.map((item) => [item.path, item.bytes]));
  const health = healthCheck(repoRoot, { smoothies: archive, menu, dataJs: generated, readImage: (path) => imageMap.get(path) || (existsSync(resolve(repoRoot, path)) ? readFileSync(resolve(repoRoot, path)) : null) });
  if (!health.ok) throw new Error('HEALTH FAILED: ' + health.errors.join('; '));
  return { archive, menu, generated, prBody: makePrBody(report), imageWrites, report, health };
}

export async function runRefresh({ apply = false, commitFile = renameSync, ...options } = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO;
  const result = await planRefresh(options);
  if (!apply) return result;
  const scratch = resolve(repoRoot, '.refresh');
  mkdirSync(scratch, { recursive: true });
  const stage = await mkdtemp(resolve(scratch, 'stage-'));
  const backup = await mkdtemp(resolve(scratch, 'backup-'));
  const writes = [
    ['data/smoothies.json', JSON.stringify(result.archive, null, 2) + '\n'],
    ['data/menu.json', JSON.stringify(result.menu, null, 2) + '\n'],
    ['data.js', result.generated],
    ['pr-body.md', result.prBody],
    ...result.imageWrites.map((x) => [x.path, x.bytes]),
  ];
  try {
    for (const [relative, contents] of writes) {
      const path = resolve(stage, relative);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);
    }
    const touched = [];
    try {
      for (const [relative] of writes) {
        const target = resolve(repoRoot, relative);
        const saved = resolve(backup, relative);
        if (existsSync(target)) {
          mkdirSync(dirname(saved), { recursive: true });
          renameSync(target, saved);
        }
        touched.push(relative);
        mkdirSync(dirname(target), { recursive: true });
        commitFile(resolve(stage, relative), target, relative);
      }
    } catch (error) {
      for (const relative of touched.reverse()) {
        const target = resolve(repoRoot, relative);
        if (existsSync(target)) rmSync(target, { force: true });
        const saved = resolve(backup, relative);
        if (existsSync(saved)) renameSync(saved, target);
      }
      throw error;
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
    try { rmdirSync(scratch); } catch { /* another refresh may own it */ }
  }
  return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const apply = process.argv.includes('--apply');
    const result = await runRefresh({ apply });
    console.log(`live ${result.menu.smoothieIds.length} | ${apply ? 'APPLIED' : 'dry run'} | recipe changes ${result.report.recipes.length} | review ${result.report.review.length}`);
    for (const { name, reasons } of result.report.review) console.log(`  ${name}: ${reasons.join(' | ')}`);
    // The workflow keeps the PR in draft and ends the run red, so the catch-up tick retries.
    if (result.report.recipeOutage && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'recipe_outage=true\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
