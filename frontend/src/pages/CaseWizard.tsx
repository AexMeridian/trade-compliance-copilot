import { useEffect, useState } from 'react';
import { OwnershipNote } from '../components/OwnershipNote';
import { useNavigate, useParams } from 'react-router-dom';
import type { CaseFile, OriginComponent, PartyRole } from '../types/case';
import { getCase, submitClassification, submitOrigin, submitScreening, submitDetermination } from '../lib/api';
import { ReasoningPanel } from '../components/ReasoningPanel';
import { ScreeningRedFlags } from '../components/ScreeningRedFlags';
import { agoText } from '../lib/pulsePlain';

const STEPS = ['Classification', 'Origin', 'Screening', 'Determination'] as const;

// Landing.tsx's "How a case works" section explains the four modules before
// someone ever starts a case; this is the piece Lee's audit found missing --
// the actual step forms below use real trade-compliance jargon (RVC, ECCN,
// EAR99, NLR) with nothing on the page explaining it, so a newcomer who
// clicked straight through from a sample case link lands in the jargon with
// no equivalent gentle landing.
const JARGON: [string, string][] = [
  ['HTS / Schedule B', 'The numeric codes that classify a product for import (HTS) or export (Schedule B) duty and statistics purposes.'],
  ['RVC', 'Regional Value Content: the percent of a good’s value that must originate in the USMCA region for it to qualify for preferential tariff treatment under certain rules.'],
  ['Tariff shift', 'A USMCA origin rule met when a non-originating component’s HTS classification changes enough (e.g. a different chapter or heading) during production in the region.'],
  ['ECCN', 'Export Control Classification Number: the code that says which export controls (if any) apply to an item under the Commerce Control List.'],
  ['EAR99', 'The default classification for items subject to the Export Administration Regulations but not listed under a specific ECCN. Usually no license is required.'],
  ['NLR', 'No License Required: the export can proceed without a BIS export license for the stated destination and end use.'],
  ['De minimis (Section 321)', 'The $800 exemption from duty and entry for low-value shipments (19 U.S.C. 1321). It has been suspended for all shipments from all countries since 2025-08-29 (CBP rule of 2026-06-24, indefinite), and the statute ends it on 2027-07-01. Every shipment now pays duty and the entry fee.'],
];

function JargonGuide() {
  return (
    <details className="card mb-6 px-4 py-3 text-sm">
      <summary className="cursor-pointer font-semibold text-ink">New to trade compliance terms? Start here</summary>
      <dl className="mt-3 space-y-2">
        {JARGON.map(([term, def]) => (
          <div key={term}>
            <dt className="font-medium text-ink">{term}</dt>
            <dd className="text-ink-muted">{def}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

export function CaseWizard() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [caseFile, setCaseFile] = useState<CaseFile | null>(null);
  const [activeStep, setActiveStep] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!id) return;
    getCase(id)
      .then((r) => {
        setCaseFile(r.case_file);
        const step =
          r.case_file.classification.status !== 'complete'
            ? 0
            : r.case_file.origin.status !== 'complete'
              ? 1
              : r.case_file.screening.status !== 'complete'
                ? 2
                : 3;
        setActiveStep(step);
      })
      .catch((e) => setLoadError((e as Error).message));
  }, [id]);

  if (!id || loadError) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-16">
        <p className="border border-stop/30 bg-stop-soft px-3 py-2 text-sm text-stop">
          {loadError ? `Couldn't load this case. (${loadError})` : 'No case selected.'}
        </p>
      </div>
    );
  }
  if (!caseFile) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-16">
        <p className="card py-6 text-center text-sm text-ink-faint">Loading case…</p>
      </div>
    );
  }

  const stepDone = [
    caseFile.classification.status === 'complete',
    caseFile.origin.status === 'complete',
    caseFile.screening.status === 'complete',
    caseFile.determination.status === 'complete',
  ];

  return (
    <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 px-4 py-12 sm:grid-cols-[11rem_1fr] sm:gap-10">
      <nav className="pt-1">
        <ol>
          {STEPS.map((label, i) => {
            const state = activeStep === i ? 'active' : stepDone[i] ? 'done' : 'pending';
            return (
              <li key={label}>
                <button
                  type="button"
                  disabled={i > 0 && !stepDone[i - 1]}
                  onClick={() => setActiveStep(i)}
                  className="flex w-full items-start gap-3 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <span className="flex flex-col items-center">
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center border tabular-nums text-xs ${
                        state === 'active'
                          ? 'border-accent text-accent'
                          : state === 'done'
                            ? 'border-clear bg-clear-soft text-clear'
                            : 'border-hairline-strong text-ink-muted'
                      }`}
                    >
                      {state === 'done' ? '✓' : i + 1}
                    </span>
                    {i < STEPS.length - 1 && <span className="my-0.5 h-7 w-px bg-hairline-strong" />}
                  </span>
                  <span className={`pt-0.5 text-sm ${state === 'active' ? 'font-medium text-accent' : state === 'done' ? 'text-ink' : 'text-ink-muted'}`}>
                    {label}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <div>
        <JargonGuide />
        {error && <p className="mb-4 border border-stop/30 bg-stop-soft px-3 py-2 text-sm text-stop">{error}</p>}
        {activeStep === 0 && (
          <ClassificationStep
            caseFile={caseFile}
            onDone={(cf) => {
              setCaseFile(cf);
              setActiveStep(1);
            }}
            onError={setError}
          />
        )}
        {activeStep === 1 && (
          <OriginStep
            caseFile={caseFile}
            onDone={(cf) => {
              setCaseFile(cf);
              setActiveStep(2);
            }}
            onError={setError}
          />
        )}
        {activeStep === 2 && (
          <ScreeningStep
            caseFile={caseFile}
            onDone={(cf) => {
              setCaseFile(cf);
              setActiveStep(3);
            }}
            onError={setError}
          />
        )}
        {activeStep === 3 && (
          <DeterminationStep
            caseFile={caseFile}
            onDone={(cf) => {
              setCaseFile(cf);
              navigate(`/case/${id}/report`);
            }}
            onError={setError}
          />
        )}
      </div>
    </div>
  );
}

function StepShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h1 className="display text-2xl text-ink">{title}</h1>
      <div className="mt-4">{children}</div>
    </div>
  );
}

function ClassificationStep({ caseFile, onDone, onError }: { caseFile: CaseFile; onDone: (c: CaseFile) => void; onError: (e: string | null) => void }) {
  const [description, setDescription] = useState(caseFile.classification.product_description || '');
  const [loading, setLoading] = useState(false);
  const c = caseFile.classification;

  async function submit() {
    if (!description.trim()) return;
    setLoading(true);
    onError(null);
    try {
      const { classification } = await submitClassification(caseFile.id, description);
      onDone({ ...caseFile, classification });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <StepShell title="Classification">
      <label className="block text-sm text-ink-muted">
        Describe the product in your own words
        <textarea
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
          maxLength={2000}
          className="mt-1.5 w-full border border-hairline-strong bg-paper-raised px-3 py-2 text-sm text-ink outline-none focus:border-accent"
          placeholder="e.g. A rechargeable handheld cordless vacuum cleaner with a HEPA filter"
        />
      </label>
      <button type="button" onClick={submit} disabled={loading} className="btn-primary mt-3">
        {loading ? 'Classifying…' : 'Classify product'}
      </button>

      {c.status === 'complete' && c.selected_code && (
        <div className="mt-6 border-t border-hairline pt-4">
          <div className="tabular-nums text-lg text-ink">{c.selected_code}</div>
          <div className="text-sm text-ink-muted">{c.reasoning?.summary}</div>
          {c.ambiguous && (
            <p className="mt-2 border border-review/30 bg-review-soft px-3 py-2 text-sm text-review">Ambiguous with: {c.ambiguous_alternatives.join(', ')}</p>
          )}
          {c.cross_reference_code && (
            <p className="mt-2 text-sm text-ink-muted">
              Cross-reference ({c.direction === 'import' ? 'Schedule B' : 'HTS'}): <span className="tabular-nums">{c.cross_reference_code}</span>
            </p>
          )}
          {c.reasoning && <ReasoningPanel reasoning={c.reasoning} />}
        </div>
      )}
    </StepShell>
  );
}

function OriginStep({ caseFile, onDone, onError }: { caseFile: CaseFile; onDone: (c: CaseFile) => void; onError: (e: string | null) => void }) {
  const [components, setComponents] = useState<OriginComponent[]>(
    caseFile.origin.components.length ? caseFile.origin.components : [{ description: '', origin_country: '', value_pct: null }],
  );
  const [assembly, setAssembly] = useState(caseFile.origin.final_assembly_country ?? '');
  const [loading, setLoading] = useState(false);
  const o = caseFile.origin;

  function updateComponent(i: number, patch: Partial<OriginComponent>) {
    setComponents((prev) => prev.map((comp, idx) => (idx === i ? { ...comp, ...patch } : comp)));
  }

  async function submit() {
    setLoading(true);
    onError(null);
    try {
      const { origin } = await submitOrigin(caseFile.id, components, assembly);
      onDone({ ...caseFile, origin });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <StepShell title="Origin / USMCA eligibility">
      <div className="space-y-3">
        {components.map((comp, i) => (
          <div key={i} className="grid grid-cols-[1fr_6rem_5rem] gap-2">
            <input
              value={comp.description}
              onChange={(e) => updateComponent(i, { description: e.target.value })}
              placeholder="Component description"
              className="border border-hairline-strong bg-paper-raised px-2 py-1.5 text-sm outline-none focus:border-accent"
            />
            <input
              value={comp.origin_country}
              onChange={(e) => updateComponent(i, { origin_country: e.target.value.toUpperCase() })}
              placeholder="ISO country"
              maxLength={2}
              className="border border-hairline-strong bg-paper-raised px-2 py-1.5 text-sm tabular-nums outline-none focus:border-accent"
            />
            <input
              type="number"
              value={comp.value_pct ?? ''}
              onChange={(e) => updateComponent(i, { value_pct: e.target.value === '' ? null : Number(e.target.value) })}
              placeholder="% value"
              className="border border-hairline-strong bg-paper-raised px-2 py-1.5 text-sm tabular-nums outline-none focus:border-accent"
            />
          </div>
        ))}
        <button
          type="button"
          onClick={() => setComponents((prev) => [...prev, { description: '', origin_country: '', value_pct: null }])}
          className="text-sm text-accent hover:underline"
        >
          Add component
        </button>
      </div>

      <label className="mt-4 block text-sm text-ink-muted">
        Final assembly country (ISO code)
        <input
          value={assembly}
          onChange={(e) => setAssembly(e.target.value.toUpperCase())}
          maxLength={2}
          className="mt-1.5 block w-24 border border-hairline-strong bg-paper-raised px-2 py-1.5 tabular-nums text-sm outline-none focus:border-accent"
        />
      </label>

      <button type="button" onClick={submit} disabled={loading} className="btn-primary mt-4">
        {loading ? 'Assessing…' : 'Assess origin'}
      </button>

      {o.status === 'complete' && (
        <div className="mt-6 border-t border-hairline pt-4">
          <div className="text-lg text-ink">{o.qualifies === null ? 'Indeterminate' : o.qualifies ? 'Qualifies for USMCA' : 'Does not qualify for USMCA'}</div>
          <div className="text-sm text-ink-muted">{o.reasoning?.summary}</div>
          {o.rvc_calculated_pct !== null && o.rvc_threshold_pct !== null && (
            <p className="mt-1 tabular-nums text-sm">
              RVC {o.rvc_calculated_pct}% against a {o.rvc_threshold_pct}% threshold
            </p>
          )}
          {o.reasoning && <ReasoningPanel reasoning={o.reasoning} />}
        </div>
      )}
    </StepShell>
  );
}

function ScreeningStep({ caseFile, onDone, onError }: { caseFile: CaseFile; onDone: (c: CaseFile) => void; onError: (e: string | null) => void }) {
  const [parties, setParties] = useState<{ role: PartyRole; name: string }[]>(
    caseFile.screening.parties.length
      ? caseFile.screening.parties.map((p) => ({ role: p.role, name: p.input_name }))
      : [
          { role: 'seller', name: '' },
          { role: 'buyer', name: '' },
        ],
  );
  const [deemedExport, setDeemedExport] = useState(caseFile.screening.deemed_export_flagged);
  const [loading, setLoading] = useState(false);
  const s = caseFile.screening;

  function updateParty(i: number, patch: Partial<{ role: PartyRole; name: string }>) {
    setParties((prev) => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
  }

  async function submit() {
    const filled = parties.filter((p) => p.name.trim());
    if (filled.length === 0) return;
    setLoading(true);
    onError(null);
    try {
      const { screening } = await submitScreening(caseFile.id, filled, deemedExport);
      onDone({ ...caseFile, screening });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <StepShell title="Party screening">
      <div className="space-y-2">
        {parties.map((p, i) => (
          <div key={i} className="grid grid-cols-[7rem_1fr] gap-2">
            <select
              value={p.role}
              onChange={(e) => updateParty(i, { role: e.target.value as PartyRole })}
              className="border border-hairline-strong bg-paper-raised px-2 py-1.5 text-sm outline-none focus:border-accent"
            >
              <option value="buyer">Buyer</option>
              <option value="seller">Seller</option>
              <option value="intermediary">Intermediary</option>
            </select>
            <input
              value={p.name}
              onChange={(e) => updateParty(i, { name: e.target.value })}
              placeholder="Party name"
              maxLength={200}
              className="border border-hairline-strong bg-paper-raised px-2 py-1.5 text-sm outline-none focus:border-accent"
            />
          </div>
        ))}
        <button
          type="button"
          onClick={() => setParties((prev) => [...prev, { role: 'intermediary', name: '' }])}
          className="text-sm text-accent hover:underline"
        >
          Add party
        </button>
      </div>

      <label className="mt-4 flex items-start gap-2 text-sm text-ink-muted">
        <input type="checkbox" checked={deemedExport} onChange={(e) => setDeemedExport(e.target.checked)} className="mt-0.5" />
        <span>
          This transaction may involve sharing controlled technology, source code or technical data with a foreign national employee or contractor, a{' '}
          <span className="text-ink">"deemed export"</span> under the EAR/ITAR, license-relevant even if nothing physically crosses a border.
        </span>
      </label>

      <button type="button" onClick={submit} disabled={loading} className="btn-primary mt-4">
        {loading ? 'Screening…' : s.status === 'complete' ? 'Re-screen parties' : 'Screen parties'}
      </button>

      {s.status === 'complete' && (
        <div className="mt-6 space-y-4 border-t border-hairline pt-4">
          {s.screened_at && (
            <p className="text-xs text-ink-faint">
              Screened {agoText(s.screened_at)}. Watchlists change; if this case sits for a while before acting on it, re-screen rather than trust a stale
              result.
            </p>
          )}
          {s.parties.map((p, i) => (
            <div key={i}>
              <div className="text-sm font-semibold text-ink">
                {p.role}: {p.input_name}
              </div>
              {p.ownership && <OwnershipNote hint={p.ownership} />}
              {p.matches.length === 0 && <div className="text-sm text-ink-faint">No candidate matches above threshold.</div>}
              {p.matches.map((m, j) => (
                <div key={j} className="mt-1 border-l-2 border-hairline-strong pl-3">
                  <div className="text-sm">
                    <span className="tabular-nums">{m.matched_name}</span>{' '}
                    <span className={m.verdict === 'true_match' ? 'text-stop' : m.verdict === 'inconclusive' ? 'text-review' : 'text-ink-faint'}>
                      {m.verdict.replace('_', ' ')}
                    </span>{' '}
                    <span className="text-ink-faint">
                      ({m.matched_list}, score {m.match_score.toFixed(2)})
                    </span>
                  </div>
                  {m.token_sort_score !== undefined && m.jaro_winkler_score !== undefined && (
                    <div className="text-xs text-ink-faint">
                      Matched on {m.matched_via === 'alias' ? 'an alias' : 'the primary name'}. Token-sort {m.token_sort_score.toFixed(2)}, Jaro-Winkler{' '}
                      {m.jaro_winkler_score.toFixed(2)}.
                    </div>
                  )}
                  <div className="text-sm text-ink-muted">{m.risk_memo}</div>
                </div>
              ))}
            </div>
          ))}
          <ScreeningRedFlags />
        </div>
      )}
    </StepShell>
  );
}

function DeterminationStep({ caseFile, onDone, onError }: { caseFile: CaseFile; onDone: (c: CaseFile) => void; onError: (e: string | null) => void }) {
  const [loading, setLoading] = useState(false);
  const [destination, setDestination] = useState(caseFile.determination.destination_country ?? '');
  const [declaredValue, setDeclaredValue] = useState(caseFile.determination.declared_value_usd?.toString() ?? '');
  const [entryDate, setEntryDate] = useState(caseFile.determination.entry_date ?? '');
  const [transportMode, setTransportMode] = useState<string>(caseFile.determination.transport_mode ?? 'unknown');
  const isExport = caseFile.direction === 'export';

  async function submit() {
    if (isExport && !destination.trim()) return;
    setLoading(true);
    onError(null);
    try {
      const { determination } = await submitDetermination(caseFile.id, {
        destinationCountry: isExport ? destination : undefined,
        declaredValueUsd: !isExport && declaredValue.trim() ? Number(declaredValue) : undefined,
        entryDate: !isExport && entryDate ? entryDate : undefined,
        transportMode: !isExport ? transportMode : undefined,
      });
      onDone({ ...caseFile, determination });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <StepShell title="Final determination">
      <p className="text-sm text-ink-muted">
        Combines classification, origin, and screening results into a {caseFile.direction === 'import' ? 'duty estimate' : 'license determination'}.
      </p>
      {isExport && (
        <label className="mt-3 block text-sm text-ink-muted">
          Destination country (ISO code)
          <input
            value={destination}
            onChange={(e) => setDestination(e.target.value.toUpperCase())}
            maxLength={2}
            placeholder="e.g. DE"
            className="mt-1.5 block w-24 border border-hairline-strong bg-paper-raised px-2 py-1.5 tabular-nums text-sm outline-none focus:border-accent"
          />
        </label>
      )}
      {!isExport && (
        <label className="mt-3 block text-sm text-ink-muted">
          Declared value in USD (optional)
          <input
            type="number"
            min="0"
            step="0.01"
            value={declaredValue}
            onChange={(e) => setDeclaredValue(e.target.value)}
            placeholder="e.g. 4500.00"
            className="mt-1.5 block w-40 border border-hairline-strong bg-paper-raised px-2 py-1.5 tabular-nums text-sm outline-none focus:border-accent"
          />
          <span className="mt-1 block text-xs text-ink-faint">Adds a dollar duty figure and the entry fees. Section 321 de minimis is suspended, so no value is treated as exempt. Leave blank for a percentage-only estimate.</span>
        </label>
      )}
      {!isExport && (
        <div className="mt-3 flex flex-wrap gap-x-6 gap-y-3">
          <label className="block text-sm text-ink-muted">
            Date of entry (optional)
            <input
              type="date"
              value={entryDate}
              onChange={(e) => setEntryDate(e.target.value)}
              className="mt-1.5 block border border-hairline-strong bg-paper-raised px-2 py-1.5 tabular-nums text-sm outline-none focus:border-accent"
            />
            <span className="mt-1 block max-w-xs text-xs text-ink-faint">Duty rates and fees follow the entry date. Blank means today, U.S. Eastern time.</span>
          </label>
          <label className="block text-sm text-ink-muted">
            Mode of transport
            <select
              value={transportMode}
              onChange={(e) => setTransportMode(e.target.value)}
              className="mt-1.5 block border border-hairline-strong bg-paper-raised px-2 py-1.5 text-sm outline-none focus:border-accent"
            >
              <option value="unknown">Not sure</option>
              <option value="ocean">Ocean</option>
              <option value="air">Air</option>
              <option value="land">Land (truck or rail)</option>
            </select>
            <span className="mt-1 block max-w-xs text-xs text-ink-faint">The harbor maintenance fee applies to ocean cargo only.</span>
          </label>
        </div>
      )}
      <button type="button" onClick={submit} disabled={loading || (isExport && !destination.trim())} className="btn-primary mt-3">
        {loading ? 'Computing…' : 'Run determination and view report'}
      </button>
    </StepShell>
  );
}
