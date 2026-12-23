import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseIngredients, fetchIngredients } from '../scripts/fetch-ingredients.mjs';
import { fetchLiveSmoothies } from '../scripts/fetch-live.mjs';
import { classify } from '../scripts/dedupe.mjs';
import { checkGuards } from '../scripts/guards.mjs';
import { runRefresh } from '../scripts/run.mjs';
import { planClassifications } from '../scripts/append.mjs';
import { fetchImage } from '../scripts/images.mjs';
import { withRetry, TransientError } from '../scripts/retry.mjs';

// The refresh reads this key by default. Tests must never call the real TypeSafe API.
delete process.env.TYPESAFE_API_KEY;

const sydney = 'INGREDIENTS MALK Organic Almond Milk, Banagua Organic Banana Water, Codeage Hair Vitamins, Ancient Nutrition Vanilla Bone Broth Protein, Erewhon Organic A2 Whey Protein, Organic Blueberries, Organic Acai, Organic Banana, Organic Almond Butter, Organic Tocotrienols, Organic Lucuma, Organic Maple, Organic Pitaya Whipped Cream, Organic Blue Spirulina Whipped Cream, Organic Vegan Coconut Bacon and Erewhon Organic Blueberry Muffin Crumbles. Contains: Milk, Eggs, Wheat, Almonds';

test('ingredient parser preserves long rows and nested commas', () => {
  const parsed = parseIngredients(sydney);
  assert.equal(parsed.length, 16);
  assert.equal(parsed.at(-1), 'Erewhon Organic Blueberry Muffin Crumbles');
  assert.deepEqual(parseIngredients('Ingredients: Coconut cream (coconut, water), Banana. Contains: Coconut'), ['Coconut cream (coconut, water)', 'Banana']);
  assert.deepEqual(parseIngredients('Ingredients: Banana, Milk\nALLERGENS Milk'), ['Banana', 'Milk']);
  assert.deepEqual(parseIngredients('Organic Almond Milk, GROW Organic Banana, Organic Strawberry Glaze, Contains: Almonds'), ['Organic Almond Milk', 'GROW Organic Banana', 'Organic Strawberry Glaze']);
  assert.deepEqual(parseIngredients('Coconut Water, Agent Nateur Marine Collagen, Organic Mango Glaze, Contains: Fish (Marine Collagen) (Cod, Pollock, Haddock),'), ['Coconut Water', 'Agent Nateur Marine Collagen', 'Organic Mango Glaze']);
  assert.deepEqual(parseIngredients('Ingredients: Banana, Contains Vitamins'), ['Banana', 'Contains Vitamins']);
  assert.deepEqual(parseIngredients('Ingredients: Protein Powder (Milk and Soy), Banana'), ['Protein Powder (Milk and Soy)', 'Banana']);
  assert.equal(parseIngredients('Ingredients: Apple (juice, Banana'), null);
});

// A stand-in for the product page since its Dec 2026 redesign. `api` is the page's own product
// call and `section` is the text under its Ingredients heading. The old tab panel is gone.
function productPage({ api = null, section = null, title = 'Erewhon' } = {}) {
  let onResponse = () => {};
  let open = false;
  const heading = {
    getAttribute: async () => { if (section === null) throw new Error('no such button'); return String(open); },
    click: async () => { open = true; },
    evaluate: async (fn) => fn({ nextElementSibling: open ? { innerText: section } : null }),
  };
  const page = {
    on: (_event, handler) => { onResponse = handler; },
    goto: async () => {
      if (api) onResponse({ url: () => 'https://ordersapi.example/v1/getproduct', status: () => api.status, json: async () => JSON.parse(api.body) });
    },
    getByRole: () => ({ first: () => heading }),
    getByText: () => ({ first: () => heading }),
    waitForTimeout: async () => {},
    title: async () => title,
    evaluate: async (fn) => {
      const previous = globalThis.document;
      globalThis.document = { querySelector: () => null };
      try { return fn(); } finally { globalThis.document = previous; }
    },
  };
  return { launch: async () => ({ newPage: async () => page, close: async () => {} }) };
}
const productBody = (ingredients, id = '1') => ({ status: 200, body: JSON.stringify({ product: { internal_product_id: id, ingredients } }) });

test('recipe scrape reads the product record the page loads', async () => {
  const chromium = productPage({ api: productBody('Malk Oat Milk, Organic Banana, Sea Salt. Contains: Oats') });
  assert.deepEqual(await fetchIngredients('1', 'one', { chromium }), ['Malk Oat Milk', 'Organic Banana', 'Sea Salt']);
});

test('recipe scrape falls back to the closed Ingredients section', async () => {
  const section = 'Malk Oat Milk, Organic Banana';
  for (const api of [productBody(''), productBody('Wrong Drink, Other Milk', '2'), { status: 200, body: 'not json' }]) {
    assert.deepEqual(await fetchIngredients('1', 'one', { chromium: productPage({ api, section }) }), ['Malk Oat Milk', 'Organic Banana']);
  }
});

test('recipe scrape says why it found nothing', async () => {
  const scrape = (page) => fetchIngredients('1', 'one', { chromium: productPage(page) });
  await assert.rejects(scrape({ api: { status: 403, body: '{}' } }), /product API returned HTTP 403/);
  await assert.rejects(scrape({ title: 'Access denied' }), /never called .* product API \(page title: Access denied\)/);
  await assert.rejects(scrape({ api: productBody('') }), /neither the product API nor the page listed any ingredients/);
});

test('ingredient parser preserves complete products containing and', () => {
  for (const product of ['JS Health Greens and Collagen', 'Heart and Soil Beef Organs']) {
    assert.deepEqual(parseIngredients(`Ingredients: Banana, ${product}.`), ['Banana', product]);
    assert.deepEqual(parseIngredients(`Ingredients: Milk, Banana and ${product}.`), ['Milk', 'Banana', product]);
  }
  assert.deepEqual(parseIngredients('Ingredients: Milk, Collagen and Banana.'), ['Milk', 'Collagen', 'Banana']);
  assert.deepEqual(parseIngredients('Ingredients: Banana, Future Greens and Collagen.'), ['Banana', 'Future Greens and Collagen']);
  assert.deepEqual(parseIngredients('Ingredients: Banana, Protein Powder (Milk and Soy).'), ['Banana', 'Protein Powder (Milk and Soy)']);
});

test('ambiguous product conjunctions survive the scrape and refresh for review', async (t) => {
  const root = await fixtureRepo(t);
  const result = await runRefresh({
    repoRoot: root,
    liveHits: [hit],
    fetchRecipe: async (_productId, _slug, options) => parseIngredients('Ingredients: Banana, Future Greens and Collagen.', options),
  });
  assert.deepEqual(result.archive[0].ingredients, ['Banana', 'Future Greens and Collagen']);
  assert.equal(result.archive[0].needsReview, true);
  assert.equal(result.report.ingredientReview[0].raw, 'Future Greens and Collagen');
});

test('Algolia fetch follows every page and rejects incomplete pagination', async () => {
  const pages = [[{ objectID: '1', Department: 'Tonic', Category: 'Smoothies' }], [{ objectID: '2', Department: 'Tonic', Category: 'Smoothies' }]];
  const fetchImpl = async (_url, init) => {
    const page = Number(new URLSearchParams(JSON.parse(init.body).params).get('page'));
    return { ok: true, json: async () => ({ hits: pages[page], nbPages: 2, nbHits: 2, page }) };
  };
  const hits = await fetchLiveSmoothies({ fetchImpl, appId: 'a', apiKey: 'k', hitsPerPage: 1 });
  assert.deepEqual(hits.map((x) => x.objectID), ['1', '2']);
  await assert.rejects(fetchLiveSmoothies({ fetchImpl: async () => ({ ok: true, json: async () => ({ hits: pages[0], nbPages: 2, nbHits: 2, page: 1 }) }), appId: 'a', apiKey: 'k' }), /pagination metadata/);
});

test('classification supports returns and product id reuse without duplicate archive ids', () => {
  const archive = [{ id: 'old', productId: '9', name: 'Old Smoothie' }, { id: 'returning', productId: '4', name: 'Returning Smoothie', status: 'discontinued' }];
  assert.equal(classify({ productId: '4', name: 'Returning Smoothie' }, archive).matchId, 'returning');
  assert.equal(classify({ productId: '9', name: 'New Edition' }, archive).action, 'relaunch');
  const copy = structuredClone(archive);
  planClassifications(copy, [{ productId: '9', name: 'New Edition', price: '$10', brand: '', imageUrl: '' }], [{ action: 'relaunch', reusedFrom: 'old' }], { now: new Date('2026-09-05T00:00:00Z') });
  assert.deepEqual(copy.find((x) => x.id === 'old').productIds, ['9']);
  assert.equal(copy.find((x) => x.id === 'old').productId, '');
  assert.equal(copy.find((x) => x.id === 'new-edition').productId, '9');
});

test('guard compares suspicious removals to the previous snapshot', () => {
  const previousMenu = { smoothieIds: Array.from({ length: 20 }, (_, i) => `old-${i}`) };
  const candidates = Array.from({ length: 12 }, (_, i) => ({ productId: String(i), name: `Drink ${i}`, price: '$10', source: {} }));
  const classifications = candidates.map((_, i) => ({ action: 'still-live', matchId: `old-${i}` }));
  assert.match(checkGuards(candidates, classifications, { previousMenu }).errors.join('\n'), /removals/);
});

async function fixtureRepo(t) {
  const root = await mkdtemp(resolve(tmpdir(), 'erewhon-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(resolve(root, 'data'));
  await mkdir(resolve(root, 'img'));
  const smoothie = { id: 'one', productId: '1', productIds: ['1'], image: 'img/one.jpg', name: 'One Smoothie', status: 'permanent', lastSeen: '2026-01-01', price: '$10', ingredients: ['Banana'], ingredientsComplete: true, sources: ['https://example.test/1'] };
  await writeFile(resolve(root, 'data/smoothies.json'), JSON.stringify([smoothie]));
  await writeFile(resolve(root, 'data/menu.json'), JSON.stringify({ checkedAt: '2026-01-01', source: 'https://erewhon.com/shop', scope: 'Grove online tonic bar menu', index: 'GROVE_SEARCH_INDEX', smoothieIds: ['one'] }));
  await writeFile(resolve(root, 'ingredients.js'), await readFile(new URL('../ingredients.js', import.meta.url)));
  await writeFile(resolve(root, 'data/ingredient-labels.js'), await readFile(new URL('../data/ingredient-labels.js', import.meta.url)));
  await writeFile(resolve(root, 'img/one.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2100)]));
  await writeFile(resolve(root, 'data.js'), 'old');
  return root;
}

const hit = { objectID: '1', ProductName: 'One Smoothie', DisplayPrice: '12.00', Department: 'Tonic', Category: 'Smoothies', SubCategory: 'House' };

test('dry run writes nothing while planning price and recipe changes', async (t) => {
  const root = await fixtureRepo(t);
  const before = await readFile(resolve(root, 'data/smoothies.json'), 'utf8');
  const canonBefore = await readFile(resolve(root, 'ingredients.js'), 'utf8');
  const result = await runRefresh({ repoRoot: root, liveHits: [hit], now: new Date('2026-09-05T00:00:00Z'), fetchRecipe: async () => ['Banana', 'Unknown Dust'] });
  assert.equal((await readFile(resolve(root, 'data/smoothies.json'), 'utf8')), before);
  assert.equal(await readFile(resolve(root, 'ingredients.js'), 'utf8'), canonBefore);
  assert.equal(result.report.prices.length, 1);
  assert.equal(result.report.recipes.length, 1);
  assert.match(result.prBody, /Unknown Dust: no suggested profile/);
  assert.equal(result.prBody.includes('Unresolved ingredient: Unknown Dust'), false, 'do not repeat the mapping review list');
});

test('refresh requires a persistent reviewed mapping even when regexes suggest a profile', async (t) => {
  const root = await fixtureRepo(t);
  const policyPath = resolve(root, 'data/ingredient-labels.js');
  const policyBefore = await readFile(policyPath, 'utf8');
  const canonBefore = await readFile(resolve(root, 'ingredients.js'), 'utf8');
  const options = { apply: true, repoRoot: root, liveHits: [hit], fetchRecipe: async () => ['Banana', 'Mango Juice', 'New Brand Vanilla Collagen'] };
  const first = await runRefresh(options);
  assert.equal(first.archive[0].needsReview, true);
  assert.deepEqual(first.archive[0].ingredients, ['Banana', 'Mango Juice', 'New Brand Vanilla Collagen']);
  assert.deepEqual(first.report.ingredientReview.map((x) => x.suggestion?.id), ['mango', 'collagen']);
  assert.match(first.prBody, /Suggested matches are not approvals/);
  assert.match(first.prBody, /Mango Juice: suggested Mango/);
  assert.equal(await readFile(policyPath, 'utf8'), policyBefore);
  assert.equal(await readFile(resolve(root, 'ingredients.js'), 'utf8'), canonBefore);
  const again = await runRefresh(options);
  assert.equal(again.archive[0].needsReview, true, 'saving the source label is not ingredient approval');
  assert.equal(again.report.ingredientReview.length, 2);

  // An explicit editorial decision can reuse Collagen without creating a profile.
  await writeFile(policyPath, policyBefore + '\nwindow.REVIEWED_INGREDIENTS["new brand vanilla collagen"] = "collagen";\n');
  const reviewed = await runRefresh({ ...options, fetchRecipe: async () => ['Banana', 'New Brand Vanilla Collagen'] });
  assert.equal(reviewed.archive[0].needsReview, false);
  assert.deepEqual(reviewed.report.ingredientReview, []);
  assert.equal(await readFile(resolve(root, 'ingredients.js'), 'utf8'), canonBefore);
});

test('refresh reuses the accepted taxonomy for named mixes without adding profiles', async (t) => {
  const root = await fixtureRepo(t);
  const labels = ['Banana', 'Copina Co. Vanilla Plant-based Collagen Boost', 'Thorne Collagen Plus Passionberry', 'Codeage Hair Vitamins', 'B. Powered Superfood Honey'];
  const result = await runRefresh({ repoRoot: root, liveHits: [hit], fetchRecipe: async () => labels });
  assert.equal(result.archive[0].needsReview, false);
  assert.deepEqual(result.report.ingredientReview, []);
  assert.deepEqual(result.archive[0].ingredients, labels);
});

test('apply retries a failed recipe without erasing it', async (t) => {
  const root = await fixtureRepo(t);
  await runRefresh({ apply: true, repoRoot: root, liveHits: [hit], now: new Date('2026-09-05T00:00:00Z'), fetchRecipe: async () => null });
  const row = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'))[0];
  assert.deepEqual(row.ingredients, ['Banana']);
  assert.match(row.reviewReasons.join('\n'), /Recipe fetch failed/);
  await runRefresh({ apply: true, repoRoot: root, liveHits: [hit], now: new Date('2026-09-06T00:00:00Z'), fetchRecipe: async () => ['Banana', 'Milk'] });
  const retried = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'))[0];
  assert.deepEqual(retried.reviewReasons, []);
  assert.equal(retried.needsReview, false);
});

test('a recipe outage is reported once and keeps saved recipes unflagged', async (t) => {
  const root = await fixtureRepo(t);
  const hits = [hit, { ...hit, objectID: '2', ProductName: 'Two Smoothie' }, { ...hit, objectID: '3', ProductName: 'Three Smoothie' }];
  const reason = "Erewhon's product API returned HTTP 403";
  const result = await runRefresh({ repoRoot: root, liveHits: hits, fetchRecipe: async () => { throw new Error(reason); }, fetchImageBytes: async () => ({ status: 'failed', reason: 'http 503' }) });
  const saved = result.archive.find((s) => s.id === 'one');
  assert.deepEqual(saved.ingredients, ['Banana']);
  assert.equal(saved.needsReview, false);
  assert.equal(result.report.recipeOutage, reason, 'the workflow keeps the PR in draft and ends red on this');
  assert.ok(result.prBody.includes(`Recipe check failed for every drink:\n- Reason: ${reason}.`));
  assert.equal(result.prBody.includes('One Smoothie: Recipe fetch failed'), false);
  const added = result.archive.find((s) => s.name === 'Two Smoothie');
  assert.ok(added.reviewReasons.includes(`Recipe fetch failed: ${reason}`), 'a new drink has no recipe to keep');
});

test('hard guard failure leaves every tracked artifact unchanged', async (t) => {
  const root = await fixtureRepo(t);
  const paths = ['data/smoothies.json', 'data/menu.json', 'data.js'];
  const before = await Promise.all(paths.map((p) => readFile(resolve(root, p), 'utf8')));
  await assert.rejects(runRefresh({ apply: true, repoRoot: root, liveHits: [], fetchRecipe: async () => [] }), /GUARDS FAILED/);
  assert.deepEqual(await Promise.all(paths.map((p) => readFile(resolve(root, p), 'utf8'))), before);
});

test('apply rolls back tracked files if a staged replacement fails', async (t) => {
  const root = await fixtureRepo(t);
  const paths = ['data/smoothies.json', 'data/menu.json', 'data.js'];
  const before = await Promise.all(paths.map((p) => readFile(resolve(root, p), 'utf8')));
  const { renameSync } = await import('node:fs');
  await assert.rejects(runRefresh({
    apply: true,
    repoRoot: root,
    liveHits: [hit],
    fetchRecipe: async () => ['Banana', 'Milk'],
    commitFile(source, target, relative) {
      if (relative === 'data/menu.json') throw new Error('injected replacement failure');
      renameSync(source, target);
    },
  }), /injected replacement failure/);
  assert.deepEqual(await Promise.all(paths.map((p) => readFile(resolve(root, p), 'utf8'))), before);
});

test('candidate missing a product id fails before writes', async (t) => {
  const root = await fixtureRepo(t);
  await assert.rejects(runRefresh({ apply: true, repoRoot: root, liveHits: [{ ...hit, objectID: undefined }], fetchRecipe: async () => [] }), /incomplete source shape/);
});

test('menu snapshot records removal and later return without changing historical status', async (t) => {
  const root = await fixtureRepo(t);
  const second = { id: 'two', productId: '2', productIds: ['2'], image: 'img/two.jpg', name: 'Two Smoothie', status: 'discontinued', lastSeen: '2025-01-01', price: '$10', ingredients: ['Banana', 'Milk'], ingredientsComplete: true, sources: ['https://example.test/2'] };
  const rows = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  rows.push(second);
  await writeFile(resolve(root, 'data/smoothies.json'), JSON.stringify(rows));
  await writeFile(resolve(root, 'img/two.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2100)]));
  const removed = await runRefresh({ repoRoot: root, liveHits: [hit], fetchRecipe: async () => ['Banana', 'Milk'] });
  assert.deepEqual(removed.menu.smoothieIds, ['one']);
  const returnedHit = { ...hit, objectID: '2', ProductName: 'Two Smoothie' };
  const returned = await runRefresh({ repoRoot: root, liveHits: [hit, returnedHit], fetchRecipe: async () => ['Banana', 'Milk'] });
  assert.equal(returned.report.returned[0], 'Two Smoothie');
  assert.equal(returned.archive.find((x) => x.id === 'two').status, 'discontinued');
});

test('live panels preserve products and discard only top-level allergen notices', async () => {
  const fixtures = JSON.parse(await readFile(new URL('./fixtures/ingredient-panels.json', import.meta.url)));
  const { loadArchiveIngredients } = await import('../scripts/enrich.mjs');
  const { matchCanon } = loadArchiveIngredients();
  const counts = { 'post-workout-smoothie': 7, 'easy-tiger-smoothie-by-megan-moroney': 15, 'mint-chip-energizer': 12, 'sacred-water-by-jolie': 8 };
  for (const f of fixtures) {
    const parsed = parseIngredients(f.panel);
    assert.equal(parsed?.length, counts[f.id], f.id);
    assert.deepEqual(parsed.filter(raw => !matchCanon(raw)), [], f.id);
    assert.ok(parsed.every(raw => !/contains:|advisory/i.test(raw)), f.id);
  }
  assert.deepEqual(parseIngredients('Banana, Protein blend (contains: milk, soy), Dates Contains: Milk'), ['Banana', 'Protein blend (contains: milk, soy)', 'Dates']);
  assert.deepEqual(parseIngredients('Banana, Protein blend (Milk. Contains soy), Dates'), ['Banana', 'Protein blend (Milk. Contains soy)', 'Dates']);
  assert.deepEqual(parseIngredients('Banana, Contains Vitamins'), ['Banana', 'Contains Vitamins']);
  assert.equal(parseIngredients('Banana, Protein (contains: milk, Dates'), null);
});

test('wording-only changes retain source history without a full recipe alert', async (t) => {
  const root = await fixtureRepo(t);
  const options = { apply: true, repoRoot: root, liveHits: [hit], fetchRecipe: async () => ['Organic Banana', 'Milk'] };
  await runRefresh({ ...options, fetchRecipe: async () => ['Banana', 'Milk'] });
  const wording = await runRefresh(options);
  assert.deepEqual(wording.report.recipes, []);
  assert.deepEqual(wording.report.wording, ['One Smoothie']);
  assert.deepEqual(wording.archive[0].ingredients, ['Organic Banana', 'Milk']);
  assert.ok(wording.archive[0].recipeHistory.some(h => h.ingredients[0] === 'Banana'));
  const repeated = await runRefresh(options);
  assert.deepEqual(repeated.report.wording, []);
  assert.deepEqual(repeated.report.ingredientReview, []);
  assert.equal(repeated.archive[0].needsReview, false);
  const material = await runRefresh({ ...options, fetchRecipe: async () => ['Banana Water', 'Milk'] });
  assert.equal(material.report.recipes.length, 1);
  assert.equal(material.report.wording.length, 0);
});

test('Post Workout refresh clears resolved flags and preserves editorial decisions', async (t) => {
  const root = await fixtureRepo(t);
  const file = resolve(root, 'data/smoothies.json');
  const rows = JSON.parse(await readFile(file, 'utf8'));
  rows[0].needsReview = true;
  rows[0].reviewReasons = ['Recipe fetch failed: no complete ingredient list returned', 'Unresolved ingredient: GROW Organic Banana', 'Check collaborator attribution'];
  await writeFile(file, JSON.stringify(rows));
  const fixtures = JSON.parse(await readFile(new URL('./fixtures/ingredient-panels.json', import.meta.url)));
  const panel = fixtures.find(row => row.id === 'post-workout-smoothie').panel;
  const result = await runRefresh({ apply: true, repoRoot: root, liveHits: [hit], fetchRecipe: async (_, _id, options) => parseIngredients(panel, options) });
  assert.equal(result.archive[0].ingredients.length, 7);
  assert.deepEqual(result.report.ingredientReview, []);
  assert.deepEqual(result.archive[0].reviewReasons, ['Check collaborator attribution']);
  assert.equal(result.archive[0].needsReview, true);
  assert.deepEqual(result.archive[0].recipeHistory[0].ingredients, ['Banana']);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8'))[0].ingredients, result.archive[0].ingredients);
});

const newHit = { objectID: '2', ProductName: 'Two Smoothie', DisplayPrice: '14.00', Department: 'Tonic', Category: 'Smoothies', SubCategory: 'House', ImageFileName: '' };
const jpgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2100)]);

test('new drink listed before its photo is saved without one and gets the photo later', async (t) => {
  const root = await fixtureRepo(t);
  const options = { apply: true, repoRoot: root, fetchRecipe: async () => ['Banana', 'Milk'] };
  await runRefresh({ ...options, liveHits: [hit, newHit], fetchImageBytes: async () => assert.fail('no photo URL to fetch') });
  const saved = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8')).find((s) => s.id === 'two-smoothie');
  assert.equal(saved.image, '');
  assert.equal(saved.needsReview, true);
  assert.match(saved.reviewReasons.join('\n'), /Photo missing: no image URL/);

  const withPhoto = { ...newHit, ImageFileName: 'https://example.test/2.jpg' };
  const later = await runRefresh({ ...options, liveHits: [hit, withPhoto], fetchImageBytes: async () => ({ status: 'downloaded', bytes: jpgBytes, extension: 'jpg' }) });
  const row = later.archive.find((s) => s.id === 'two-smoothie');
  assert.equal(row.image, 'img/two-smoothie.jpg');
  assert.deepEqual(await readFile(resolve(root, 'img/two-smoothie.jpg')), jpgBytes);
  assert.equal(row.reviewReasons.some((r) => r.startsWith('Photo missing:')), false);
  assert.match(later.prBody, /Two Smoothie/);
});

test('failed photo download flags the drink instead of stopping the refresh', async (t) => {
  const root = await fixtureRepo(t);
  const withPhoto = { ...newHit, ImageFileName: 'https://example.test/2.jpg' };
  const result = await runRefresh({ apply: true, repoRoot: root, liveHits: [hit, withPhoto], fetchRecipe: async () => ['Banana', 'Milk'], fetchImageBytes: async () => ({ status: 'failed', reason: 'http 503' }) });
  const row = result.archive.find((s) => s.id === 'two-smoothie');
  assert.equal(row.image, '');
  assert.match(row.reviewReasons.join('\n'), /Photo missing: http 503/);
  assert.match(result.prBody, /Two Smoothie: Photo missing: http 503/);
});

const noWait = { delayMs: 0 };

test('retry repeats only transient failures and gives up after the limit', async () => {
  let calls = 0;
  assert.equal(await withRetry(async () => { if (++calls < 3) throw new TransientError('blip'); return 'ok'; }, noWait), 'ok');
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new Error('bad data'); }, noWait), /bad data/);
  assert.equal(calls, 1, 'bad data is not retried');
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new TypeError('fetch failed'); }, noWait), /fetch failed/);
  assert.equal(calls, 3, 'network errors are retried up to the limit');
});

test('Algolia fetch retries server errors but not a rejected key', async () => {
  let calls = 0;
  const flaky = async () => (++calls === 1 ? { ok: false, status: 503 } : { ok: true, status: 200, json: async () => ({ hits: [{ objectID: '1', Department: 'Tonic', Category: 'Smoothies' }], nbPages: 1, nbHits: 1, page: 0 }) });
  const hits = await fetchLiveSmoothies({ fetchImpl: flaky, appId: 'a', apiKey: 'k', retry: noWait });
  assert.deepEqual(hits.map((x) => x.objectID), ['1']);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(fetchLiveSmoothies({ fetchImpl: async () => { calls++; return { ok: false, status: 403 }; }, appId: 'a', apiKey: 'k', retry: noWait }), /403/);
  assert.equal(calls, 1);
});

test('photo download retries server errors and reports network failures', async () => {
  let calls = 0;
  const ok = { ok: true, status: 200, headers: new Map([['content-type', 'image/jpeg']]), arrayBuffer: async () => jpgBytes };
  const image = await fetchImage('https://example.test/2.jpg', { fetchImpl: async () => (++calls < 3 ? { ok: false, status: 502 } : ok), retry: noWait });
  assert.equal(image.status, 'downloaded');
  assert.equal(calls, 3);
  const down = await fetchImage('https://example.test/2.jpg', { fetchImpl: async () => { throw new TypeError('fetch failed'); }, retry: noWait });
  assert.deepEqual(down, { status: 'failed', reason: 'fetch failed' });
});

test('recipe scrape gets a second attempt before the drink is flagged', async (t) => {
  const root = await fixtureRepo(t);
  let calls = 0;
  const result = await runRefresh({ repoRoot: root, liveHits: [hit], fetchRecipe: async () => { if (++calls === 1) throw new Error('timeout'); return ['Banana', 'Milk']; } });
  assert.equal(calls, 2);
  assert.deepEqual(result.archive[0].reviewReasons, []);
});

async function reusedListingRepo(t) {
  const root = await fixtureRepo(t);
  const rows = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  rows[0].ingredients = ['Banana', 'Milk'];
  await writeFile(resolve(root, 'data/smoothies.json'), JSON.stringify(rows));
  return root;
}

test('a renamed listing with the same recipe stays one drink', async (t) => {
  const root = await reusedListingRepo(t);
  let calls = 0;
  const result = await runRefresh({ apply: true, repoRoot: root, liveHits: [{ ...hit, ProductName: 'Uno Smoothie' }], fetchRecipe: async () => { calls++; return ['Organic Banana', 'Milk']; } });
  assert.equal(calls, 1, 'the recipe is fetched once per listing');
  assert.deepEqual(result.archive.map((s) => s.id), ['one']);
  assert.deepEqual(result.menu.smoothieIds, ['one']);
  assert.equal(result.archive[0].productId, '1');
  assert.equal(result.archive[0].name, 'Uno Smoothie');
  assert.deepEqual(result.archive[0].formerNames, ['One Smoothie']);
  assert.match(result.prBody, /One Smoothie is now listed as Uno Smoothie/);
  assert.doesNotMatch(result.prBody, /New archive entries/);
});

test('a reused listing with a changed recipe is a new edition called out in the report', async (t) => {
  const root = await reusedListingRepo(t);
  const result = await runRefresh({ repoRoot: root, liveHits: [{ ...hit, ProductName: 'Uno Smoothie' }], fetchRecipe: async () => ['Mango', 'Milk'] });
  assert.deepEqual(result.archive.map((s) => s.id), ['one', 'uno-smoothie']);
  assert.equal(result.archive[0].productId, '');
  assert.match(result.prBody, /Uno Smoothie took over the listing of One Smoothie/);
});

// Two collaborations can share a base name. Each one is its own drink.
async function glowRepo(t) {
  const root = await fixtureRepo(t);
  const [one] = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  await writeFile(resolve(root, 'data/smoothies.json'), JSON.stringify([{ ...one, name: 'Glow Smoothie by Ann', collaborator: 'Ann' }]));
  return root;
}
const glow = (pid, maker) => ({ ...hit, objectID: pid, ProductName: `Glow Smoothie by ${maker}`, DisplayPrice: '25.00' });

test('a second collaboration with the same base name is a new drink and the first stays unchanged', async (t) => {
  const root = await glowRepo(t);
  const [ann] = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  const result = await runRefresh({ repoRoot: root, liveHits: [glow('2', 'Bob')], fetchRecipe: async () => ['Mango', 'Milk'] });
  assert.deepEqual(result.archive.map((s) => s.id), ['one', 'glow-smoothie-by-bob']);
  assert.deepEqual(result.archive[0], ann);
  assert.deepEqual(result.menu.smoothieIds, ['glow-smoothie-by-bob']);
  assert.match(result.prBody, /New archive entries:\n- Glow Smoothie by Bob/);
  assert.match(result.prBody, /No longer on the current Grove menu:\n- Glow Smoothie by Ann/);
});

test('a second collaboration on the first one\'s listing is still a new drink, even with the same recipe', async (t) => {
  const root = await glowRepo(t);
  const [ann] = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  const result = await runRefresh({ repoRoot: root, liveHits: [glow('1', 'Bob')], fetchRecipe: async () => ann.ingredients.concat('Milk') });
  assert.deepEqual(result.archive.map((s) => s.id), ['one', 'glow-smoothie-by-bob']);
  assert.deepEqual(result.archive[0], { ...ann, productId: '' }, 'only the listing id moves to the new drink');
  assert.match(result.prBody, /Glow Smoothie by Bob took over the listing of Glow Smoothie by Ann\. The name credits someone else/);
  const same = await runRefresh({ repoRoot: root, liveHits: [glow('1', 'Bob')], fetchRecipe: async () => ann.ingredients });
  assert.equal(same.archive[0].price, ann.price);
});

test('two collaborations with one base name can be on the menu together', async (t) => {
  const root = await glowRepo(t);
  const result = await runRefresh({ repoRoot: root, liveHits: [glow('1', 'Ann'), glow('2', 'Bob')], fetchRecipe: async (pid) => (pid === '1' ? ['Banana', 'Milk'] : ['Mango', 'Milk']) });
  assert.deepEqual(result.menu.smoothieIds, ['one', 'glow-smoothie-by-bob']);
});

test('the same collaborator written another way is still the same drink', () => {
  const drink = { id: 'a', productId: '1', name: 'Glow Smoothie by Ann Lee', collaborator: 'Ann Lee × Acme Labs' };
  for (const name of ['Glow Smoothie', 'Glow Smoothie by Ann Lee', 'Glow Smoothie By ANN LEE', 'Glow by Ann', 'Glow Smoothie by Acme Labs']) {
    assert.equal(classify({ productId: '1', name }, [drink]).action, 'still-live', name);
    assert.equal(classify({ productId: '2', name }, [drink]).matchId, 'a', name);
  }
  // The archive can credit a collaborator its drink name leaves out.
  const unnamed = { id: 'm', productId: '3', name: 'Vanilla Matcha Smoothie', collaborator: 'Lori Harvey' };
  assert.equal(classify({ productId: '4', name: 'Vanilla Matcha Smoothie by Lori Harvey' }, [unnamed]).matchId, 'm');
  assert.equal(classify({ productId: '4', name: 'Vanilla Matcha Smoothie by Bob' }, [unnamed]).action, 'new');
});

test('every archived drink still matches itself by name', async () => {
  const archive = JSON.parse(await readFile(new URL('../data/smoothies.json', import.meta.url), 'utf8'));
  for (const s of archive) assert.equal(classify({ productId: 'unseen', name: s.name }, archive).matchId, s.id, s.name);
});

const twoHit = { ...newHit, ImageFileName: 'https://example.test/2.jpg' };
const photo = async () => ({ status: 'downloaded', bytes: jpgBytes, extension: 'jpg' });
const recipesByListing = (byPid) => async (pid) => byPid[pid];
const jevReply = (value) => async (_url, init) => ({ ok: true, status: 200, json: async () => ({ answers: Object.fromEntries(Object.keys(JSON.parse(init.body).questions).map((k) => [k, { type: 'noul', noul: value }])) }) });

test('a new drink close to an archived one is rated by Jev and flagged when likely the same', async (t) => {
  const root = await fixtureRepo(t);
  let request = null;
  const judge = async (url, init) => { request = { url, init, body: JSON.parse(init.body) }; return jevReply(0.83)(url, init); };
  const result = await runRefresh({ repoRoot: root, liveHits: [hit, twoHit], fetchImageBytes: photo, fetchRecipe: recipesByListing({ 1: ['Banana', 'Milk', 'Dates'], 2: ['Banana', 'Milk'] }), typesafeKey: 'test-key', fetchJudge: judge });
  assert.equal(request.url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(request.init.headers.Authorization, 'Bearer test-key');
  assert.equal(request.body.model, 'jev-latest');
  assert.equal(request.body.state.new_listing.name, 'Two Smoothie');
  assert.equal(request.body.questions.same_0.instructions.archived_drink.name, 'One Smoothie');
  assert.equal(request.body.questions.same_0.instructions.archived_drink.onPreviousMenu, true);
  const row = result.archive.find((s) => s.id === 'two-smoothie');
  assert.ok(row.reviewReasons.includes('Possible duplicate: One Smoothie'));
  assert.match(result.prBody, /One Smoothie shares 2 of the 3 ingredients across both recipes\. Jev rates it likely the same drink \(83%\)\./);
});

test('a drink Jev rates as different is listed but not flagged', async (t) => {
  const root = await fixtureRepo(t);
  const result = await runRefresh({ repoRoot: root, liveHits: [hit, twoHit], fetchImageBytes: photo, fetchRecipe: recipesByListing({ 1: ['Banana', 'Milk', 'Dates'], 2: ['Banana', 'Milk'] }), typesafeKey: 'test-key', fetchJudge: jevReply(0.2) });
  const row = result.archive.find((s) => s.id === 'two-smoothie');
  assert.equal(row.reviewReasons.some((r) => r.startsWith('Possible duplicate:')), false);
  assert.match(result.prBody, /Jev rates it likely a different drink \(20%\)/);
});

test('an identical recipe is flagged even when Jev rates it different', async (t) => {
  const root = await fixtureRepo(t);
  const result = await runRefresh({ repoRoot: root, liveHits: [hit, twoHit], fetchImageBytes: photo, fetchRecipe: async () => ['Banana', 'Milk'], typesafeKey: 'test-key', fetchJudge: jevReply(0.2) });
  assert.ok(result.archive.find((s) => s.id === 'two-smoothie').reviewReasons.includes('Possible duplicate: One Smoothie'));
});

test('a failed or missing Jev check flags every match without stopping the refresh', async (t) => {
  const root = await fixtureRepo(t);
  const options = { repoRoot: root, liveHits: [hit, twoHit], fetchImageBytes: photo, fetchRecipe: recipesByListing({ 1: ['Banana', 'Milk', 'Dates'], 2: ['Banana', 'Milk'] }) };
  const failed = await runRefresh({ ...options, typesafeKey: 'test-key', fetchJudge: async () => ({ ok: false, status: 401 }) });
  assert.ok(failed.archive.find((s) => s.id === 'two-smoothie').reviewReasons.includes('Possible duplicate: One Smoothie'));
  assert.match(failed.prBody, /Jev check unavailable: TypeSafe returned 401/);
  const missing = await runRefresh({ ...options, typesafeKey: '', fetchJudge: async () => assert.fail('no key, no call') });
  assert.match(missing.prBody, /Jev check unavailable: no TypeSafe key configured/);
});

test('a failing Algolia page is tried three times, not once per pagination restart', async () => {
  let calls = 0;
  await assert.rejects(fetchLiveSmoothies({ fetchImpl: async () => { calls++; return { ok: false, status: 503 }; }, appId: 'a', apiKey: 'k', retry: noWait }), /503/);
  assert.equal(calls, 3);
});

test('a reused listing whose recipe cannot be fetched is saved separately but flagged', async (t) => {
  const root = await reusedListingRepo(t);
  const result = await runRefresh({ repoRoot: root, liveHits: [{ ...hit, ProductName: 'Uno Smoothie' }], fetchRecipe: async () => null });
  const row = result.archive.find((s) => s.id === 'uno-smoothie');
  assert.ok(row.reviewReasons.includes('Possible duplicate: One Smoothie'));
  assert.match(result.prBody, /The recipe could not be compared, so it is saved as a new drink and flagged/);
});

test('a name changed back is not also kept as a former name', async (t) => {
  const root = await reusedListingRepo(t);
  const rows = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  Object.assign(rows[0], { name: 'Uno Smoothie', formerNames: ['One Smoothie'] });
  await writeFile(resolve(root, 'data/smoothies.json'), JSON.stringify(rows));
  const result = await runRefresh({ repoRoot: root, liveHits: [hit], fetchRecipe: async () => ['Banana', 'Milk'] });
  assert.equal(result.archive[0].name, 'One Smoothie');
  assert.deepEqual(result.archive[0].formerNames, ['Uno Smoothie']);
});

test('a duplicate flag from an earlier refresh stays visible in later reports', async (t) => {
  const root = await fixtureRepo(t);
  const options = { apply: true, repoRoot: root, liveHits: [hit, twoHit], fetchImageBytes: photo, fetchRecipe: async () => ['Banana', 'Milk'] };
  await runRefresh(options);
  const later = await runRefresh(options);
  assert.match(later.prBody, /Other review needed:[\s\S]*Two Smoothie: Possible duplicate: One Smoothie/);
});

test('health warns when a reviewed drink keeps the placeholder color', async () => {
  const { healthCheck } = await import('../scripts/health.mjs');
  const root = resolve(import.meta.dirname, '..');
  const smoothies = JSON.parse(await readFile(resolve(root, 'data/smoothies.json'), 'utf8'));
  const reviewed = smoothies.find((s) => !s.needsReview);
  const placeholderWarn = (rows) => healthCheck(root, { smoothies: rows }).warns.filter((w) => w.includes('placeholder color'));
  assert.equal(placeholderWarn(smoothies).length, 0);
  const stale = smoothies.map((s) => (s === reviewed ? { ...s, color: '#E7DFCF' } : s));
  assert.deepEqual(placeholderWarn(stale), [`${reviewed.id} is reviewed but still has the placeholder color`]);
  // A new drink still waiting for review keeps the placeholder without a warning.
  const fresh = smoothies.map((s) => (s === reviewed ? { ...s, color: '#E7DFCF', needsReview: true, reviewReasons: ['New archive entry needs editorial review'] } : s));
  assert.equal(placeholderWarn(fresh).length, 0);
});
