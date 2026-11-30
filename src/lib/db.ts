import type { Env } from '../types/env.js';
import { cachedAggregate } from './pulse/aggregateCache.js';
import { normalizeName } from './normalize.js';
import { expandTradeTerms } from './htsSynonyms.js';

// Common low-signal words in plain-English product descriptions. Left in,
// they win bm25 ties against the one or two genuinely distinctive terms
// (e.g. a query for a "vacuum-insulated ... bottle for household use" can
// get out-ranked by unrelated rows that happen to also say "household" and
// "use" while never mentioning vacuum vessels at all) -- stripping them
// measurably improved retrieval during this build's golden-case testing.
const FTS_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'for', 'with', 'without', 'in', 'on', 'at', 'to', 'from',
  'is', 'are', 'be', 'as', 'by', 'that', 'this', 'it', 'its', 'other', 'not', 'used', 'use', 'uses',
  'having', 'containing', 'consisting', 'such', 'each', 'all', 'any', 'single', 'unit', 'sold',
  'household', 'general', 'purpose', 'made', 'designed', 'whether',
]);

/** Turns free-text into a permissive FTS5 MATCH expression: quoted terms OR'd
 * together (so a query matches rows containing ANY of the meaningful words,
 * ranked by bm25 -- appropriate for a plain-English product description where
 * requiring every word to match would too easily return zero candidates).
 * Stopwords are dropped so common filler doesn't dilute bm25 ranking away
 * from the few genuinely distinctive terms in a short description. */
export function toFtsQuery(text: string): string {
  const terms = ftsTerms(text);
  if (terms.length === 0) return '""'; // matches nothing
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/** Builds a D1 numbered-placeholder list ("?1,?2,...") for an IN(...) clause.
 * Every call site is already responsible for keeping `ids.length` at or under
 * D1's bind-param ceiling (?1..?100) -- documented at each call site. */
function inClause(ids: unknown[]): string {
  return ids.map((_, i) => `?${i + 1}`).join(',');
}

function ftsTerms(text: string): string[] {
  const terms = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 1 && !FTS_STOPWORDS.has(t));
  return terms.length === 0 ? [] : [...new Set(terms)];
}

export interface HtsCandidateRow {
  id: number;
  htsno: string;
  description: string;
  indent: number;
  superior_id: number | null;
  units: string;
  general_rate: string;
  special_rate: string;
  other_rate: string;
  footnotes: string;
  chapter: string;
  revision: string;
  source_url: string;
  source_tier: number;
  last_updated: string;
  score: number;
}

/** Runs one bm25-ranked MATCH against an FTS table, returning content-table rowids. */
async function ftsMatchIds(env: Env, ftsTable: string, whereExtra: string, fts: string, limit: number): Promise<number[]> {
  const { results } = await env.DB.prepare(
    `SELECT ${ftsTable}.rowid AS id FROM ${ftsTable} ${whereExtra}
     WHERE ${ftsTable} MATCH ?1 ORDER BY bm25(${ftsTable}) LIMIT ?2`
  )
    .bind(fts, limit)
    .all<{ id: number }>();
  return results.map((r) => r.id);
}

/**
 * A plain OR'd bm25 query alone systematically buries the single best match
 * for a query's one truly distinctive word beneath rows that merely match
 * two-or-more of its common words (e.g. a "vacuum-insulated ... bottle"
 * query can rank dozens of unrelated "Of stainless steel" rows above the
 * heading that actually says "vacuum flasks and other vacuum vessels" --
 * bm25's length normalization and per-term summation both favor matching
 * more terms over matching one rare, on-topic term). Fix: run the combined
 * OR query first for broad recall, then also run each individual query term
 * on its own and take its own top matches, so the best candidate for a rare
 * distinctive word always makes the final candidate set. This is a general
 * retrieval fix (a standard way to keep a common term's document frequency
 * from swamping a rarer, more on-topic one's), not a per-case patch -- and
 * the total is capped so a long description can't balloon the candidate set.
 */
async function mergedFtsCandidateIds(
  env: Env,
  ftsTable: string,
  whereExtra: string,
  query: string,
  limit: number,
  perTermLimit = 15
): Promise<number[]> {
  const orderedIds: number[] = [];
  const seen = new Set<number>();
  const addAll = (ids: number[]) => {
    for (const id of ids) {
      if (!seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
  };

  // The combined query and every per-term query are fully independent MATCH
  // lookups against the same FTS table -- run them concurrently rather than
  // paying for the sum of their round trips one at a time.
  const [combined, ...perTerm] = await Promise.all([
    ftsMatchIds(env, ftsTable, whereExtra, toFtsQuery(query), limit),
    ...ftsTerms(query).map((term) => ftsMatchIds(env, ftsTable, whereExtra, `"${term}"`, perTermLimit)),
  ]);
  addAll(combined);
  for (const ids of perTerm) addAll(ids);
  // A generous safety ceiling only, not a tight budget -- each per-term slice
  // must keep its own full headroom (e.g. reaching a distinctive term's 13th-
  // ranked match) rather than lose it to an early term's results filling a
  // small shared cap first. Dedup already keeps the typical case well below
  // this; capped at 80 (not higher) because D1/SQLite bind params top out at
  // ?100 and the id list is later used as an IN(...) parameter list.
  return orderedIds.slice(0, 80);
}

export async function searchHts(env: Env, rawQuery: string, limit = 25): Promise<HtsCandidateRow[]> {
  const query = expandTradeTerms(rawQuery);
  const [ownIds, pathIds] = await Promise.all([
    mergedFtsCandidateIds(env, 'hts_search', `JOIN hts_lines h ON h.id = hts_search.rowid AND h.htsno != ''`, query, limit),
    // Ancestor-heading matches (migration 0023): reaches branches whose defining
    // words ("women's", "of cotton") live on a parent heading, not the leaf.
    // Ranked after own-text matches and capped small -- it is a recall
    // supplement, and a failure here must never take classification down.
    ftsMatchIds(env, 'hts_path_search', '', toFtsQuery(query), 12).catch(() => [] as number[]),
  ]);
  const ids = [...ownIds, ...pathIds.filter((id) => !ownIds.includes(id))].slice(0, 80);
  if (ids.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, htsno, description, indent, superior_id, units, general_rate, special_rate,
            other_rate, footnotes, chapter, revision, source_url, source_tier, last_updated, 0 as score
     FROM hts_lines WHERE id IN (${inClause(ids)})`
  )
    .bind(...ids)
    .all<HtsCandidateRow>();
  // Preserve retrieval-order ranking (the SQL IN() clause does not).
  const byId = new Map(results.map((r) => [r.id, r]));
  const ordered = ids.map((id) => byId.get(id)).filter((r): r is HtsCandidateRow => !!r);
  // Real headroom beyond what's already matched, so children actually get pulled in
  // (a cap equal to the current count would make expandWithChildren's gate a no-op).
  const expanded = await expandWithChildren(env, ordered, ordered.length + 40);
  return addHeadingSubheadings(env, expanded);
}

/**
 * When the search lands on a 4-digit heading ("8704 Motor vehicles for the transport of goods"), the correct answer is usually one of its
 * subheadings (8704.22), which often share none of the query's words and so are not found on their own. The one-level child expansion
 * above does not reach them because a heading's subheadings sit several levels down. This pulls the subheading-level rows (up to
 * 8 digits, so not the long statistical suffixes) beneath the first three matched headings, so the right subheading is in the list the
 * model chooses from. Still only real schedule rows.
 */
async function addHeadingSubheadings(env: Env, rows: HtsCandidateRow[]): Promise<HtsCandidateRow[]> {
  const headings = rows.filter((r) => /^\d{4}$/.test(r.htsno)).slice(0, 3);
  if (headings.length === 0) return rows;
  const have = new Set(rows.map((r) => r.id));
  const out = [...rows];
  // The (up to three) heading lookups are independent, so they run together; rows are merged in heading order, as before.
  const found = await Promise.all(headings.map((h) => env.DB.prepare(
      `WITH RECURSIVE d(id, depth) AS (
         SELECT id, 0 FROM hts_lines WHERE id = ?1
         UNION ALL
         SELECT h.id, d.depth + 1 FROM hts_lines h JOIN d ON h.superior_id = d.id WHERE d.depth < 4
       )
       SELECT id, htsno, description, indent, superior_id, units, general_rate, special_rate,
              other_rate, footnotes, chapter, revision, source_url, source_tier, last_updated, 0 as score
       FROM hts_lines WHERE id IN (SELECT id FROM d) AND htsno != '' AND length(replace(htsno, '.', '')) BETWEEN 6 AND 10
       ORDER BY length(replace(htsno, '.', '')), htsno LIMIT 40`
    )
      .bind(h.id)
      .all<HtsCandidateRow>()));
  for (const { results } of found) {
    for (const r of results) {
      if (!have.has(r.id)) {
        have.add(r.id);
        out.push(r);
      }
    }
  }
  return out;
}

/**
 * HTS subheading/statistical-suffix rows often carry terse own-text ("Seed",
 * "Other", "Other household") that doesn't repeat the product name from
 * higher up the hierarchy, so a plain-text FTS match can land on the wrong
 * row within a group of siblings that are only distinguishable in context.
 * E.g. for a plain (non-child's) wooden dining chair, the only leaf whose own
 * text contains "chair" is "9401.69.60.01 Chairs for children, including
 * highchairs" -- its actual sibling "9401.69.60.11 Other household" (the
 * correct answer) has no literal term overlap with the query at all. Two
 * expansions fix this, both via the existing superior_id column (cheap, and
 * keeps the grounding guarantee -- still only real D1 rows): pull each
 * matched row's direct CHILDREN (e.g. a matched heading like "1201 Soybeans"
 * surfacing its subheadings 1201.10/1201.90), and pull each matched row's
 * SIBLINGS (other rows sharing its own superior_id) so a match on one leaf in
 * a terse group brings the rest of that group -- the live GRI choice set --
 * along with it.
 */
async function expandWithChildren(env: Env, rows: HtsCandidateRow[], cap: number): Promise<HtsCandidateRow[]> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const groupIds = new Set<number>();
  for (const r of rows) {
    groupIds.add(r.id); // pull children of this row
    if (r.superior_id !== null) groupIds.add(r.superior_id); // pull siblings of this row
  }
  if (groupIds.size === 0) return rows;

  const idList = [...groupIds].slice(0, 90); // D1 bind-param ceiling (?1..?100)
  const { results: related } = await env.DB.prepare(
    `SELECT id, htsno, description, indent, superior_id, units, general_rate, special_rate,
            other_rate, footnotes, chapter, revision, source_url, source_tier, last_updated, 0 as score
     FROM hts_lines WHERE superior_id IN (${inClause(idList)}) AND htsno != ''`
  )
    .bind(...idList)
    .all<HtsCandidateRow>();

  // Fill the headroom in MATCH-RANK order, not in whatever order the database
  // happens to return rows: a high-ranking match's own children/siblings must
  // be added before those of a low-ranking one, or irrelevant families (e.g.
  // "Legs" from frog legs) can use up the cap before the on-topic family
  // (the actual chair lines) is reached.
  const relatedByGroup = new Map<number, HtsCandidateRow[]>();
  for (const r of related) {
    if (r.superior_id === null) continue;
    const list = relatedByGroup.get(r.superior_id);
    if (list) list.push(r);
    else relatedByGroup.set(r.superior_id, [r]);
  }
  outer: for (const row of rows) {
    for (const gid of [row.id, row.superior_id]) {
      if (gid === null) continue;
      for (const r of relatedByGroup.get(gid) ?? []) {
        if (byId.size >= cap) break outer;
        if (!byId.has(r.id)) byId.set(r.id, r);
      }
    }
  }
  return [...byId.values()];
}

/**
 * Attaches each candidate's ancestor descriptions (heading > subheading > ...),
 * oldest first. A leaf like "9401.69.60.11 Other household" is meaningless on
 * its own -- what makes it a wooden-framed seat is its parents -- and GRI 1
 * classification is decided by exactly that heading text. Real D1 rows only;
 * walks superior_id upward a level per query, so cost is bounded by tree depth
 * (a handful of queries), not by candidate count.
 */
export async function attachHtsAncestors(env: Env, rows: HtsCandidateRow[]): Promise<Map<number, string[]>> {
  const known = new Map<number, { description: string; superior_id: number | null }>();
  for (const r of rows) known.set(r.id, { description: r.description, superior_id: r.superior_id });
  let frontier = [...new Set(rows.map((r) => r.superior_id).filter((id): id is number => id !== null && !known.has(id)))];
  for (let depth = 0; depth < 8 && frontier.length > 0; depth++) {
    const chunk = frontier.slice(0, 90);
    const { results } = await env.DB.prepare(`SELECT id, description, superior_id FROM hts_lines WHERE id IN (${inClause(chunk)})`)
      .bind(...chunk)
      .all<{ id: number; description: string; superior_id: number | null }>();
    for (const r of results) known.set(r.id, { description: r.description, superior_id: r.superior_id });
    frontier = [...new Set(results.map((r) => r.superior_id).filter((id): id is number => id !== null && !known.has(id)))];
  }
  const out = new Map<number, string[]>();
  for (const r of rows) {
    const chain: string[] = [];
    let cur = r.superior_id;
    for (let i = 0; i < 8 && cur !== null; i++) {
      const node = known.get(cur);
      if (!node) break;
      chain.unshift(node.description.replace(/<[^>]+>/g, '').replace(/[:\s]+$/, ''));
      cur = node.superior_id;
    }
    out.set(r.id, chain);
  }
  return out;
}

export interface ScheduleBCandidateRow {
  id: number;
  code: string;
  description: string;
  hs6: string;
  chapter: string;
  edition: string;
  source_url: string;
  source_tier: number;
  last_updated: string;
  score: number;
}

async function getHtsLineByCode(env: Env, htsno: string): Promise<HtsCandidateRow | null> {
  const row = await env.DB.prepare(`SELECT *, 0 as score FROM hts_lines WHERE htsno = ?1`).bind(htsno).first<HtsCandidateRow>();
  return row ?? null;
}

async function getHtsLineById(env: Env, id: number): Promise<HtsCandidateRow | null> {
  const row = await env.DB.prepare(`SELECT *, 0 as score FROM hts_lines WHERE id = ?1`).bind(id).first<HtsCandidateRow>();
  return row ?? null;
}

/**
 * The HTS's own exportList data only carries general/special/other rates on
 * the 8-digit line; 10-digit statistical-suffix lines (the leaves the
 * classifier actually selects, e.g. "8708.10.60.10") are pure reporting
 * breakouts with blank rate columns in the source data. This walks up
 * superior_id until it finds a line with a non-blank general_rate, so the
 * duty stack reads the real applicable rate rather than an empty string.
 * Verified against live HTS data during this build (see dutyStack.ts).
 */
export async function getRateBearingHtsLine(env: Env, htsno: string): Promise<HtsCandidateRow | null> {
  let line = await getHtsLineByCode(env, htsno);
  let hops = 0;
  while (line && line.general_rate.trim() === '' && line.superior_id !== null && hops < 10) {
    line = await getHtsLineById(env, line.superior_id);
    hops++;
  }
  return line;
}

/**
 * Schedule B's own commodity-description text is the real, unedited Census
 * source file -- but Census's descriptions are sometimes terser than the
 * HTS's, to the point a genuinely on-topic line can be missing the one word
 * a query needs (e.g. Schedule B 9617.00.2000's own text is literally "FLASK
 * AND OTHER VESSELS, COMPLETE WITH CASES" -- Census's own file drops "VACUUM"
 * that the parallel HTS heading text includes). Rather than editing Census's
 * text (which the spec says never to do), cross-pollinate: also run the same
 * search against the HTS index and pull in any Schedule B line sharing an
 * HS-6 prefix with a matched HTS row. Schedule B and HTS share the same
 * international HS-6 nomenclature by construction (see hts_schedule_b_xref),
 * so this is a principled use of one schedule's richer text to compensate
 * for the other's terser text at the same HS-6 level -- not a fabrication.
 */
export async function searchScheduleB(env: Env, query: string, limit = 25): Promise<ScheduleBCandidateRow[]> {
  // Independent lookups against two different FTS tables -- fetched concurrently.
  const [directIds, htsIds] = await Promise.all([
    mergedFtsCandidateIds(env, 'schedule_b_search', 'JOIN schedule_b_lines s ON s.id = schedule_b_search.rowid', query, limit),
    mergedFtsCandidateIds(env, 'hts_search', `JOIN hts_lines h ON h.id = hts_search.rowid AND h.htsno != ''`, query, limit),
  ]);
  let hs6ViaHts: string[] = [];
  if (htsIds.length > 0) {
    const { results: htsRows } = await env.DB.prepare(`SELECT htsno FROM hts_lines WHERE id IN (${inClause(htsIds)})`)
      .bind(...htsIds)
      .all<{ htsno: string }>();
    hs6ViaHts = [...new Set(htsRows.map((r) => r.htsno.replace(/\./g, '').slice(0, 6)).filter((h) => h.length === 6))];
  }

  // Two independent row-fetch queries, merged in JS, rather than one shared
  // id list capped to fit a single D1 bind-limited IN(...) query -- direct
  // FTS matches alone can already fill such a shared cap (Schedule B has
  // plenty of low-relevance matches on common terms), which would starve the
  // hs6 cross-pollination of any room at all regardless of where the cap is set.
  const directRows =
    directIds.length > 0
      ? (
          await env.DB.prepare(
            `SELECT id, code, description, hs6, chapter, edition, source_url, source_tier, last_updated, 0 as score
             FROM schedule_b_lines WHERE id IN (${inClause(directIds)})`
          )
            .bind(...directIds)
            .all<ScheduleBCandidateRow>()
        ).results
      : [];

  const byId = new Map(directRows.map((r) => [r.id, r]));
  if (hs6ViaHts.length > 0) {
    const { results: xrefRows } = await env.DB.prepare(
      `SELECT id, code, description, hs6, chapter, edition, source_url, source_tier, last_updated, 0 as score
       FROM schedule_b_lines WHERE hs6 IN (${inClause(hs6ViaHts)})`
    )
      .bind(...hs6ViaHts)
      .all<ScheduleBCandidateRow>();
    for (const r of xrefRows) if (!byId.has(r.id)) byId.set(r.id, r);
  }

  const directOrder = directIds.map((id) => byId.get(id)).filter((r): r is ScheduleBCandidateRow => !!r);
  const xrefOnly = [...byId.values()].filter((r) => !directIds.includes(r.id));
  return [...directOrder, ...xrefOnly];
}

export async function getCrossReferenceForHts(env: Env, htsno: string, limit = 10): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT schedule_b_code FROM hts_schedule_b_xref WHERE hts_htsno = ?1 LIMIT ?2`
  )
    .bind(htsno, limit)
    .all<{ schedule_b_code: string }>();
  return results.map((r) => r.schedule_b_code);
}

export async function getCrossReferenceForScheduleB(env: Env, code: string, limit = 10): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT hts_htsno FROM hts_schedule_b_xref WHERE schedule_b_code = ?1 LIMIT ?2`
  )
    .bind(code, limit)
    .all<{ hts_htsno: string }>();
  return results.map((r) => r.hts_htsno);
}

export interface UsmcaRuleRow {
  id: number;
  hts_chapter: string;
  heading_pattern: string;
  rule_type: string;
  tariff_shift_text: string | null;
  rvc_threshold_pct: number | null;
  rvc_method: string | null;
  de_minimis_pct: number | null;
  citation: string;
  source_url: string;
  source_tier: number;
  last_updated: string;
  notes: string | null;
}

/** Finds the most specific curated USMCA rule for a resolved HTS/Schedule-B code:
 * tries the longest heading_pattern prefix match first, falling back to the bare
 * chapter. Returns null (never a guess) if nothing is curated for this heading. */
export async function findUsmcaRule(env: Env, code: string): Promise<UsmcaRuleRow | null> {
  const digits = code.replace(/\./g, '');
  const chapter = digits.slice(0, 2);
  const { results } = await env.DB.prepare(`SELECT * FROM usmca_rules WHERE hts_chapter = ?1`)
    .bind(chapter)
    .all<UsmcaRuleRow>();
  if (results.length === 0) return null;
  // Prefer the row whose heading_pattern is the longest prefix of the code's digits.
  const scored = results
    .map((r) => ({ r, plen: digits.startsWith(r.heading_pattern) ? r.heading_pattern.length : -1 }))
    .filter((x) => x.plen >= 0)
    .sort((a, b) => b.plen - a.plen);
  return scored.length ? scored[0].r : null;
}

export interface EccnCandidateRow {
  id: number;
  eccn: string;
  category: string;
  product_group: string;
  description: string;
  reasons_for_control: string;
  license_exceptions: string;
  citation: string;
  source_url: string;
  source_tier: number;
  last_updated: string;
  score: number;
}

/**
 * Same per-term retrieval fix as searchHts/searchScheduleB (see the comment
 * on mergedFtsCandidateIds): a combined OR query alone can bury the one row
 * that matches a rare, on-topic word beneath rows matching several common
 * ones. The curated ECCN table is tiny (a handful of rows), so this mostly
 * just guarantees full recall rather than changing rankings in practice --
 * but it costs nothing and keeps retrieval logic consistent across every
 * classification-style search in this file rather than leaving one table on
 * the older, known-lossier query shape. No sibling/child expansion here:
 * unlike hts_lines, eccn_entries has no hierarchy to expand into.
 */
export async function searchEccn(env: Env, query: string, limit = 20): Promise<EccnCandidateRow[]> {
  const ids = await mergedFtsCandidateIds(env, 'eccn_search', 'JOIN eccn_entries e ON e.id = eccn_search.rowid', query, limit);
  if (ids.length === 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, eccn, category, product_group, description, reasons_for_control,
            license_exceptions, citation, source_url, source_tier, last_updated, 0 as score
     FROM eccn_entries WHERE id IN (${inClause(ids)})`
  )
    .bind(...ids)
    .all<EccnCandidateRow>();
  const byId = new Map(results.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)).filter((r): r is EccnCandidateRow => !!r);
}

/** Every curated ECCN. The table is small, so the model sees all of it instead of a text-search shortlist that can miss the right entry
 * (a description saying "encryption" does not share a word with an entry saying "cryptography"). Null when the table is too large to send whole. */
export async function getAllEccn(env: Env, maxEntries = 40): Promise<EccnCandidateRow[] | null> {
  const { results } = await env.DB.prepare(`SELECT *, 0 as score FROM eccn_entries ORDER BY eccn LIMIT ?1`).bind(maxEntries + 1).all<EccnCandidateRow>();
  return results.length > maxEntries ? null : results;
}

/** How many ECCN rows are loaded (the full Commerce Control List is about 640 entries). Decides whether the list counts as complete. */
export async function countEccn(env: Env): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM eccn_entries WHERE eccn != 'EAR99'`).first<{ n: number }>();
  return row?.n ?? 0;
}

export interface CountryGroupsInfo {
  groups: string[];
  asOf: string | null;
  sourceUrl: string | null;
}

/** The Country Groups (15 CFR 740 Supp. 1) an ISO country belongs to, e.g. ["A:1", "B"]. Empty groups with a null asOf means none are loaded. */
export async function getCountryGroups(env: Env, countryCode: string): Promise<CountryGroupsInfo> {
  const { results } = await env.DB.prepare(`SELECT group_code, source_url, as_of FROM country_groups WHERE country_code = ?1 ORDER BY group_code`).bind(countryCode.toUpperCase()).all<{ group_code: string; source_url: string; as_of: string }>();
  if (results.length > 0) return { groups: results.map((r) => r.group_code), asOf: results[0].as_of, sourceUrl: results[0].source_url };
  const any = await env.DB.prepare(`SELECT source_url, as_of FROM country_groups LIMIT 1`).first<{ source_url: string; as_of: string }>();
  return { groups: [], asOf: any?.as_of ?? null, sourceUrl: any?.source_url ?? null };
}

export async function getEccnByCode(env: Env, code: string): Promise<EccnCandidateRow | null> {
  const row = await env.DB.prepare(`SELECT *, 0 as score FROM eccn_entries WHERE eccn = ?1`)
    .bind(code)
    .first<EccnCandidateRow>();
  return row ?? null;
}

export interface CountryChartRow {
  country_code: string;
  reason_for_control: string;
  control_level: string;
  source_url: string;
  source_tier: number;
  last_updated: string;
}

export interface CountryCoverageRow {
  country_code: string;
  country_name: string;
  status: 'curated' | 'comprehensive_embargo' | 'broad_restriction_746_5' | 'not_curated';
  notes: string | null;
  source_url: string;
  source_tier: number;
  last_updated: string;
}

export async function getCountryCoverage(env: Env, countryCode: string): Promise<CountryCoverageRow | null> {
  const row = await env.DB.prepare(`SELECT * FROM country_chart_coverage WHERE country_code = ?1`)
    .bind(countryCode)
    .first<CountryCoverageRow>();
  return row ?? null; // absence => implicitly 'not_curated', per migration 0003's documented default
}

export async function getCountryChartRows(env: Env, countryCode: string): Promise<CountryChartRow[]> {
  const { results } = await env.DB.prepare(`SELECT * FROM country_chart WHERE country_code = ?1`)
    .bind(countryCode)
    .all<CountryChartRow>();
  return results;
}

export interface TariffOverlayRow {
  id: number;
  program: string;
  hts_pattern: string;
  country_scope: string | null;
  rate_pct: number | null;
  rate_type: string;
  legal_basis: string;
  effective_date: string;
  expiration_date: string | null;
  exclusions: string | null;
  stacking_rule: string | null;
  source_url: string;
  source_tier: number;
  last_updated: string;
  data_as_of: string;
}

/** Every overlay whose hts_pattern is a prefix of the resolved code (or '%')
 * AND whose country_scope is null, '%', or matches the given country. Rate/
 * cap arithmetic is applied by the caller (src/routes/determination.ts), not
 * here -- this is pure data retrieval. */
/** The 27 EU member states (ISO alpha-2). An overlay row scoped to 'EU' (e.g.
 * the Section 232 metals country cap, which the source proclamation grants to
 * "the EU") applies to goods of any member state -- but overlays are matched
 * on the origin country code, and Germany's code is 'DE', never 'EU'. Without
 * this, no member state could ever receive the EU's cap. */
export const EU_MEMBER_CODES = new Set([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE', 'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE',
]);

// The overlay table is a few dozen hand-verified rows that change only with a deploy, but a country page asks for it once per
// sample HTS line. Held in memory for a few minutes so those calls share one read.
let overlaysMemo: { at: number; rows: Promise<TariffOverlayRow[]> } | null = null;
function loadOverlays(env: Env): Promise<TariffOverlayRow[]> {
  if (!overlaysMemo || Date.now() - overlaysMemo.at > 5 * 60_000) {
    // The China Section 301 product lines (program sec301_china, about 10,000 rows) are read per code by getApplicableOverlays, not held here.
    // `program <> x` cannot use the program index and read every row, China lines included; two ranges skip them. The answer is also
    // kept in a database row for 30 minutes, because a fresh instance (they are recycled constantly) would otherwise re-read it.
    const rows = cachedAggregate(env, 'overlays-non-china', 30 * 60_000, () =>
      env.DB.prepare(`SELECT * FROM tariff_overlays WHERE program < 'sec301_china' OR program > 'sec301_china'`).all<TariffOverlayRow>().then((r) => r.results)
    );
    overlaysMemo = { at: Date.now(), rows };
    rows.catch(() => {
      if (overlaysMemo?.rows === rows) overlaysMemo = null;
    });
  }
  return overlaysMemo.rows;
}

export async function getApplicableOverlays(
  env: Env,
  htsno: string,
  countryCode: string | null
): Promise<TariffOverlayRow[]> {
  const digits = htsno.replace(/\./g, '');
  const results = await loadOverlays(env);
  const matched = results.filter((r) => {
    const patternMatches = r.hts_pattern === '%' || digits.startsWith(r.hts_pattern);
    const countryMatches =
      r.country_scope === null ||
      r.country_scope === '%' ||
      (countryCode !== null && r.country_scope === countryCode) ||
      (countryCode !== null && r.country_scope === 'EU' && EU_MEMBER_CODES.has(countryCode));
    return patternMatches && countryMatches;
  });
  // China Section 301 lines are stored one row per 8-digit subheading. They are read only when the coverage record is loaded (so a
  // partly applied load never reads as "not covered") and the origin is China. A code shorter than 8 digits returns every covered
  // line under it, which dutyStack treats as "some lines under this heading are covered".
  if (countryCode === 'CN' && digits.length >= 4 && matched.some((r) => r.program === 'sec301_china_coverage')) {
    const china =
      digits.length >= 8
        ? await env.DB.prepare(`SELECT * FROM tariff_overlays WHERE program = 'sec301_china' AND hts_pattern = ?1`).bind(digits.slice(0, 8)).all<TariffOverlayRow>()
        : await env.DB.prepare(`SELECT * FROM tariff_overlays WHERE program = 'sec301_china' AND hts_pattern >= ?1 AND hts_pattern < ?2`).bind(digits, `${digits}~`).all<TariffOverlayRow>();
    matched.push(...china.results);
  }
  return matched;
}

export interface PartyCandidateRow {
  source: 'SDN' | 'CSL' | 'UN' | 'UK';
  entity_id: number;
  matched_via: 'primary_name' | 'alias';
  name: string;
  name_normalized: string;
}

/** FTS5-based candidate shortlist across SDN, CSL, UN and UK (each entries +
 * aliases) for one input name, already normalized. This is the pre-filter
 * that keeps src/lib/fuzzyMatch.ts's scoring pass bounded -- see the build
 * plan's Workers CPU budget discussion. */
/**
 * The full-text query for a party name. Unlike the product search it keeps one-character words (the listed name "S 7 ENGINEERING" has two),
 * and for the longest words it adds the spellings one transposed pair of letters or one missing letter away, because full-text search only
 * matches whole words and a single typo in the distinctive word would otherwise return nothing at all. The scoring pass in fuzzyMatch.ts
 * still decides what is a match; this only widens who gets scored.
 */
export function partyFtsQuery(name: string): string {
  const tokens = [...new Set(normalizeName(name).tokens.map((t) => t.toLowerCase().replace(/[^a-z0-9]/g, '')).filter(Boolean))].slice(0, 8);
  if (tokens.length === 0) return '""';
  const terms = new Set(tokens.map((t) => `"${t}"`));
  const longest = [...tokens].filter((t) => t.length >= 5).sort((a, b) => b.length - a.length).slice(0, 3);
  for (const t of longest) {
    if (t.length >= 6) terms.add(`"${t.slice(0, 4)}"*`); // a typo further in still leaves the start of the word intact
    for (let i = 0; i < t.length; i++) {
      terms.add(`"${t.slice(0, i) + t.slice(i + 1)}"`); // one letter missing
      if (i < t.length - 1) terms.add(`"${t.slice(0, i) + t[i + 1] + t[i] + t.slice(i + 2)}"`); // two letters swapped
    }
  }
  return [...terms].join(' OR ');
}

export async function searchPartyCandidates(
  env: Env,
  normalizedName: string,
  limit = 50
): Promise<PartyCandidateRow[]> {
  const fts = partyFtsQuery(normalizedName);
  const out: PartyCandidateRow[] = [];

  // Eight independent FTS lookups (SDN/CSL/UN/UK x primary-name/alias) --
  // none depends on another's result, so run them concurrently.
  const [sdnPrimary, sdnAlias, cslPrimary, cslAlias, unPrimary, unAlias, ukPrimary, ukAlias] = await Promise.all([
    env.DB.prepare(
      `SELECT s.id, s.primary_name, s.name_normalized FROM sdn_name_search
       JOIN sdn_entries s ON s.id = sdn_name_search.rowid
       WHERE sdn_name_search MATCH ?1 ORDER BY bm25(sdn_name_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ id: number; primary_name: string; name_normalized: string }>(),
    env.DB.prepare(
      `SELECT a.sdn_id, a.alias, a.alias_normalized FROM sdn_alias_search
       JOIN sdn_aliases a ON a.id = sdn_alias_search.rowid
       WHERE sdn_alias_search MATCH ?1 ORDER BY bm25(sdn_alias_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ sdn_id: number; alias: string; alias_normalized: string }>(),
    env.DB.prepare(
      `SELECT c.id, c.name, c.name_normalized FROM csl_name_search
       JOIN csl_entries c ON c.id = csl_name_search.rowid
       WHERE csl_name_search MATCH ?1 ORDER BY bm25(csl_name_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ id: number; name: string; name_normalized: string }>(),
    env.DB.prepare(
      `SELECT a.csl_id, a.alias, a.alias_normalized FROM csl_alias_search
       JOIN csl_aliases a ON a.id = csl_alias_search.rowid
       WHERE csl_alias_search MATCH ?1 ORDER BY bm25(csl_alias_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ csl_id: number; alias: string; alias_normalized: string }>(),
    env.DB.prepare(
      `SELECT u.id, u.primary_name, u.name_normalized FROM un_name_search
       JOIN un_sanctions_entries u ON u.id = un_name_search.rowid
       WHERE un_name_search MATCH ?1 ORDER BY bm25(un_name_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ id: number; primary_name: string; name_normalized: string }>(),
    env.DB.prepare(
      `SELECT a.un_id, a.alias, a.alias_normalized FROM un_alias_search
       JOIN un_sanctions_aliases a ON a.id = un_alias_search.rowid
       WHERE un_alias_search MATCH ?1 ORDER BY bm25(un_alias_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ un_id: number; alias: string; alias_normalized: string }>(),
    env.DB.prepare(
      `SELECT k.id, k.primary_name, k.name_normalized FROM uk_name_search
       JOIN uk_sanctions_entries k ON k.id = uk_name_search.rowid
       WHERE uk_name_search MATCH ?1 ORDER BY bm25(uk_name_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ id: number; primary_name: string; name_normalized: string }>(),
    env.DB.prepare(
      `SELECT a.uk_id, a.alias, a.alias_normalized FROM uk_alias_search
       JOIN uk_sanctions_aliases a ON a.id = uk_alias_search.rowid
       WHERE uk_alias_search MATCH ?1 ORDER BY bm25(uk_alias_search) LIMIT ?2`
    )
      .bind(fts, limit)
      .all<{ uk_id: number; alias: string; alias_normalized: string }>(),
  ]);

  for (const r of sdnPrimary.results)
    out.push({ source: 'SDN', entity_id: r.id, matched_via: 'primary_name', name: r.primary_name, name_normalized: r.name_normalized });
  for (const r of sdnAlias.results)
    out.push({ source: 'SDN', entity_id: r.sdn_id, matched_via: 'alias', name: r.alias, name_normalized: r.alias_normalized });
  for (const r of cslPrimary.results)
    out.push({ source: 'CSL', entity_id: r.id, matched_via: 'primary_name', name: r.name, name_normalized: r.name_normalized });
  for (const r of cslAlias.results)
    out.push({ source: 'CSL', entity_id: r.csl_id, matched_via: 'alias', name: r.alias, name_normalized: r.alias_normalized });
  for (const r of unPrimary.results)
    out.push({ source: 'UN', entity_id: r.id, matched_via: 'primary_name', name: r.primary_name, name_normalized: r.name_normalized });
  for (const r of unAlias.results)
    out.push({ source: 'UN', entity_id: r.un_id, matched_via: 'alias', name: r.alias, name_normalized: r.alias_normalized });
  for (const r of ukPrimary.results)
    out.push({ source: 'UK', entity_id: r.id, matched_via: 'primary_name', name: r.primary_name, name_normalized: r.name_normalized });
  for (const r of ukAlias.results)
    out.push({ source: 'UK', entity_id: r.uk_id, matched_via: 'alias', name: r.alias, name_normalized: r.alias_normalized });

  return out;
}

export interface SdnEntryRow {
  id: number;
  uid: string;
  primary_name: string;
  entity_type: string | null;
  programs: string;
  dob: string | null;
  place_of_birth: string | null;
  addresses: string;
  remarks: string | null;
  source_url: string;
  source_tier: number;
  last_updated: string;
}

export async function getSdnEntry(env: Env, id: number): Promise<SdnEntryRow | null> {
  return (await env.DB.prepare(`SELECT * FROM sdn_entries WHERE id = ?1`).bind(id).first<SdnEntryRow>()) ?? null;
}

export interface CslEntryRow {
  id: number;
  source_list: string;
  name: string;
  addresses: string | null;
  federal_register_notice: string | null;
  license_requirement: string | null;
  license_policy: string | null;
  start_date: string | null;
  source_url: string;
  source_tier: number;
  last_updated: string;
}

export async function getCslEntry(env: Env, id: number): Promise<CslEntryRow | null> {
  return (await env.DB.prepare(`SELECT * FROM csl_entries WHERE id = ?1`).bind(id).first<CslEntryRow>()) ?? null;
}

export interface UnSanctionsEntryRow {
  id: number;
  uid: string;
  entity_type: string;
  primary_name: string;
  un_list_type: string | null;
  reference_number: string | null;
  listed_on: string | null;
  nationality: string | null;
  addresses: string | null;
  remarks: string | null;
  source_url: string;
  source_tier: number;
  last_updated: string;
}

export async function getUnEntry(env: Env, id: number): Promise<UnSanctionsEntryRow | null> {
  return (await env.DB.prepare(`SELECT * FROM un_sanctions_entries WHERE id = ?1`).bind(id).first<UnSanctionsEntryRow>()) ?? null;
}

export interface UkSanctionsEntryRow {
  id: number;
  uid: string;
  group_id: string | null;
  entity_type: string;
  primary_name: string;
  regime_name: string | null;
  listing_type: string | null;
  date_listed: string | null;
  addresses: string | null;
  statement_of_reasons: string | null;
  source_url: string;
  source_tier: number;
  last_updated: string;
}

export async function getUkEntry(env: Env, id: number): Promise<UkSanctionsEntryRow | null> {
  return (await env.DB.prepare(`SELECT * FROM uk_sanctions_entries WHERE id = ?1`).bind(id).first<UkSanctionsEntryRow>()) ?? null;
}
