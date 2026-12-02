// Phase 4a: fetch a new drink's ingredient list from its PUBLIC product page.
// The page is client-side rendered, so we render it as a normal visitor with a
// headless browser, click the INGREDIENTS tab, and read the list. Returns an array
// of raw ingredient strings (as the archive stores them). On failure it throws an
// error that says why, and the refresh records that reason for review.
//
// Playwright is installed in the GitHub Actions runner, not committed to the repo,
// so the static site and its Vercel deploy are untouched. Locally, if Playwright is
// not installed the fetch fails and the drink lands flagged for review.

import { loadArchiveIngredients } from './enrich.mjs';

const { matchCanon } = loadArchiveIngredients();
const cleanLabel = (value) => value.trim().replace(/^(?:and|topped with)\s+/i, '').replace(/[.\s]+$/, '').trim();

export function parseIngredients(block, { matchIngredient = matchCanon } = {}) {
  if (!block) return null;
  let s = String(block).trim();
  if (/\bINGREDIENTS\b/i.test(s)) s = s.replace(/^[\s\S]*?\bINGREDIENTS\b\s*:*/i, '');
  // Allergen notices may follow the final ingredient without punctuation.
  // Only a top-level notice ends the list, never wording inside a product.
  let nesting = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') nesting++;
    if (s[i] === ')') nesting--;
    if (nesting < 0) return null;
    const boundary = i === 0 || /[\s,.]/.test(s[i - 1]);
    const notice = /^(?:allergens?|contains)\s*:/i.test(s.slice(i))
      || (/(?:^|[\n.])[^\S\n]*$/.test(s.slice(0, i)) && /^(?:allergens?|contains)\s+/i.test(s.slice(i)));
    if (nesting === 0 && boundary && notice) {
      s = s.slice(0, i).replace(/[,\s.]+$/, '');
      break;
    }
  }
  if (!s || s.length > 5000) return null;
  const parts = [];
  let current = '';
  let depth = 0;
  for (const char of s) {
    if (char === '(') depth++;
    if (char === ')') depth--;
    if (depth < 0) return null;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += char;
  }
  if (depth !== 0) return null;
  parts.push(current);
  const last = cleanLabel(parts.pop() || '');
  const splits = [];
  depth = 0;
  for (let i = 0; i < last.length; i++) {
    if (last[i] === '(') depth++;
    if (last[i] === ')') depth--;
    const rest = last.slice(i);
    const separator = depth === 0 && rest.match(/^\s+and\s+/i);
    if (!separator || matchIngredient(last)) continue;
    const left = cleanLabel(last.slice(0, i));
    const right = cleanLabel(last.slice(i + separator[0].length));
    if (matchIngredient(left) && matchIngredient(right)) splits.push([left, right]);
  }
  // Only split a final conjunction when both complete labels are approved.
  // A product such as Greens and Collagen stays intact. Ambiguous new wording
  // stays raw for mapping review instead of inventing separate components.
  parts.push(...(splits.length === 1 ? splits[0] : [last]));
  const clean = parts
    .map(cleanLabel)
    .filter(Boolean);
  // a sane ingredient list is a handful of items; anything outside that is a broken
  // scrape (a layout change or the wrong text block), so return nothing and leave it for review
  if (clean.some((p) => p.length < 2 || p.length > 250)) return null;
  return clean.length >= 2 && clean.length <= 40 ? clean : null;
}

const firstLine = (error) => String(error?.message || error).split('\n')[0].slice(0, 160);

export async function fetchIngredients(productId, slug, { timeoutMs = 30000, chromium: injectedChromium, matchIngredient = matchCanon } = {}) {
  let chromium = injectedChromium;
  if (!chromium) {
    try { const pw = await import('playwright'); chromium = pw.chromium || pw.default?.chromium; }
    catch { throw new Error('Playwright is not installed'); }
  }
  if (!chromium) throw new Error('Playwright is not installed');
  const url = `https://erewhon.com/product/${productId}/${slug}`;
  let browser;
  try { browser = await chromium.launch({ channel: 'chrome' }); } // system Chrome (local)
  catch {
    try { browser = await chromium.launch(); } // bundled (Actions runner)
    catch (error) { throw new Error(`the browser did not start: ${firstLine(error)}`); }
  }
  try {
    const page = await browser.newPage();
    // The page loads the recipe from Erewhon's product API after it renders.
    // That call's status explains an empty ingredients panel.
    let productApi = null;
    page.on('response', (response) => { if (response.url().includes('/getproduct')) productApi = response.status(); });
    let response;
    try { response = await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs }); }
    catch (error) { throw new Error(`the product page did not load: ${firstLine(error)}`); }
    if (response && !response.ok()) throw new Error(`the product page returned HTTP ${response.status()}`);
    try { await page.getByText(/^\s*ingredients\s*$/i).first().click({ timeout: 5000 }); } catch { /* tab already shown */ }
    await page.waitForTimeout(1200);
    const block = await page.evaluate(() => {
      const panel = document.querySelector('#product-tabs-tabpane-nutri, [role="tabpanel"][aria-labelledby="product-tabs-tab-nutri"]');
      if (!panel) return '';
      return (panel.innerText || '').trim();
    });
    if (!block) {
      if (productApi !== null && productApi >= 400) throw new Error(`Erewhon's product API returned HTTP ${productApi}`);
      if (productApi === null) throw new Error(`the page never called Erewhon's product API (page title: ${(await page.title()) || 'none'})`);
      throw new Error('the ingredients panel was empty');
    }
    const parsed = parseIngredients(block, { matchIngredient });
    if (!parsed) throw new Error(`the ingredients panel did not parse: ${block.slice(0, 80).replace(/\s+/g, ' ')}`);
    return parsed;
  } finally { await browser.close(); }
}
