import { Hono } from 'hono';
import type { Env } from '../../types/env.js';
import type { PulseAction, TempoPoint } from '../../lib/pulse/types.js';
import { getRateBearingHtsLine, getApplicableOverlays, getCountryCoverage, getCountryChartRows, getCountryGroups, type HtsCandidateRow } from '../../lib/db.js';
import { GROUP_LABEL } from '../../lib/countryGroupsParse.js';
import { buildDutyStack } from '../../lib/dutyStack.js';
import type { PulseApp } from './util.js';
import { slimAction } from './util.js';
import { isNameOfCountry } from '../../lib/pulse/country.js';
import { cachedAggregate } from '../../lib/pulse/aggregateCache.js';
import { getSanctionTally } from './sanctionCounts.js';
import { GTA_ISO3 } from '../../lib/pulse/globalTradeAlert.js';
import { loadSourcesFreshness, type ListFreshness } from '../../lib/listFreshness.js';

export const countryRoute: PulseApp = new Hono<{ Bindings: Env }>();

// A small, disclosed sample of real HTS headings that already carry Section
// 232/301/338 overlay coverage -- NOT the full ~31,000-line schedule. Picked
// to span the programs that actually vary by country (metals, autos, plus one
// plain consumer good to show what Section 301's forced-labor determination
// alone looks like on something with no metals/auto exposure). Every code
// below is a real, loaded hts_lines row, verified against the local database
// before being hardcoded here.
const REPRESENTATIVE_HTS: { htsno: string; label: string }[] = [
  { htsno: '7208.10.30.00', label: 'Steel, flat-rolled (Chapter 72)' },
  { htsno: '7601.10.30.00', label: 'Aluminum, unwrought (Chapter 76)' },
  { htsno: '7403.11.00.00', label: 'Copper cathodes (Chapter 74)' },
  { htsno: '8703.23.01', label: 'Passenger vehicles, 1,500-3,000cc (Chapter 87)' },
  { htsno: '8708.10.30', label: 'Motor vehicle bumpers (Chapter 87)' },
  { htsno: '6109.10.00', label: 'Cotton T-shirts (Chapter 61)' },
];

// Products each partner actually ships most to the U.S. (user testing: every country showed the same six lines, so Vietnam had no furniture
// and Mexico no wire harnesses). Six-digit HS headings, resolved at request time to the first rate-bearing HTS line under them, so a heading
// that is not in the loaded schedule simply drops out instead of showing a guessed rate.
const COUNTRY_SAMPLE_HS6: Record<string, { hs6: string; label: string }[]> = {
  CN: [{ hs6: '8471.30', label: 'Laptops' }, { hs6: '9503.00', label: 'Toys' }, { hs6: '8504.40', label: 'Power supplies and chargers' }, { hs6: '7323.93', label: 'Stainless steel cookware' }],
  VN: [{ hs6: '9403.60', label: 'Wooden furniture' }, { hs6: '6403.99', label: 'Leather footwear' }, { hs6: '8517.13', label: 'Smartphones' }],
  MX: [{ hs6: '8544.42', label: 'Wire harnesses (insulated conductors)' }, { hs6: '0702.00', label: 'Tomatoes' }, { hs6: '8708.29', label: 'Car body parts' }],
  CA: [{ hs6: '4407.11', label: 'Softwood lumber' }, { hs6: '2709.00', label: 'Crude oil' }, { hs6: '0406.90', label: 'Cheese' }],
  IN: [{ hs6: '3004.90', label: 'Generic medicines' }, { hs6: '7113.19', label: 'Gold jewelry' }, { hs6: '6302.60', label: 'Cotton towels' }],
  DE: [{ hs6: '3004.90', label: 'Medicines' }, { hs6: '8481.80', label: 'Valves and taps' }, { hs6: '8703.80', label: 'Electric cars' }],
  JP: [{ hs6: '8703.80', label: 'Electric cars' }, { hs6: '8429.52', label: 'Excavators' }, { hs6: '9006.59', label: 'Cameras' }],
  KR: [{ hs6: '8507.60', label: 'Lithium-ion batteries' }, { hs6: '8542.32', label: 'Memory chips' }, { hs6: '8703.80', label: 'Electric cars' }],
  TW: [{ hs6: '8542.31', label: 'Processor chips' }, { hs6: '8471.50', label: 'Servers and computer units' }],
  TH: [{ hs6: '8471.70', label: 'Hard drives and storage units' }, { hs6: '4011.10', label: 'Car tires' }],
  IT: [{ hs6: '2204.21', label: 'Wine' }, { hs6: '1509.20', label: 'Extra virgin olive oil' }],
  FR: [{ hs6: '2204.21', label: 'Wine' }, { hs6: '3303.00', label: 'Perfume' }],
  GB: [{ hs6: '2208.30', label: 'Whisky' }, { hs6: '8703.80', label: 'Electric cars' }],
  BR: [{ hs6: '0901.11', label: 'Coffee' }, { hs6: '7207.12', label: 'Semi-finished steel' }],
};

async function resolveHs6(env: Env, hs6: string): Promise<HtsCandidateRow | null> {
  return env.DB.prepare(`SELECT *, 0 AS score FROM hts_lines WHERE htsno >= ?1 AND htsno < ?2 AND TRIM(general_rate) != '' ORDER BY htsno LIMIT 1`)
    .bind(hs6, `${hs6}~`)
    .first<HtsCandidateRow>()
    .catch(() => null);
}
// When a country has its own products, only these generic lines are kept, so the page makes no more database queries than before.
const GENERIC_WITH_OWN = new Set(['7208.10.30.00', '7601.10.30.00', '8703.23.01']);

// ---------------------------------------------------------------------------
// Everything real, sourced data this app has about one country, in one call:
// full action history and tempo (not just a 30-day window -- the whole
// dataset is small enough that "all of it" is the honest default for a
// single country's slice), the tariff programs it faces, a bulk duty-stack
// sample across REPRESENTATIVE_HTS (buildDutyStack already exists and is
// already correct -- this just loops it, no new math), export-control chart
// status, and a sanctioned-entity count. Each section is independent, same
// philosophy as /home: one section's failure never blanks the others.
// ---------------------------------------------------------------------------


countryRoute.get('/country/:code', async (c) => {
  const code = c.req.param('code').toUpperCase();
  // The frontend already resolves code -> full display name from its own
  // label maps (pulseCountries.ts + pulseTariffCountries.ts) before it ever
  // calls this endpoint, so it's passed through rather than duplicated here.
  // Without it, the sanctions text-match below is skipped rather than
  // matched against a bare 2-letter code, which would false-positive
  // constantly against free-text OFAC/BIS address data (e.g. "IN" inside
  // "Inc" or a street name) -- a wrong count is worse than a disclosed gap.
  // Only a name that really is this country's is used: it drives table scans and a stored row, so an arbitrary string must not
  // be able to mint either.
  const rawName = (c.req.query('name') || '').slice(0, 80);
  const countryName = isNameOfCountry(code, rawName) ? rawName : null;
  const activeOverlay = `effective_date <= date('now') AND (expiration_date IS NULL OR expiration_date >= date('now'))`;

  // Every section below is an independent read (dutyStack/coverage/sanctions
  // already run their own internal steps concurrently) -- fetched together
  // with Promise.all instead of one D1 round trip at a time, since none of
  // these sections depends on another's result.
  const [actions, tempo, forcedLabor, extra, capped, metalsBaseline, dutyStack, { coverage, chartRows, groupInfo }, sanctions, retaliatoryMeasures, wroFindings, snapshot, sourceStates] = await Promise.all([
    c.env.DB.prepare(
      `SELECT * FROM trade_policy_actions WHERE countries LIKE '%"' || ?1 || '"%'
       ORDER BY publication_date DESC, document_number DESC LIMIT 100`
    )
      .bind(code)
      .all<PulseAction>()
      .catch(() => ({ results: [] as PulseAction[] })),

    // The json_each scan reads every notice (~9,000 rows); a country's monthly counts are kept for an hour.
    cachedAggregate(c.env, `country-tempo:${code}`, 60 * 60_000, async () => {
      const { results } = await c.env.DB.prepare(
        `SELECT strftime('%Y-%m', publication_date) AS month, COUNT(*) AS count
         FROM trade_policy_actions, json_each(countries) je
         WHERE je.value = ?1 GROUP BY month ORDER BY month`
      )
        .bind(code)
        .all<TempoPoint>();
      return results;
    })
      .then((results) => ({ results }))
      .catch(() => ({ results: [] as TempoPoint[] })),

    c.env.DB.prepare(
      `SELECT rate_pct AS ratePct, source_url AS sourceUrl, data_as_of AS asOf, legal_basis AS legalBasis
       FROM tariff_overlays WHERE program = 'sec301_forced_labor' AND country_scope = ?1 AND ${activeOverlay}`
    )
      .bind(code)
      .first<{ ratePct: number; sourceUrl: string; asOf: string; legalBasis: string }>()
      .catch(() => null),

    c.env.DB.prepare(
      `SELECT rate_pct AS ratePct, source_url AS sourceUrl, legal_basis AS legalBasis, data_as_of AS asOf
       FROM tariff_overlays WHERE program = 'sec338_canada' AND country_scope = ?1 AND ${activeOverlay}`
    )
      .bind(code)
      .all<{ ratePct: number; sourceUrl: string; legalBasis: string; asOf: string }>()
      .catch(() => ({ results: [] })),

    c.env.DB.prepare(
      `SELECT rate_pct AS ratePct, source_url AS sourceUrl, legal_basis AS legalBasis, data_as_of AS asOf
       FROM tariff_overlays WHERE program = 'sec232_metals_country_cap' AND country_scope = ?1 AND ${activeOverlay}`
    )
      .bind(code)
      .first<{ ratePct: number; sourceUrl: string; legalBasis: string; asOf: string }>()
      .catch(() => null),

    c.env.DB.prepare(
      `SELECT MAX(rate_pct) AS n FROM tariff_overlays
       WHERE program IN ('sec232_steel','sec232_aluminum','sec232_copper') AND country_scope IS NULL AND ${activeOverlay}`
    )
      .first<{ n: number | null }>()
      .catch(() => null),

    (async () => {
      const ownDefs = (COUNTRY_SAMPLE_HS6[code] ?? []).slice(0, 3);
      const own = await Promise.all(ownDefs.map(async (x) => ({ row: await resolveHs6(c.env, x.hs6), label: x.label })));
      const resolved = own.filter((x): x is { row: HtsCandidateRow; label: string } => !!x.row).map((x) => ({ htsno: x.row.htsno, label: x.label, row: x.row as HtsCandidateRow | null }));
      const generic = (resolved.length ? REPRESENTATIVE_HTS.filter((h) => GENERIC_WITH_OWN.has(h.htsno)) : REPRESENTATIVE_HTS).map((h) => ({ ...h, row: null as HtsCandidateRow | null }));
      return [...resolved, ...generic];
    })().then((samples) => Promise.all(
      samples.map(async ({ htsno, label, row }) => {
        try {
          const hts = row ?? (await getRateBearingHtsLine(c.env, htsno));
          if (!hts) return { htsno, label, description: null, totalPct: null, lines: [], error: 'This HTS line is not in the loaded schedule.' };
          const overlays = await getApplicableOverlays(c.env, htsno, code);
          const result = buildDutyStack(hts, code, null, overlays);
          return { htsno, label, description: hts.description, totalPct: result.totalPct, lines: result.lines, error: null };
        } catch {
          return { htsno, label, description: null, totalPct: null, lines: [], error: 'Could not compute this line right now.' };
        }
      })
    )),

    (async () => {
      const coverage = await getCountryCoverage(c.env, code).catch(() => null);
      const chartRows = coverage ? await getCountryChartRows(c.env, code).catch(() => []) : [];
      const groupInfo = await getCountryGroups(c.env, code).catch(() => null);
      return { coverage, chartRows, groupInfo };
    })(),

    // The same tally the Hard Power chart reads (every list's address text, matched to a country code), so one country never shows two
    // numbers on two pages, and each count carries the date of the list it came from.
    getSanctionTally(c.env)
      .then((tally) => {
        const row = tally.countries.find((r) => r.country === code);
        // A list with no rows was never loaded: its count is unknown, not zero.
        const loaded = (source: string) => tally.lists.find((l) => l.source === source)?.state !== 'not_loaded';
        const count = (source: string, n: number | undefined) => (code === 'US' || !loaded(source) ? null : (n ?? 0));
        const sdnCount = count('sdn', row?.bySource.sdn);
        return {
          sdnCount,
          cslCount: count('csl', row?.bySource.csl),
          unCount: count('un_sanctions', row?.bySource.un),
          ukCount: count('uk_sanctions', row?.bySource.uk),
          lists: tally.lists,
          note:
            code === 'US'
              ? 'Not counted for the United States: this measure counts listed parties with an address abroad.'
              : sdnCount === null
                ? 'Data unavailable: the OFAC SDN list has not loaded on this site, so no count is shown rather than a zero.'
                : 'Parties whose address or nationality text names this country, counted once per list (the same count as the Hard Power chart). Addresses are free text, so this is a text match, not a normalized country code.',
        };
      })
      .catch(() => ({ sdnCount: null, cslCount: null, unCount: null, ukCount: null, lists: [] as ListFreshness[], note: 'Could not count sanctioned parties right now.' })),

    countryName
      ? (async () => {
          const [{ results }, total] = await Promise.all([
            c.env.DB.prepare(
              `SELECT intervention_id, state_act_title, intervention_url, gta_evaluation, intervention_type, date_announced
               FROM gta_interventions
               WHERE EXISTS (SELECT 1 FROM json_each(implementing_jurisdictions) je WHERE json_extract(je.value, '$.iso') = ?2 OR json_extract(je.value, '$.name') = ?1)
               ORDER BY date_announced DESC LIMIT 10`
            )
              .bind(countryName, GTA_ISO3[code] ?? '-')
              .all()
              .catch(() => ({ results: [] })),
            c.env.DB.prepare(
              `SELECT COUNT(*) AS n FROM gta_interventions
               WHERE EXISTS (SELECT 1 FROM json_each(implementing_jurisdictions) je WHERE json_extract(je.value, '$.iso') = ?2 OR json_extract(je.value, '$.name') = ?1)`
            )
              .bind(countryName, GTA_ISO3[code] ?? '-')
              .first<{ n: number }>()
              .catch(() => null),
          ]);
          return { rows: results, total: total?.n ?? 0 };
        })()
      : Promise.resolve({ rows: [], total: 0 }),

    (async () => {
      const [{ results }, total] = await Promise.all([
        c.env.DB.prepare(
          `SELECT id, effective_date, merchandise, order_type, status, entity, remarks
           FROM wro_findings WHERE country_code = ?1 ORDER BY effective_date DESC LIMIT 20`
        )
          .bind(code)
          .all()
          .catch(() => ({ results: [] })),
        c.env.DB.prepare(`SELECT COUNT(*) AS n FROM wro_findings WHERE country_code = ?1`)
          .bind(code)
          .first<{ n: number }>()
          .catch(() => null),
      ]);
      return { rows: results, total: total?.n ?? 0 };
    })(),

    // Baseline region/income/capital/population/GDP facts (migration
    // 0022) -- the one section of this response that exists for every
    // country this app's globe can select, not just the ones with U.S.
    // trade-policy history. Missing for a handful of codes the World Bank
    // itself has no entry for (Taiwan, a few small/disputed territories);
    // null here, same as every other "not available" field in this route.
    c.env.DB.prepare(
      `SELECT region, income_level AS incomeLevel, capital_city AS capitalCity, population, population_year AS populationYear,
              gdp_usd AS gdpUsd, gdp_year AS gdpYear, source_url AS sourceUrl, last_updated AS lastUpdated
       FROM country_snapshot WHERE country_code = ?1`
    )
      .bind(code)
      .first<{
        region: string;
        incomeLevel: string;
        capitalCity: string | null;
        population: number | null;
        populationYear: string | null;
        gdpUsd: number | null;
        gdpYear: string | null;
        sourceUrl: string;
        lastUpdated: string;
      }>()
      .catch(() => null),

    // Whether the forced-labor and Global Trade Alert tables have ever loaded, so an empty result reads "data unavailable", never "none".
    loadSourcesFreshness(
      c.env,
      [
        { source: 'wro_findings', label: 'CBP Withhold Release Orders and Findings', table: 'wro_findings' },
        { source: 'gta', label: 'Global Trade Alert', table: 'gta_interventions' },
      ],
      undefined,
      14
    ).catch(() => [] as ListFreshness[]),
  ]);
  const wroSource = sourceStates.find((s) => s.source === 'wro_findings') ?? null;
  const gtaSource = sourceStates.find((s) => s.source === 'gta') ?? null;

  return c.json({
    code,
    // The query is capped at the newest 100; the monthly tempo counts every action, so its sum is the true total.
    actions: actions.results.map(slimAction),
    actionsTotal: tempo.results.reduce((n, m) => n + m.count, 0),
    tempo: tempo.results,
    tariffs: {
      forcedLabor: forcedLabor ? { ratePct: forcedLabor.ratePct, sourceUrl: forcedLabor.sourceUrl, asOf: forcedLabor.asOf, legalBasis: forcedLabor.legalBasis } : null,
      extra: extra.results.map((r) => ({ ratePct: r.ratePct, sourceUrl: r.sourceUrl, legalBasis: r.legalBasis, asOf: r.asOf, note: 'alcoholic beverages, dairy and motor vehicles only' })),
      capped: capped ? { ratePct: capped.ratePct, standardPct: metalsBaseline?.n ?? null, sourceUrl: capped.sourceUrl, legalBasis: capped.legalBasis, note: 'steel, aluminum and copper only' } : null,
    },
    dutyStack,
    exportControl: {
      status: coverage?.status ?? 'not_curated',
      notes: coverage?.notes ?? null,
      sourceUrl: coverage?.source_url ?? null,
      lastUpdated: coverage?.last_updated ?? null,
      rows: chartRows,
      // Country Groups (15 CFR 740 Supp. 1): null when none are loaded yet.
      countryGroups: groupInfo && groupInfo.asOf ? { groups: groupInfo.groups.map((g) => ({ code: g, label: GROUP_LABEL[g] ?? g })), asOf: groupInfo.asOf, sourceUrl: groupInfo.sourceUrl } : null,
    },
    sanctions,
    retaliatoryMeasures: {
      ...retaliatoryMeasures,
      source: gtaSource,
      note: countryName
        ? 'Independent research data from Global Trade Alert (globaltradealert.org), not a U.S. government source: measures this country has taken that GTA evaluates as harmful or likely-harmful to foreign commercial interests, affecting the United States, in roughly the last 3 years. Matched on GTA\'s own jurisdiction name, which can differ slightly from this country\'s display name.'
        : 'No country name provided, so this was skipped rather than matched against a bare 2-letter code.',
    },
    forcedLaborEnforcement: {
      ...wroFindings,
      source: wroSource,
      note: 'CBP Withhold Release Orders & Findings (Section 307, 19 U.S.C. 1307) naming this country: a different, broader and older program than the DHS UFLPA Entity List, which this app does not ingest in bulk. Includes historical as well as active orders; check the status on each.',
    },
    snapshot: snapshot
      ? {
          region: snapshot.region,
          incomeLevel: snapshot.incomeLevel,
          capitalCity: snapshot.capitalCity,
          population: snapshot.population,
          populationYear: snapshot.populationYear,
          gdpUsd: snapshot.gdpUsd,
          gdpYear: snapshot.gdpYear,
          sourceUrl: snapshot.sourceUrl,
          lastUpdated: snapshot.lastUpdated,
        }
      : null,
  });
});
