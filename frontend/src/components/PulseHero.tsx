import { lazy, Suspense, useEffect, useRef } from 'react';
import { useAfterPaint } from '../lib/motion';
import { HeroBackdrop } from './HeroBackdrop';
import type { NewsItem, PulseAction, PulseMarkets, PulseSummary } from '../types/pulse';
import { PulseCountryCard } from './PulseCountryCard';
import { COUNTRY_LABELS } from '../lib/pulseCountries';
import { PulseDelta } from './PulseDelta';
import { friendlyDate, plainSummary } from '../lib/pulsePlain';
// Loaded on its own so the map library and outlines don't slow the first paint.
const PulseGlobe = lazy(() => import('./PulseGlobe').then((m) => ({ default: m.PulseGlobe })));

const GlobePlaceholder = () => <div className="mx-auto aspect-square w-full max-w-[760px] rounded-full border border-hero-border" aria-hidden="true" />;

// A balanced centered stage: headline and figures on top, then three columns on wide screens (the top story, the globe, the latest notices),
// with the country chips under the globe. Below the xl breakpoint the columns stack: globe, chips, then the notices.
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
  // Choosing a country (from the globe, a chip or the list) opens its panel in the right-hand column; bring it into view.
  const sideRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!activeCountry) return;
    const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    sideRef.current?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  }, [activeCountry]);
  const breakdown = summary?.countryBreakdown ?? [];
  const top = breakdown.slice(0, 6);
  const others = Object.keys(COUNTRY_LABELS)
    .filter((c) => !top.some((t) => t.country === c))
    .sort((a, b) => COUNTRY_LABELS[a].localeCompare(COUNTRY_LABELS[b]));
  // Official notices only (general news lives under Headlines): the two newest after the lead, so both side panels are about the same height.
  const latest = recent
    .filter((a) => a.document_number !== lead?.document_number)
    .sort((x, y) => y.publication_date.localeCompare(x.publication_date))
    .slice(0, 2);
  const chip = (active: boolean) =>
    `rounded-full border px-3 py-1 text-[13px] font-semibold ${
      active ? 'border-hero-btn-bg bg-hero-btn-bg text-hero-btn-text' : 'border-hero-border text-hero-ink hover:border-hero-border-strong hover:bg-hero-card-bg'
    }`;
  const panel = 'border border-white/[0.13] bg-white/[0.04] text-left backdrop-blur-sm';

  return (
    <section className="stage stage-graphite relative isolate overflow-x-clip bg-hero-bg text-hero-ink">
      <HeroBackdrop />
      <div className="mx-auto max-w-[1280px] px-4 pb-12 pt-7 sm:pt-9">
        <header className="text-center">
          <h1 className="display text-[30px] leading-[1.08] sm:text-4xl lg:text-[42px]">New U.S. trade notices, mapped</h1>
          <p className="mx-auto mt-2 max-w-2xl text-[14px] leading-relaxed text-hero-ink-muted sm:text-base">
            Every country named in new U.S. government notices on tariffs, sanctions or export limits.
          </p>
        </header>

        <div className="mt-5 grid grid-cols-1 gap-x-8 gap-y-4 md:grid-cols-2 xl:grid-cols-[320px_minmax(0,1fr)_320px] xl:items-center">
          <div className="relative mx-auto w-full max-w-[600px] md:col-span-2 xl:col-span-1 xl:col-start-2 xl:row-start-1 xl:max-w-[min(640px,calc(100svh_-_250px))]">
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
              <div className="flex flex-wrap items-center justify-center gap-2 md:col-span-2 xl:col-span-1 xl:col-start-2 xl:row-start-2">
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

              {lead && (
                <a
                  href={lead.html_url}
                  target="_blank"
                  rel="noreferrer"
                  className={`${panel} flex flex-col border-t-2 border-t-[#e6c777] p-5 text-hero-ink no-underline xl:min-h-[270px] hover:border-white/30 hover:border-t-[#e6c777] xl:col-start-1 xl:row-start-1 xl:self-center`}
                >
                  <p className="text-[12px] font-semibold text-hero-ink-muted">Top U.S. trade action</p>
                  <p className="mt-2 font-serif text-[21px] font-semibold leading-snug">{lead.title}</p>
                  <p className="mt-3 text-[13px] leading-relaxed text-hero-ink-muted">{plainSummary(lead)}</p>
                  <p className="mt-auto pt-3 text-[12px] tabular-nums text-hero-ink-faint">
                    {lead.agency} · {friendlyDate(lead.publication_date)}
                  </p>
                </a>
              )}

              <div ref={sideRef} className="scroll-mt-28 xl:col-start-3 xl:row-start-1 xl:self-center">
                {activeCountry ? (
                  <div className="xl:max-h-[70svh] xl:overflow-y-auto">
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
                ) : (
                  latest.length > 0 && (
                    <section aria-label="Latest official notices" className={`${panel} p-5 xl:min-h-[270px]`}>
                      <div className="flex items-baseline justify-between gap-3">
                        <h2 className="font-sans text-[12px] font-semibold tracking-normal text-hero-ink-muted">Latest official notices</h2>
                        <button type="button" onClick={onSeeAll} className="text-[12px] text-hero-ink-faint underline hover:text-hero-ink">
                          All U.S. policy
                        </button>
                      </div>
                      <ul className="mt-2 divide-y divide-white/[0.1]">
                        {latest.map((a) => (
                          <li key={a.document_number} className="py-3 first:pt-2 last:pb-0">
                            <a href={a.html_url} target="_blank" rel="noreferrer" className="block font-serif text-[15px] leading-snug text-hero-ink no-underline hover:underline">
                              <span className="line-clamp-3">{a.title}</span>
                            </a>
                            <p className="mt-1 text-[12px] tabular-nums text-hero-ink-faint">
                              {a.agency} · {friendlyDate(a.publication_date)}
                            </p>
                          </li>
                        ))}
                      </ul>
                    </section>
                  )
                )}
              </div>
            </>
          )}
        </div>

        {summary ? (
          <dl className="mx-auto mt-8 grid max-w-3xl grid-cols-2 border-y border-white/[0.13] sm:grid-cols-4">
            {[
              { n: summary.last30, label: 'new notices in 30 days', delta: summary.trendPct },
              { n: breakdown.length, label: 'countries named', delta: null },
              { n: summary.openForComment, label: 'open for comment', delta: null },
              { n: activeMeasures ?? '…', label: 'measures in force', delta: null },
            ].map((f, i) => (
              <div key={f.label} className={`flex flex-col-reverse px-3 py-3 text-center ${i > 0 ? 'sm:border-l sm:border-white/[0.13]' : ''} ${i === 2 ? 'border-t border-white/[0.13] sm:border-t-0' : ''} ${i === 3 ? 'border-t border-white/[0.13] sm:border-t-0' : ''} ${i === 1 || i === 3 ? 'border-l border-white/[0.13]' : ''}`}>
                <dt className="mt-1 text-[12px] leading-tight text-hero-ink-muted">{f.label}</dt>
                <dd className="display text-[28px] leading-none tabular-nums sm:text-[32px]">
                  {f.n}
                  {f.delta !== null && f.delta !== undefined && (
                    <span className="ml-2 align-middle font-sans text-[12px] tracking-normal">
                      <PulseDelta change={f.delta} text={`${Math.abs(f.delta)}%`} className="font-semibold" />
                    </span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <div className="mt-8 min-h-[70px]" aria-hidden="true" />
        )}

        {summary && (
          <div className="mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[12px] text-hero-ink-faint">
            <span>{updatedText}</span>
            <button type="button" onClick={onRefresh} disabled={syncing} className="underline hover:text-hero-ink disabled:opacity-60">
              {syncing ? 'Checking…' : 'Check for updates'}
            </button>
            <button type="button" onClick={onExplore} className="btn-hero">
              Explore U.S. policy
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
