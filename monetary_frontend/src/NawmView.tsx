import { useEffect, useMemo, useState } from 'react';
import { api } from './api';
import { Plot } from './Plot';
import { useTheme } from './viz';
import { ModelMap } from './ModelMap';
import type { SavedRun, Scenario, ShockShape } from './types';

// One NAWM-II shock of model E (/api/nawm2/shocks): deterministic events, each decaying with NAWM-II's persistence
export interface ShockE { id: string; name: string; what: string; rho: number | null; sigma: number | null; tau: number | null; half_life_q: number | null;
  iid: boolean; shape: { q: number[]; circuit: number[]; nawm: number[] }; enters: { element: string; expr: string }[];
  events: { k: number; size: number; t: number }[]; active: boolean; path: { years: number[]; values: number[] } }
// E against the data (/api/nawm2/validation, backend/monetary/nawm2_validation.py: the thesis's validate.py with ngspice)
type Paths = Record<'rate' | 'inflation' | 'gdp', number[]>;
type Score = { corr: number; rmse: number; bias: number };
interface Variant { no_shocks: Paths; fitted: Paths; scores: { no_shocks: Record<string, Score>; fitted: Record<string, Score> };
  rel_rmse_2006_2014: Record<string, number>; windows: { name: string; source: string; from_q: number; to_q: number; sign: number; max: number; size: number; note: string }[];
  shock_paths: Record<string, number[]> }
interface ValE { quarters: string[]; year: number[]; data: Paths; ramp: number; variants: { E: Variant; E_shift: Variant } }
// what model E's map shows in its loop: the NAWM-II rule's target and neutral rate (nothing is run)
// (t_stop 3000: the run is shown over 2001-2025 like the lab's validation runs; the one shock entry turns on the disturbance arrow)
const E_SCENARIO = { target_pct: 1.9, r_star: 3.9, rate_pct: 3.9, step_pct: 0, kp: 0, ki: 0, kd: 0, closed: true, t_stop: 3000,
  shocks: [{ shock: 'shaped', size: 1, start: 600, length: 30 }] } as unknown as Scenario;
const E_RUN = { id: 0, label: 'Model E, validation run', scenario: E_SCENARIO, seconds: 2 } as unknown as SavedRun;
const scrollTo = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

// The NAWM-II validation page: model E (NAWM-II rewritten as a multiport circuit) next to the lab's own model. Analysis
// only, no tuning: how NAWM-II's equations became circuit elements, what changed from the lab's model, and how E did
// against euro-area data 2006-2025 (VALIDATION_E.md, 11 Dec 2026). The element list and the parameter changes are read
// from the netlist by the backend (/api/nawm2); the scores are the write-up's.

type Tag = 'NAWM-II' | 'approx' | 'own' | 'meas';
interface Row { name: string; tag: Tag; note: string; kind: string }
interface Param { name: string; base?: number; e?: number }
interface Summary {
  model: string; base_model: string; elements: number; tagged: Row[]; counts: Record<Tag, number>; untagged: string[];
  params: { changed: Param[]; only_e: Param[]; only_base: Param[]; events: Param[] };
  elements_only_e: string[]; elements_only_base: string[]; elb_used: boolean;
}

const TAG_INFO: Record<Tag, [string, string]> = {
  'NAWM-II': ['NAWM-II', 'An equation of NAWM-II (WP2200 / WP944), written as a circuit element'],
  approx: ['Approximated', 'The same mechanism as in NAWM-II, in a circuit form that is not the exact equation'],
  own: ['Own addition', 'No NAWM-II counterpart: buffers, dampers and inductors that let the circuit carry money and goods'],
  meas: ['Measurement', 'Only measures (GDP, HICP year on year, …); no feedback into the economy'],
};
const TAGS = Object.keys(TAG_INFO) as Tag[];

const tau = (rho: number) => -30 / Math.log(rho);
const f0 = (x: number) => x.toFixed(0);

// How one kind of NAWM-II equation becomes one kind of circuit element (from the netlist's own comments)
const TRANSLATION: [string, string, string, string][] = [
  ['Discrete quarters', 'Continuous time', '30 time units = 1 NAWM-II quarter; 120 = 1 year', 'Every quarterly coefficient below becomes a time constant'],
  ['Calvo price setting, ξ_H = 0.82 (WP2200 Tab. 5)', 'RC circuit R_P · C_P: the capacitor stores ln P', `C_P d lnP/dt = (ln P_target − ln P)/R_P + indexation, τ_P = −30/ln ξ_H = ${f0(tau(0.82))}`, 'The share of prices not reset per quarter becomes a charging time'],
  ['Calvo wage setting, ξ_W = 0.78', 'RC circuit R_W · C_W: ln W', `τ_W = −30/ln ξ_W = ${f0(tau(0.78))} (the lab model: 360)`, 'Same construction as prices'],
  ['Indexation χ_H = 0.23, χ_W = 0.37', 'Current source into the ln P / ln W node', 'χ π_C + (1 − χ) π_e', 'Past inflation and the perceived objective feed the stored log price'],
  ['Reset price = mark-up × marginal cost (WP944 eq. 31)', 'Behavioural source P_target', 'μ_P · W (1 + τ_Wf) / MPL · (1 + ε_H)', 'Prices come from costs, not from spending over goods'],
  ['Interest-rate rule with smoothing φ_R = 0.93 (WP2200 eq. 68)', 'Source B_PI into the low-pass R15 · C8', `τ_R = −30/ln φ_R = ${f0(tau(0.93))}; Δπ and Δy terms added after the filter`, 'The lagged rate R_{t−1} is the capacitor voltage'],
  ['Perceived inflation objective, ϖ = 0.06 (eq. 69)', 'First-order filter π_e', `τ = −30/ln(1 − ϖ) = ${f0(tau(0.94))}`, 'Stands in for expectations too: a circuit has no rational expectations'],
  ['Shock with persistence ρ (here a deterministic event)', 'Exponential decay after a 3-unit ramp', `τ = −30/ln ρ: risk premium ${f0(tau(0.97))}, technology ${f0(tau(0.92))}, export ${f0(tau(0.88))}, wage mark-up ${f0(tau(0.68))}, price mark-up ${f0(tau(0.59))}`, 'The policy shock η_R has no persistence: a one-quarter block'],
  ['Lagged variable x_{t−1}', 'First-order lag of 30 units', 'π_C,lag, y_gap,lag, habit C_{t−1}', 'One quarter of delay as one time constant'],
  ['Stocks: capital, loans, deposits, debt', 'Capacitors (integrators)', 'Capital C_K discharging through R_dep = 1/δ; loans C_loans through R_repay', 'Depreciation and repayment are leak resistors'],
  ['Goods market clearing Y = C + I + G + X − M (WP944 eq. 84)', 'Sum of currents at the goods node (Kirchhoff)', 'Y_demand, with an inventory term k_Yinv', 'Market clearing is a conservation law'],
  ['Adjustment costs: habit κ = 0.62, investment γ_I', 'Inductors', 'L_cons; L_Investment from τ_I = 480', 'Inertia of a flow becomes an inductance'],
];

// What changed between the lab's model (10 Dec 2026) and model E, by block (from the netlist comments and the diff)
const CHANGES: [string, string[]][] = [
  ['Policy rule', [
    'The PID rule (Kp, Ki, Kd with limits on the integral and derivative) and the hard-coded open-loop step 3.9 % → 3.4 % are gone. In their place is the NAWM-II rule (WP2200 eq. 68, posterior modes): R = smoothed[R* + φ_Π (π_C − π̄) + φ_Y y] + φ_ΔΠ Δπ + φ_ΔY Δy + η_R, with φ_R 0.93, φ_Π 2.74, φ_Y 0.03, φ_ΔΠ 0.04 and φ_ΔY 0.10. NAWM-II has no integral term.',
    'Smoothing: R15 goes from 207 to τ_R = 413 time units (φ_R = 0.93).',
  ]],
  ['Rates and banks', [
    'Deposit rate: R_Savings = max(R − R_mkup, 0) becomes R_D = R + ε_RP (WP2200 p. 10). The risk-premium shock enters here, and every spread (wholesale, long bonds, foreign bonds) is now measured against R_D instead of R.',
    'Banks: risk weights ω_L 0.71 → 0.83 and ω_F 0.71 → 0.96; household portfolio cost γ_h 0.2 → 0.036 (4 × 0.009 per quarter, Tab. 4); long-bond persistence ρ_R 0.865 → 0.93; long-bond stock 0.9 → 1.0 × B0.',
    'Foreign rate: from a constant 5.3 % to R_anchor + ω_F s0, equal to the domestic long yield in the steady state.',
    'The magnetic couplings KH1 (income – saving) and KH2 (long – short bonds) are removed: no NAWM-II counterpart.',
  ]],
  ['Prices and production', [
    'Price target: spending over goods (L_cons / HH_goods_supply) becomes mark-up × marginal cost (WP944 eq. 31). Prices now follow costs, so a demand shock moves output first.',
    'Labour demand: from revenue (B_mpl) to the hours N_req needed for the demanded output Y = C + I + G + X − M. With sticky prices, output is set by demand (WP944 sec. 2.2).',
    'Inflation measure: the filtered CPI becomes π_C, a quarterly average. Indexation is to the perceived objective π_e instead of the fixed π̄. Wage indexation χ_W 0.635 → 0.37; wage Calvo 360 → 121 units (ξ_W 0.78).',
  ]],
  ['Households and firms', [
    'Consumption Euler: the gap of the nominal savings rate to 2.4 % becomes the gap of the real rate R_D − π_e to its steady value; habit κ 0.564 → 0.62.',
    'Investment (Tobin\'s Q): the real retail rate R_retail − π_e replaces the nominal one, net investment is measured against trend growth, and τ_I goes from 240 to 480 (inductance L_I × 4, damping γ_Q × 2).',
  ]],
  ['Fiscal authority', [
    'Transfers: θ_T × taxes becomes s_TR × nominal GDP. Lump-sum taxes balance the budget each period (WP2200 sec. 2.1), with a small cash correction τ_T.',
    'Bond issuance: from 3 % of taxes plus coupons to an exogenous path with B/Y = 0.7 (growth π̄ + g_A).',
  ]],
  ['Foreign sector', [
    'Exports X_g × (1 + ε_X) with the export-preference shock. Imports stay constant: NAWM-II\'s CES import share and the Calvo import prices (ξ* = 0.58) are not in yet.',
  ]],
  ['Shocks and run', [
    'One "war" step is replaced by seven NAWM-II shocks as events with AR(1) decay: price mark-up ε_H, wage mark-up ε_W, risk premium ε_RP, monetary policy η_R, government spending ε_G, export preference ε_X and technology ε_A.',
    'A projection vintage t_v: with .step over t_v, each run is the projection made at that time (no later shocks).',
    'The netlist runs 30 years: about 15 years of run-in from the initial state (not at rest), then the scenario from t = 2400. The validation itself was run with an ngspice translation (validate.py), not in LTspice.',
  ]],
];


const num = (v: number | undefined) => v === undefined ? '' : Math.abs(v) >= 1e4 || (v !== 0 && Math.abs(v) < 1e-3) ? v.toExponential(3) : String(+v.toPrecision(6));

export function NawmView() {
  const t = useTheme();
  const [sum, setSum] = useState<Summary>();
  const [error, setError] = useState('');
  const [show, setShow] = useState<Tag | 'all'>('all');
  const [q, setQ] = useState('');
  useEffect(() => { api<Summary>('/nawm2').then(setSum).catch(e => setError(String(e.message ?? e))); }, []);
  const [shocks, setShocks] = useState<{ t_stop: number; scenario_start: number; shocks: ShockE[] }>();
  useEffect(() => { api<{ t_stop: number; scenario_start: number; shocks: ShockE[] }>('/nawm2/shocks').then(setShocks).catch(() => undefined); }, []);
  const [locate, setLocate] = useState<{ key: string; seq: number }>();
  const show_on_map = (ref: string) => { setLocate(l => ({ key: `I(${ref})`, seq: (l?.seq ?? 0) + 1 })); document.getElementById('nawm-overview')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  const [val, setVal] = useState<ValE>();
  useEffect(() => { api<ValE>('/nawm2/validation').then(setVal).catch(() => undefined); }, []);
  // the loop's input (the fitted shaped disturbances) and output (the validation graphs), from the validation run
  const preview = useMemo<ShockShape | undefined>(() => val && {
    years: val.year.map(y => y - 2001), shocks: Object.entries(val.variants.E_shift.shock_paths).filter(([, v]) => v.some(x => Math.abs(x) > 1e-9))
      .map(([id, values]) => ({ id, name: SOURCE_NAME[id] ?? id, kind: 'window', tau: null, values })) }, [val]);
  const outputs = useMemo(() => val && PANELS.map(p => ({ title: p.title, years: val.year, data: val.data[p.key], model: val.variants.E_shift.fitted[p.key] })), [val]);

  const rows = useMemo(() => (sum?.tagged ?? []).filter(r => (show === 'all' || r.tag === show)
    && (!q || `${r.name} ${r.note}`.toLowerCase().includes(q.toLowerCase()))), [sum, show, q]);
  const flagged = useMemo(() => (sum?.tagged ?? []).filter(r => /missing|check|omitted|no RE|instead of/i.test(r.note)), [sum]);
  const tagColor: Record<Tag, string> = { 'NAWM-II': t.sectors[0], approx: t.sectors[3], own: t.muted, meas: t.sectors[2] };

  return <div className="doc-page">
    <section className="panel">
      <h1>NAWM-II as a multiport model</h1>
      <p>Model E rewrites the ECB's New Area-Wide Model II (Coenen et al. 2018, WP2200; Christoffel et al. 2008, WP944) as an LTspice
        circuit with the same economic-engineering method as the lab's own model. It is <strong>an addition, not a replacement</strong>:
        the rest of the site keeps running and tuning the lab's model ({sum?.base_model ?? 'Model_Bank_20261210_Changes.net'}). This page
        shows how the NAWM-II equations become circuit elements, what was changed for that, and how far E gets against euro-area data.
        Analysis only: nothing here is tuned or simulated.</p>
      <p className="muted note">Model: {sum?.model ?? 'Model_Bank_20261211_E_NAWM2'} (in model/nawm2/, with VALIDATION_E.md, 11 Dec 2026).
        Each element of the netlist carries its NAWM-II reference; the counts and the element table below are read from it.</p>
    </section>

    <section id="nawm-overview" className="nawm-map-host">
      <h2>The model: overview</h2>
      <p className="muted note">Model E in the same figure as the control lab: the ECB's rule, the euro-area economy and the measured inflation in a loop.
        The shaped disturbances (red) go in; the output is the validation against euro-area data. Open the economy (+) for its agents and an agent for
        its circuit; click a flow, an effort or an element to plot it. The run is model E's validation run (natural-rate shift, fitted windows),
        2001–2025. Nothing here is tunable.</p>
      <ModelMap source="nawm2" scenario={E_SCENARIO} draft={E_SCENARIO} run={E_RUN} closed={true} locate={locate}
        shockPreview={preview} outputs={outputs} onDisturbance={() => scrollTo('nawm-shocks')} onOutput={() => scrollTo('nawm-validation')}/>
    </section>

    {shocks && <ShockSection data={shocks} onLocate={show_on_map}/>}

    <section className="panel">
      <h2>How much of E is NAWM-II</h2>
      {error && <p className="notice bad">{error}</p>}
      {sum && <>
        <div className="kpis">{TAGS.map(k => <button key={k} className={`kpi kpi-btn${show === k ? ' on' : ''}`} onClick={() => setShow(show === k ? 'all' : k)}
          style={{ borderLeft: `4px solid ${tagColor[k]}` }} aria-pressed={show === k}>
          <span>{TAG_INFO[k][0]}</span><strong>{sum.counts[k]} <em>of {sum.tagged.length}</em></strong><small>{TAG_INFO[k][1]}</small>
        </button>)}</div>
        <div className="tagbar" role="img" aria-label={TAGS.map(k => `${TAG_INFO[k][0]} ${sum.counts[k]}`).join(', ')}>
          {TAGS.map(k => <span key={k} style={{ flex: sum.counts[k], background: tagColor[k] }} title={`${TAG_INFO[k][0]}: ${sum.counts[k]}`}/>)}
        </div>
        <p className="muted note">{Math.round(100 * (sum.counts['NAWM-II'] + sum.counts.approx) / sum.tagged.length)} % of the tagged elements carry a NAWM-II mechanism
          ({sum.counts['NAWM-II']} as the equation, {sum.counts.approx} approximated). The {sum.counts.own} own elements are mostly the circuit's
          buffers and inductors; NAWM-II needs none, because it has no money or goods that must flow through a wire. Click a tile to filter the table.</p>
      </>}
    </section>

    <section className="panel">
      <h2>From equation to circuit</h2>
      <p className="muted note">The recurring translations. Time constants in time units (120 = 1 year), from τ = −30 / ln ρ for a quarterly persistence ρ.</p>
      <div className="table-wrap tall"><table className="data doc">
        <thead><tr><th>NAWM-II</th><th>Circuit element</th><th>Value</th><th>Meaning</th></tr></thead>
        <tbody>{TRANSLATION.map(r => <tr key={r[0]}>{r.map((c, i) => <td key={i}>{c}</td>)}</tr>)}</tbody>
      </table></div>
    </section>

    <section className="panel">
      <h2>What changed from the lab's model</h2>
      <p className="muted note">Model E starts from the lab's 10 Dec 2026 model (sticky prices) and replaces its blocks one by one with their NAWM-II form.</p>
      <div className="changes">{CHANGES.map(([block, items]) => <div key={block}>
        <h3>{block}</h3><ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
      </div>)}</div>
      {sum && <>
        <div className="grid2">
          <div>
            <h3>Parameters with a new value ({sum.params.changed.length})</h3>
            <div className="table-wrap"><table className="data">
              <thead><tr><th style={{ textAlign: 'left' }}>Parameter</th><th>Lab model</th><th>Model E</th></tr></thead>
              <tbody>{sum.params.changed.map(p => <tr key={p.name}><td style={{ textAlign: 'left' }}>{p.name}</td><td>{num(p.base)}</td><td>{num(p.e)}</td></tr>)}</tbody>
            </table></div>
          </div>
          <div>
            <h3>New in E ({sum.params.only_e.length} parameters, {sum.elements_only_e.length} elements)</h3>
            <div className="table-wrap"><table className="data">
              <thead><tr><th style={{ textAlign: 'left' }}>Parameter</th><th>Model E</th></tr></thead>
              <tbody>{sum.params.only_e.map(p => <tr key={p.name}><td style={{ textAlign: 'left' }}>{p.name}</td><td>{num(p.e)}</td></tr>)}</tbody>
            </table></div>
            <p className="muted note">Plus {sum.params.events.length} shock-event inputs (size and time per event). New elements: {sum.elements_only_e.join(', ')}.</p>
            <p className="muted note">Gone from the lab model: parameters {sum.params.only_base.map(p => p.name).join(', ')}; elements {sum.elements_only_base.join(', ')}.</p>
          </div>
        </div>
      </>}
    </section>

    <section className="panel">
      <h2>Every element and its NAWM-II reference</h2>
      <div className="row-actions doc-filter">
        <div className="chips">{(['all', ...TAGS] as const).map(k => <button key={k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>
          {k !== 'all' && <span className="dot" style={{ background: tagColor[k] }}/>}{k === 'all' ? 'All' : TAG_INFO[k][0]}</button>)}</div>
        <input type="search" placeholder="Search name or note" value={q} onChange={e => setQ(e.target.value)} aria-label="Search the elements"/>
      </div>
      <div className="table-wrap tall"><table className="data doc">
        <thead><tr><th>Element</th><th>Reference</th><th>Kind</th><th>Note in the netlist</th></tr></thead>
        <tbody>{rows.map(r => <tr key={r.name}><td><code>{r.name}</code></td>
          <td><span className="tag" style={{ borderColor: tagColor[r.tag], color: r.tag === 'own' ? undefined : tagColor[r.tag] }}>{TAG_INFO[r.tag][0]}</span></td>
          <td className="muted">{r.kind}</td><td>{r.note}</td></tr>)}</tbody>
      </table></div>
      {sum && <p className="muted note">{rows.length} of {sum.tagged.length} shown.</p>}
    </section>

    <ValidationSection val={val}/>

    <div className="grid2">
      <section className="panel">
        <h2>Is this a fair comparison with NAWM-II?</h2>
        <p>Not like for like. NAWM-II's in-sample path equals the data by construction, because its shocks are Kalman-smoothed;
          the data line is also the NAWM-II line. The only fair benchmark is NAWM-II's out-of-sample forecast accuracy for 2006Q1–2014Q4
          (WP2200 sec. 4.5, Fig. 13). There the relative RMSE is "substantially lower than unity" for the rate and the GDP deflator, and close
          to one for GDP growth at long horizons. The paper gives the exact values only in a figure.</p>
        <p>E with the shift comes close on GDP (0.83), but is worse on inflation (1.17) and on the rate (0.85, where NAWM-II is clearly lower).
          E's numbers are an in-sample fit with fitted shock sizes, not real forecasts, so they flatter E. E is also tested on HICP, while WP2200 uses the GDP deflator.</p>
      </section>
      <section className="panel">
        <h2>Where E still misses</h2>
        <ul>
          <li>The rate never gets near zero after 2015: there is no lower bound and no asset purchases, and the rule's level stays too high (bias +2.2 pp, even with the shift).</li>
          <li>The 2022–23 hike overshoots: a model peak of about 9 % against 4 % in the data.</li>
          <li>Inflation in 2006–14 is weak: the model misses the 2008 oil peak and the 2013–14 disinflation.</li>
          <li>A government spending shock still crowds investment in, while in NAWM-II it crowds it out.</li>
          {sum && !sum.elb_used && <li>The netlist's comment mentions a floor R_ELB on the rate, but no element uses R_ELB: the rate in E has no lower bound, which matches the first point.</li>}
        </ul>
        <p><strong>Conclusion.</strong> E with a natural-rate shift is the best LTspice version so far on all three series: roughly comparable to NAWM-II on GDP,
          but clearly behind on the interest rate and inflation.</p>
      </section>
    </div>

    {flagged.length > 0 && <section className="panel">
      <h2>Open points the netlist flags itself</h2>
      <p className="muted note">Elements whose note says something is missing, omitted or still to check.</p>
      <ul>{flagged.map(r => <li key={r.name}><code>{r.name}</code>: {r.note}</li>)}</ul>
    </section>}
  </div>;
}

// The NAWM-II shocks of model E: what each does, where it enters, and its shape. The shocks are deterministic: an event
// of a set size at a set time, decaying with NAWM-II's persistence (the netlist), or a window (the validation).
function ShockSection({ data, onLocate }: { data: { t_stop: number; scenario_start: number; shocks: ShockE[] }; onLocate: (ref: string) => void }) {
  const t = useTheme();
  const col = (i: number) => t.sectors[i % t.sectors.length];
  const ar = data.shocks.filter(s => !s.iid);
  const active = data.shocks.filter(s => s.active);
  const y0 = data.scenario_start / 120;
  const fmt = (v: number | null, d = 2) => v === null ? 'n/a' : v.toFixed(d);
  return <section className="panel" id="nawm-shocks">
    <h2>The shocks and their shapes</h2>
    <p>Model E has seven of NAWM-II's shocks: the ones that matter most for GDP, inflation and the rate. Here they are <strong>deterministic</strong>:
      a shock is an event with a set size at a set time (or, in the validation below, a window over the quarters the narrative gives), not a random draw.
      What is kept from NAWM-II is the shape: a quarter after an event a fraction ρ of it is left, ρ² after two, and so on. The circuit has
      no quarters, so an event is a <strong>3-unit ramp followed by an exponential decay</strong> with time constant τ = −30 / ln ρ
      (30 time units = 1 quarter): at every whole quarter it equals ρ^k exactly. The monetary policy shock has no persistence in NAWM-II, so it is a one-quarter block.</p>
    <Plot title="All shapes: one event of each shock (share of its first value)" height={300} xName="quarters" data={[
      ...ar.map((s, i) => ({ type: 'scatter', mode: 'lines', name: s.name, x: s.shape.q, y: s.shape.circuit, line: { color: col(i), width: 2.5 },
        hovertemplate: `${s.name}<br>quarter %{x:.1f}: %{y:.2f}<extra></extra>` })),
      ...data.shocks.filter(s => s.iid).map(s => ({ type: 'scatter', mode: 'lines', name: s.name, x: s.shape.q, y: s.shape.circuit,
        line: { color: t.ink2, width: 2, dash: 'dot' } })),
    ]} layout={{ xaxis: { title: { text: 'quarters after the event' } }, yaxis: { title: { text: 'share of the first value' }, range: [0, 1.05] } }}/>
    <p className="muted note">The risk premium lasts years (half-life almost 23 quarters), the mark-ups fade within one or two. Turning the risk premium
      around in 2009 therefore takes an event of the opposite sign: decay alone is too slow.</p>
    <div className="nawm-shocks">{data.shocks.map((s, i) => <div key={s.id} className="nawm-shock">
      <h3>{s.name}</h3>
      <p>{s.what}</p>
      <Plot title={`${s.name}: one event`} height={180} xName="quarters" data={[
        { type: 'scatter', mode: 'lines', name: 'Circuit', x: s.shape.q, y: s.shape.circuit, line: { color: s.iid ? t.ink2 : col(ar.indexOf(s)), width: 2.5 } },
        { type: 'scatter', mode: 'markers', name: 'NAWM-II', x: s.shape.nawm.map((_, k) => k), y: s.shape.nawm, marker: { color: t.ink, size: 5 } }]}
        layout={{ margin: { l: 40, r: 8, t: 24, b: 34 }, xaxis: { title: { text: 'quarters' } }, yaxis: { range: [0, 1.08] } }}/>
      <table className="data doc"><tbody>
        <tr><td>NAWM-II ρ</td><td>{s.iid ? 'none (one quarter)' : fmt(s.rho)}{s.id === 'eps_G' ? ' (assumed)' : ''}</td></tr>
        <tr><td>Circuit τ</td><td>{s.tau === null ? 'one quarter (30)' : `${s.tau.toFixed(0)} time units`}</td></tr>
        <tr><td>Half-life</td><td>{s.half_life_q === null ? 'n/a' : `${s.half_life_q.toFixed(1)} quarters`}</td></tr>
        <tr><td>Enters at</td><td>{s.enters.map(x => <button key={x.element} className="linkish" onClick={() => onLocate(x.element)}>{x.element.replace(/_/g, ' ')}</button>)}</td></tr>
        <tr><td>Events in the netlist</td><td>{s.active ? s.events.filter(e => e.size !== 0).map(e => `${e.size} at year ${(e.t / 120).toFixed(2)}`).join(', ') : 'none (all sizes 0)'}</td></tr>
      </tbody></table>
      <button className="ghost" onClick={() => onLocate(s.id)}>Show in the model</button>
    </div>)}</div>
    {active.length > 0 && <Plot title="The shocks the netlist schedules" height={240} xName="year of the run" data={active.map((s, i) => ({
      type: 'scatter', mode: 'lines', name: s.name, x: s.path.years, y: s.path.values, line: { color: col(i), width: 2.5 } }))}
      layout={{ xaxis: { title: { text: 'year of the run' }, range: [y0 - 1, Math.min(data.t_stop / 120, y0 + 8)] }, yaxis: { title: { text: 'shock value (model units)' } },
        shapes: [{ type: 'line', x0: y0, x1: y0, yref: 'paper', y0: 0, y1: 1, line: { color: t.muted, dash: 'dot', width: 1 } }] }}/>}
    {active.length > 0 && <p className="muted note">The netlist's run is {(data.t_stop / 120).toFixed(0)} years: about {y0.toFixed(0)} years of run-in, then the scenario
      from year {y0.toFixed(0)} (dotted line). Successive events of the same shock add up, each with its own decay.</p>}
  </section>;
}

// E against euro-area data 2006-2025: the figures of the thesis's validate.py / validation_E_2006_2025.png, made here from
// the runs of nawm2_validation.py (data, model E, model E with the natural-rate shift; grey band: WP2200's forecast sample)
const PANELS: { key: 'rate' | 'inflation' | 'gdp'; title: string; data: string }[] = [
  { key: 'rate', title: '3-month rate (%)', data: '3-month Euribor' },
  { key: 'inflation', title: 'HICP inflation, year on year (%)', data: 'HICP' },
  { key: 'gdp', title: 'Real GDP growth, year on year (%)', data: 'real GDP' },
];
const SOURCE_NAME: Record<string, string> = { eps_X: 'Export preference ε_X', eps_RP: 'Risk premium ε_RP', eps_A: 'Technology ε_A', eps_H: 'Price mark-up ε_H',
  eta_R: 'Monetary policy η_R', eps_G: 'Government ε_G', eps_W: 'Wage mark-up ε_W', rstar: 'Natural rate shift' };

function ValidationSection({ val }: { val?: ValE }) {
  const t = useTheme();
  const [withShift, setWithShift] = useState(true);
  if (!val) return <section className="panel" id="nawm-validation"><h2>Against the data, 2006–2025</h2><p className="muted">Loading the validation runs…</p></section>;
  const E = val.variants.E, S = val.variants.E_shift, V = withShift ? S : E;
  const band = [{ type: 'rect', xref: 'x', yref: 'paper', x0: val.year[0], x1: 2015, y0: 0, y1: 1, fillcolor: t.band, line: { width: 0 }, layer: 'below' },
    { type: 'line', xref: 'paper', x0: 0, x1: 1, y0: 0, y1: 0, line: { color: t.axis, width: 1 } }];
  const fmt = (v: number) => v.toFixed(2);
  return <section className="panel" id="nawm-validation">
    <h2>Against the data, 2006–2025</h2>
    <p>The thesis's validation (validate.py), run here with ngspice. The policy rule is on. The shocks are deterministic windows from the narrative:
      the GFC, the sovereign crisis, oil, COVID and the energy shock, each fixed in timing and sign. Their sizes are fitted by bounded least squares on the
      quarterly paths for 2006Q1–2025Q4: the rate in levels, inflation and GDP growth demeaned, with weights 1, 2 and 2. "Natural-rate shift" adds a
      persistent fall in r* in the rule and in the consumption and investment equations for 2009–2021 (WP2200 eq. 68). The run starts 20 years
      earlier from the netlist's initial state. Data: ECB Data Portal.</p>
    <div className="grid3">{PANELS.map(p => <Plot key={p.key} title={p.title} height={300} xName="year" unit="%" data={[
      { type: 'scatter', mode: 'lines', name: 'Euro-area data (= NAWM-II in sample)', x: val.year, y: val.data[p.key], line: { color: t.ink, width: 2.8 } },
      { type: 'scatter', mode: 'lines', name: 'Model E', x: val.year, y: E.fitted[p.key], line: { color: t.sectors[0], width: 2 } },
      { type: 'scatter', mode: 'lines', name: 'Model E + natural-rate shift', x: val.year, y: S.fitted[p.key], line: { color: t.sectors[1], width: 2 } },
    ]} layout={{ shapes: band, legend: { orientation: 'h', y: -0.22 }, margin: { l: 44, r: 10, t: 30, b: 70 } }}/>)}</div>
    <p className="muted note">Grey band: 2006–2014, the WP2200 forecast sample. The data line is also NAWM-II's in-sample path: its shocks are estimated from these data.</p>
    <div className="table-wrap"><table className="data">
      <thead><tr><th style={{ textAlign: 'left' }}>Model</th>{PANELS.map(p => <th key={p.key}>Correlation · {p.data}</th>)}{PANELS.map(p => <th key={p.key + 'r'}>Rel. RMSE 2006–14 · {p.data}</th>)}</tr></thead>
      <tbody>{([['E, no shocks', E, true], ['E', E, false], ['E + natural-rate shift', S, false]] as [string, Variant, boolean][]).map(([n, v, ns]) => <tr key={n}>
        <td style={{ textAlign: 'left' }}>{n}</td>{PANELS.map(p => <td key={p.key}>{fmt((ns ? v.scores.no_shocks : v.scores.fitted)[p.key].corr)}</td>)}
        {PANELS.map(p => ns ? <td key={p.key + 'r'}>–</td> : <td key={p.key + 'r'} className={v.rel_rmse_2006_2014[p.key] < 1 ? 'good-num' : ''}>{fmt(v.rel_rmse_2006_2014[p.key])}</td>)}</tr>)}</tbody>
    </table></div>
    <p className="muted note">Relative RMSE: the model's error over 2006–2014 divided by that of a flat line at the data's mean; below 1 the model beats the flat line.</p>

    <h3>The fitted shocks</h3>
    <div className="segmented small-seg" role="group" aria-label="Which fit">
      <button className={!withShift ? 'active' : ''} onClick={() => setWithShift(false)}>Model E</button>
      <button className={withShift ? 'active' : ''} onClick={() => setWithShift(true)}>E + natural-rate shift</button>
    </div>
    <Plot title="Shock windows as fitted (model units)" height={300} xName="year" data={Object.entries(V.shock_paths).filter(([, v]) => v.some(x => Math.abs(x) > 1e-9)).map(([k, v], i) => ({
      type: 'scatter', mode: 'lines', name: SOURCE_NAME[k] ?? k, x: val.year, y: v, line: { color: t.sectors[i % t.sectors.length], width: 2.2, shape: 'hv' } }))}
      layout={{ shapes: band, legend: { orientation: 'h', y: -0.2 }, yaxis: { title: { text: 'shock value' } } }}/>
    <div className="table-wrap"><table className="data doc">
      <thead><tr><th>Window</th><th>Shock</th><th>Quarters</th><th>Size</th><th>Bound</th><th>What it stands for</th></tr></thead>
      <tbody>{V.windows.map(w => <tr key={w.name}><td><code>{w.name}</code></td><td>{SOURCE_NAME[w.source] ?? w.source}</td>
        <td>{val.quarters[w.from_q]}–{val.quarters[w.to_q]}</td><td>{w.size.toFixed(4)}</td>
        <td>{w.sign > 0 ? `0 … ${w.max}` : w.sign < 0 ? `−${w.max} … 0` : `±${w.max}`}{Math.abs(Math.abs(w.size) - w.max) < 1e-6 ? ' (at the bound)' : ''}</td><td>{w.note}</td></tr>)}</tbody>
    </table></div>
    <p className="muted note">Each window is a plateau over its quarters with {val.ramp}-unit ramps at both ends. Timing and sign come from the narrative
      (WP2200's historical decomposition and the ECB's accounts); only the size is fitted.</p>
  </section>;
}
