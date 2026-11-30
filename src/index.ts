import { Hono } from 'hono';
import type { MiddlewareHandler } from 'hono';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import type { Env } from './types/env.js';
import { casesRoute } from './routes/cases.js';
import { classificationRoute } from './routes/classification.js';
import { originRoute } from './routes/origin.js';
import { screeningRoute } from './routes/screening.js';
import { determinationRoute } from './routes/determination.js';
import { pulseRoute } from './routes/pulse.js';
import { scheduled } from './scheduled.js';
import { ClaudeDailyCapError, ClaudeUnavailableError } from './lib/anthropic.js';
import { UNAVAILABLE_MESSAGE } from './lib/modelSpend.js';
import { limitOrAllow, secondsUntilUtcMidnight, withinVisitorQuota } from './lib/abuse.js';
import { servePage } from './pages.js';
import { edgeCache } from './lib/edgeCache.js';
import { dbCache } from './lib/dbCache.js';
import { conditionalGet, FEED_PATHS } from './routes/pulse/feeds.js';
import { changesRss } from './routes/pulse/watch.js';
import { normalizeFilters } from './lib/feed.js';
import { normalizeCountries } from './lib/power/compute.js';
import { countryCacheKey, feedCacheable, pulseCacheKey } from './lib/pulse/cacheKeys.js';
import { KNOWN_COUNTRY_CODES } from './lib/pulse/country.js';

const app = new Hono<{ Bindings: Env }>();

// Send plain-HTTP visitors to HTTPS (the request URL keeps the scheme the client used). Skipped on localhost so
// local development still works.
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  if (url.protocol === 'http:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    url.protocol = 'https:';
    return c.redirect(url.toString(), 301);
  }
  await next();
});

// No legitimate request to this API is larger than a few kilobytes of JSON; refusing big bodies early keeps a
// single client from making the Worker read and parse megabytes.
app.use('/api/*', bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.json({ error: 'That request is too large.' }, 413) }));

// Baseline hardening headers on every API response (static pages get theirs
// from frontend/public/_headers). API responses are JSON/XML, never framed.
app.use('/api/*', secureHeaders({ crossOriginResourcePolicy: 'same-site', xFrameOptions: 'DENY', referrerPolicy: 'no-referrer', strictTransportSecurity: 'max-age=31536000; includeSubDomains' }));

// The Pulse read API is public and unauthenticated. Per-IP cap so one client
// can't run the site out of its Workers request quota or hammer D1; a real
// reader makes a handful of calls per visit, far under this.
app.use('/api/pulse/*', async (c, next) => {
  const key = c.req.header('cf-connecting-ip') ?? 'unknown';
  if (!(await limitOrAllow(c.env.PULSE_RATE_LIMITER, key))) {
    c.header('Retry-After', '30');
    return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
  }
  return next();
});

// Slow-changing, comparatively expensive reads are cached at the edge for 5 minutes
// (see lib/edgeCache.ts for why, and which endpoints must NOT be listed here).
// Each key is built from only the parameters the endpoint reads (lib/pulse/cacheKeys.ts), so junk or out-of-range query strings
// share one entry instead of minting new ones (every miss reads thousands of rows).
const EDGE_CACHED = ['connections', 'convergence', 'related', 'tariffs', 'sanctions', 'gta', 'wro', 'cofer', 'tic', 'recent-listings', 'export-control-chart', 'active-measures', 'live-arcs'];
for (const p of EDGE_CACHED) app.use(`/api/pulse/${p}`, edgeCache(300, pulseCacheKey(p)));
// Large scans with tiny answers over data that changes weekly (coverage) or once a year (NATO spending): held much longer.
app.use('/api/pulse/coverage', edgeCache(21600, pulseCacheKey('coverage')));
app.use('/api/pulse/nato-defense', edgeCache(86400, pulseCacheKey('nato-defense')));
// Everyday prices, customs receipts and travel advisories change at most daily; tariff lookups change only with the overlay table.
for (const p of ['everyday', 'advisories', 'csms', 'hts-search', 'duty']) app.use(`/api/pulse/${p}`, edgeCache(3600, pulseCacheKey(p)));
// The home page's policy feed is read on every visit. A keyword search (`q`) is a text scan with free input, so it is left uncached.
const feedCache = edgeCache(300, pulseCacheKey('feed'));
const feedDbCache = dbCache(600, pulseCacheKey('feed'));
app.use('/api/pulse/feed', (c, next) => (feedCacheable(new URL(c.req.url)) ? feedCache(c, (() => feedDbCache(c, next)) as typeof next) : next()));
// A country page costs ~15,000 rows read uncached and there are ~170 of them (a crawler can visit them all), so it is held for an hour.
// A code that is not a country is turned away before it reaches the database or the cache.
app.use('/api/pulse/country/*', async (c, next) => {
  const code = (c.req.path.split('/').pop() ?? '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || !KNOWN_COUNTRY_CODES.has(code)) return c.json({ error: 'Unknown country code.' }, 404);
  return next();
});
app.use('/api/pulse/country/*', edgeCache(3600, countryCacheKey));
app.use('/api/pulse/country/*', dbCache(21600, countryCacheKey));
// Startup calls made by every page view (and the header ticker): short windows keep a burst of visitors to one read per window.
app.use('/api/pulse/home', edgeCache(300, pulseCacheKey('home')));
app.use('/api/pulse/today', edgeCache(1800, pulseCacheKey('today')));
app.use('/api/pulse/dashboard/*', edgeCache(1800, pulseCacheKey('dashboard')));
for (const p of ['markets', 'news', 'summary', 'tempo']) app.use(`/api/pulse/${p}`, edgeCache(300, pulseCacheKey(p)));
// Sanctions lists reload weekly and this scans all four tables, so it is held at the edge for six hours.
app.use('/api/pulse/sanction-counts', edgeCache(21600, pulseCacheKey('sanction-counts')));
app.use('/api/pulse/data-status', edgeCache(300, pulseCacheKey('data-status')));
app.use('/api/pulse/stats', edgeCache(21600, pulseCacheKey('stats')));
// Weekly country indicators: the key is the validated, sorted country list, so odd query strings cannot mint cache entries.
app.use('/api/pulse/un-alignment', edgeCache(3600, pulseCacheKey('un-alignment')));
app.use('/api/pulse/power', edgeCache(3600, (url) => `${url.origin}${url.pathname}?countries=${normalizeCountries(url.searchParams.get('countries')).join(',')}`));
// Shared, database-backed layer behind the edge cache (see lib/dbCache.ts): the edge copy is per data center and lost when an instance
// recycles, so these were rebuilt many times a day. One row read replaces thousands. Windows match how often each source changes.
const DB_CACHED: [string, number][] = [
  ['connections', 3600], ['convergence', 3600], ['related', 3600], ['tariffs', 3600], ['recent-listings', 1800], ['live-arcs', 1800],
  ['sanctions', 21600], ['gta', 21600], ['wro', 21600], ['cofer', 21600], ['tic', 21600], ['export-control-chart', 21600],
  ['everyday', 3600], ['un-alignment', 21600], ['home', 600], ['stats', 21600],
];
for (const [p, ttl] of DB_CACHED) app.use(`/api/pulse/${p}`, dbCache(ttl, pulseCacheKey(p)));

// Feeds are polled by readers around the clock, so they get a longer edge window, a cache
// key built from the validated query (junk or reordered parameters share one entry), and
// If-None-Match / If-Modified-Since -> 304. conditionalGet is registered first so it wraps
// the cache and also answers hits.
const feedCacheKey = (url: URL) => {
  const parsed = normalizeFilters((name) => url.searchParams.get(name));
  return parsed.ok ? `${url.origin}${url.pathname}${parsed.canonical ? `?${parsed.canonical}` : ''}` : url.toString();
};
for (const p of FEED_PATHS) {
  app.use(`/api/pulse/${p}`, conditionalGet);
  app.use(`/api/pulse/${p}`, edgeCache(600, feedCacheKey));
}

// Short, stable feed addresses for readers and for sharing. Forwarded in-process (not
// redirected) so there is no extra hop; the forwarded request still passes the rate limiter.
// The daily sanctions/screening list changes as a feed (the file is committed by the list sync, so this reads no database).
app.get('/changes.xml', (c) => changesRss(new URL(c.req.url).origin));

const FEED_ALIASES: Record<string, string> = { '/rss.xml': 'rss', '/atom.xml': 'atom', '/feed.json': 'feed.json' };
for (const [alias, target] of Object.entries(FEED_ALIASES)) {
  app.get(alias, (c) => {
    const url = new URL(c.req.url);
    url.pathname = `/api/pulse/${target}`;
    return app.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
  });
}

// Public Pulse reads are safe for a browser to reuse for a minute (switching tabs
// or reopening a country re-asks for the same data). Routes that know better set
// their own Cache-Control first (e.g. /home, /connections); this only fills the gap.
app.use('/api/pulse/*', async (c, next) => {
  await next();
  if (c.req.method === 'GET' && c.res.status === 200 && !c.res.headers.has('Cache-Control')) {
    c.res.headers.set('Cache-Control', 'public, max-age=60');
  }
});

const CLAUDE_CALLING_SUFFIXES = ['/classification', '/origin', '/screening', '/determination'];

// This is a public demo Worker with no auth in front of it, and these 4
// routes are the only ones that call the Anthropic API -- without a limit
// here, a bot finding the URL could hammer them and run up unbounded Claude
// spend on the deploying account's key. Every other route (health check,
// case reads, samples) is a plain D1 read and stays unthrottled.
//
// The daily ceiling across everyone (CLAUDE_DAILY_CAP, default 300 Claude calls per UTC day) is counted where each call is made
// (claimClaudeCall in lib/anthropic.ts), after the case and the request body have been checked, so invalid requests cannot use
// it up and a multi-party screening counts once per call it really makes.
app.use('/api/cases/*', async (c, next) => {
  // Case links are bearer links: reading them is capped per visitor too, so ids cannot be scanned quickly.
  if (c.req.method === 'GET') {
    if (!(await limitOrAllow(c.env.PULSE_RATE_LIMITER, `cases:${c.req.header('cf-connecting-ip') ?? 'unknown'}`))) {
      c.header('Retry-After', '30');
      return c.json({ error: 'Too many requests. Please wait a moment and try again.' }, 429);
    }
  }
  if (c.req.method === 'POST' && CLAUDE_CALLING_SUFFIXES.some((s) => c.req.path.endsWith(s))) {
    const key = c.req.header('cf-connecting-ip') ?? 'unknown';
    if (!(await limitOrAllow(c.env.CLAUDE_RATE_LIMITER, key))) {
      c.header('Retry-After', '60');
      return c.json({ error: 'Rate limit exceeded. Please wait a moment before trying again.' }, 429);
    }
    // One visitor cannot use up the shared daily cap: each gets a daily allowance (the owner's DEMO_TOKEN skips it).
    if (!(await withinVisitorQuota(c.env, key, c.req.header('x-demo-token')))) {
      c.header('Retry-After', String(secondsUntilUtcMidnight()));
      return c.json({ error: 'You have reached the daily limit for AI-assisted checks from this connection. It resets at midnight UTC.' }, 429);
    }
    // The shared example cases are read-only: re-running a step on one would overwrite it for every visitor.
    const caseId = c.req.path.split('/')[3] ?? '';
    const sample = await c.env.DB.prepare('SELECT is_sample FROM cases WHERE id = ?1').bind(caseId).first<{ is_sample: number }>().catch(() => null);
    if (sample?.is_sample === 1) {
      return c.json({ error: 'This is a shared example case and cannot be changed. Start a new case to run your own.' }, 403);
    }
  }
  return next();
});

// The only two routes that let an anonymous visitor write a row: creating a calculator case and saving
// a citable snapshot. A modest per-IP cap keeps a bot from burning the database's daily write allowance.
const limitWrites: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (c.req.method === 'POST') {
    if (!(await limitOrAllow(c.env.WRITE_RATE_LIMITER, c.req.header('cf-connecting-ip') ?? 'unknown'))) {
      c.header('Retry-After', '60');
      return c.json({ error: 'Too many requests. Please wait a minute and try again.' }, 429);
    }
  }
  return next();
};
app.use('/api/cases', limitWrites);
app.use('/api/pulse/snapshots', limitWrites);
app.use('/api/pulse/sync', limitWrites);

app.route('/api/cases', casesRoute);
app.route('/api/cases', classificationRoute);
app.route('/api/cases', originRoute);
app.route('/api/cases', screeningRoute);
app.route('/api/cases', determinationRoute);
app.route('/api/pulse', pulseRoute);

// Reaches the database (one row), so a monitor sees an outage or a used-up daily quota instead of a constant "ok".
app.get('/api/health', async (c) => {
  try {
    await c.env.DB.prepare('SELECT 1').first();
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true });
  } catch {
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: false }, 503);
  }
});

// Without this, an uncaught exception (a D1 outage, a quota day, anything
// unexpected) falls through to Hono's default handler: a bare "Internal
// Server Error" text response, which lib/api.ts's request() can't parse as
// JSON and therefore reports as a generic, unhelpful message everywhere it's
// surfaced. This keeps every route's error contract the same ({ error }, as
// json) and logs the real cause to the Worker's own log instead of the client.
// Everything that is not an API route and not a static file is a page of the app (or an address that is not).
app.get('*', servePage);

app.onError((err, c) => {
  if (err instanceof ClaudeUnavailableError) {
    c.header('Retry-After', '3600');
    return c.json({ error: UNAVAILABLE_MESSAGE[err.reason] }, 503);
  }
  if (err instanceof ClaudeDailyCapError) {
    return c.json({ error: 'The calculator has reached its daily capacity for AI-assisted checks. Please try again tomorrow.' }, 503);
  }
  console.error(err);
  return c.json({ error: 'Something went wrong on our end. Please try again shortly.' }, 500);
});

export default {
  fetch: app.fetch,
  scheduled,
};
