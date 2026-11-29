import { lazy, Suspense, useEffect, useRef } from 'react';
import { useAfterPaint } from '../lib/motion';
import { HeroBackdrop } from './HeroBackdrop';
import type { NewsItem, PulseAction, PulseMarkets, PulseSummary } from '../types/pulse';
import { PulseCountryCard } from './PulseCountryCard';
import { COUNTRY_LABELS } from '../lib/pulseCountries';
import { friendlyDate } from '../lib/pulsePlain';
// Loaded on its own so the map library and outlines don't slow the first paint.
const PulseGlobe = lazy(() => import('./PulseGlobe').then((m) => ({ default: m.PulseGlobe })));

const GlobePlaceholder = () => <div className="mx-auto aspect-square w-full max-w-[760px] rounded-full border border-hero-border" aria-hidden="true" />;

// The globe is the hero: large and centered, with a small headline and a slim row of figures above it and the news set quietly in the
// corners, so nothing competes with it. Below the xl breakpoint (and on phones) the news drops under the globe instead of overlapping it.
// The "graphite" look (index.css .stage-graphite, PulseGlobe look="graphite") is the front page's own; other globes keep theirs.
export function PulseHero({
  summary,
  markets,
  activeMeasures,
  activeCountry,
  onCountry,
  onClearCountry,
  onSeeAll,
  recent,
  news,
  lead,
  onExplore,
  updatedText,
  syncing,
  onRefresh,
}: {
  summary: PulseSummary | null;
  markets: PulseMarkets | null;
  activeMeasures: number | null;
  activeCountry: string | null;
  onCountry: (code: string) => void;
  onClearCountry: () => void;
  onSeeAll: () => void;
  recent: PulseAction[];
  news: NewsItem[];
  lead: PulseAction | null; // the top story
  onExplore: () => void;
  updatedText: string;
  syncing: boolean;
  onRefresh: () => void;
}) {
  // The globe (map library, outlines and its draw loop) starts after the first paint, so the headline and numbers are what the browser paints first.
  const globeReady = useAfterPaint();
  // Choosing a country (from the globe, a chip or the list) opens its panel; bring it into view, since the chips sit below the globe.
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!activeCountry) return;
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    cardRef.current?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  }, [activeCountry]);
  const breakdown = summary?.countryBreakdown ?? [];
  const top = breakdown.slice(0, 6);
  const others = Object.keys(COUNTRY_LABELS)
    .filter((c) => !top.some((t) => t.country === c))
    .sort((a, b) => COUNTRY_LABELS[a].localeCompare(COUNTRY_LABELS[b]));
  // Official notices only (general news lives under Headlines), the lead first, then the two newest others.
  const latest = recent
    .filter((a) => a.document_number !== lead?.document_number)
    .sort((x, y) => y.publication_date.localeCompare(x.publication_date))
    .slice(0, 2);
  const figures = summary
    ? [
        { n: summary.last30, label: 'new notices in 30 days' },
        { n: breakdown.length, label: 'countries named' },
        { n: summary.openForComment, label: 'open for comment' },
        { n: activeMeasures ?? '…', label: 'measures in force' },
      ]
    : [];
  const chip = (active: boolean) =>
    `rounded-full border px-3 py-1 text-[13px] font-semibold ${
      active ? 'border-hero-btn-bg bg-hero-btn-bg text-hero-btn-text' : 'border-hero-border text-hero-ink hover:border-hero-border-strong hover:bg-hero-card-bg'
    }`;
  const noticeCard = 'block border border-white/15 bg-black/35 p-3 text-left text-hero-ink no-underline backdrop-blur-sm hover:border-white/40';

  return (
    <section className="stage stage-graphite relative isolate overflow-x-clip bg-hero-bg text-hero-ink">
      <HeroBackdrop />
      <div className="relative mx-auto max-w-[1500px] px-4 pb-10 pt-5 sm:pt-7">
        <header className="relative z-10 text-center">
          <h1 className="display text-xl font-medium leading-tight text-hero-ink/90 sm:text-2xl">New U.S. trade notices, mapped</h1>
          <p className="mx-auto mt-1 max-w-xl text-[12px] leading-snug text-hero-ink-faint sm:text-[13px]">
            Every country named in new U.S. government notices on tariffs, sanctions or export limits.
          </p>
          {summary ? (
            <dl className="mx-auto mt-3 flex max-w-xl justify-center divide-x divide-hero-divider">
              {figures.map((f) => (
                <div key={f.label} className="flex min-w-0 flex-1 flex-col-reverse px-2 text-center">
                  <dt className="mt-1 text-[10.5px] leading-tight text-hero-ink-faint sm:text-[11.5px]">{f.label}</dt>
                  <dd className="text-lg font-semibold tabular-nums leading-none text-hero-ink/90 sm:text-xl">{f.n}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <div className="mt-3 min-h-[40px]" aria-hidden="true" />
          )}
        </header>

        <div className="relative mx-auto mt-1 w-full max-w-[760px] xl:max-w-[min(1000px,calc((100svh_-_112px)*1.3))]">
          {summary && globeReady ? (
            <Suspense fallback={<GlobePlaceholder />}>
              <PulseGlobe breakdown={breakdown} activeCountry={activeCountry} onSelect={onCountry} look="graphite" />
            </Suspense>
          ) : (
            <GlobePlaceholder />
          )}
        </div>

        {summary && (
          <>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              <button type="button" onClick={() => onCountry('US')} aria-pressed={activeCountry === 'US'} className={chip(activeCountry === 'US')}>
                United States
              </button>
              {top.map((b) => (
                <button key={b.country} type="button" onClick={() => onCountry(b.country)} aria-pressed={activeCountry === b.country} className={chip(activeCountry === b.country)}>
                  {COUNTRY_LABELS[b.country] ?? b.country} <span className="tabular-nums opacity-70">{b.count}</span>
                </button>
              ))}
              <select
                aria-label="Choose another country"
                value=""
                onChange={(e) => e.target.value && onCountry(e.target.value)}
                className="border border-hero-border bg-hero-bg px-2 py-1 text-[13px] font-semibold text-hero-ink"
              >
                <option value="">More countries…</option>
                {others.map((c) => (
                  <option key={c} value={c}>
                    {COUNTRY_LABELS[c]}
                  </option>
                ))}
              </select>
            </div>

            {activeCountry && (
              <div ref={cardRef} className="mt-4 scroll-mt-28 text-left xl:absolute xl:right-4 xl:top-28 xl:z-30 xl:mt-0 xl:max-h-[70svh] xl:w-[380px] xl:overflow-y-auto">
                <PulseCountryCard
                  code={activeCountry}
                  count={breakdown.find((b) => b.country === activeCountry)?.count ?? 0}
                  rank={(() => {
                    const i = breakdown.findIndex((b) => b.country === activeCountry);
                    return i >= 0 ? i + 1 : null;
                  })()}
                  summary={summary}
                  markets={markets}
                  actions={recent}
                  news={news}
                  onSeeAll={onSeeAll}
                  onClose={onClearCountry}
                />
              </div>
            )}

            <aside aria-label="Top story and latest notices" className={`mt-6 grid gap-3 md:grid-cols-3 xl:mt-0 xl:block ${activeCountry ? 'xl:hidden' : ''}`}>
              {lead && (
                <a href={lead.html_url} target="_blank" rel="noreferrer" className={`${noticeCard} xl:absolute xl:left-4 xl:top-[40%] xl:w-[290px]`}>
                  <p className="text-[11.5px] font-semibold text-hero-ink-faint">Top U.S. trade action</p>
                  <p className="mt-1 line-clamp-3 font-serif text-[15px] font-semibold leading-snug">{lead.title}</p>
                  <p className="mt-1.5 text-[11.5px] tabular-nums text-hero-ink-faint">
                    {lead.agency} · {friendlyDate(lead.publication_date)}
                  </p>
                </a>
              )}
              {latest.length > 0 && (
                <div className="grid gap-3 md:col-span-2 md:grid-cols-2 xl:absolute xl:right-4 xl:top-[40%] xl:flex xl:w-[290px] xl:flex-col">
                  {latest.map((a) => (
                    <a key={a.document_number} href={a.html_url} target="_blank" rel="noreferrer" className={noticeCard}>
                      <p className="text-[11.5px] font-semibold text-hero-ink-faint">Latest notice</p>
                      <p className="mt-1 line-clamp-3 font-serif text-[15px] font-semibold leading-snug">{a.title}</p>
                      <p className="mt-1.5 text-[11.5px] tabular-nums text-hero-ink-faint">
                        {a.agency} · {friendlyDate(a.publication_date)}
                      </p>
                    </a>
                  ))}
                </div>
              )}
            </aside>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[12px] text-hero-ink-faint">
              <span>{updatedText}</span>
              <button type="button" onClick={onRefresh} disabled={syncing} className="underline hover:text-hero-ink disabled:opacity-60">
                {syncing ? 'Checking…' : 'Check for updates'}
              </button>
              <button type="button" onClick={onExplore} className="btn-hero">
                Explore U.S. policy
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
