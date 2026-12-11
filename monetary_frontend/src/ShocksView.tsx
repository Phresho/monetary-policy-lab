import { useEffect, useMemo, useState } from 'react';
import { Chart, Line, Marker } from './Chart';
import { api } from './api';
import { Catalogue, Comparison, EpisodeGap, SavedRun, Scenario, ShockCatalogue, ShockInfo, ShockShape, ShockWindow, ValidationInfo } from './types';
import { seriesColor, useTheme, withAlpha } from './viz';

// The Shocks tab: the NAWM-II structural shocks as shaped, deterministic disturbances at named ports of the model
// (backend/monetary/shocks.py, after Documents/Thesis/Shocks_NAWM-II_2008_GFC.md). Each shock state x is an RC
// circuit (AR(1): C = 1, leak R = tau_rho = -30/ln rho) charged by a smooth plateau of innovation; iid shocks are the
// plateau itself. The tab holds the 2006-2025 validation against euro-area data (validation.py), the shape of every
// shock in the scenario, the innovation windows, the 2008/09 preset, the shocked run against its baseline and the catalogue.

const Q = 30;   // time units per NAWM-II quarter

function yearGrowth(t: number[], y: number[], t0: number, year = 1): number {
  const a = t0 + Q + 120 * (year - 1);
  const avg = (lo: number, hi: number) => { const v = y.filter((_, i) => t[i] >= lo && t[i] < hi); return v.reduce((s, x) => s + x, 0) / (v.length || 1); };
  return 100 * (avg(a, a + 120) / avg(a - 120, a) - 1);
}
function rateCut(t: number[], r: number[], t0: number): number {
  const before = Math.max(...r.filter((_, i) => t[i] >= t0 - Q && t[i] <= t0));
  const after = Math.min(...r.filter((_, i) => t[i] >= t0 && t[i] <= t0 + 240));
  return 100 * (after - before);   // series in %, so bp
}
const unitText = (c?: ShockInfo) => c?.unit === 'sigma' ? 'σ' : c?.unit ?? '';
const fmt = (v: number | null | undefined, d = 2) => v == null || !Number.isFinite(v) ? '–' : v.toFixed(d);
// a gap per episode counts as a miss above these (% points): rate, GDP growth, inflation
const MISS: Record<string, number> = { rate: 1.0, gdp: 1.5, inflation: 1.5 };
const DATA_KEY: Record<string, string> = { rate: 'euribor', gdp: 'gdp', inflation: 'hicp' };
const IND_NAME: Record<string, string> = { rate: 'rate', gdp: 'GDP growth', inflation: 'inflation' };
const RATE_LIKE = ['rp', 'rpf', 'gz', 'pio', 'rf', 'mpr', 'md'];   // shocks whose state is a rate (pp); the others are levels (%)

// Where the model misses, from the single-shock tests and the 2006-2025 runs (9 Dec 2026); see the README.
const DIAGNOSIS: [string, string][] = [
  ['10 Dec 2026: sticky prices, presets not refitted',
    'The model now has Calvo price setting (P moves toward L_cons / HH_goods_supply with tau_P = −30/ln 0.82, indexed to inflation), so the first point below is addressed in the model. The fitted shock sizes are still those of the 9 Dec model: with them GDP fits better (shape 0.53 with the rule, 0.59 with the Euribor path) but inflation does not (−0.08 and −0.21). Import payments are no longer in the price level, so the energy, import-price and foreign shocks have no path to inflation. Next: refit the shock sizes and give P an import or energy share.'],
  ['Prices react at once and too strongly',
    'The price level is spending over goods (P = L_cons / Domestic_Demand) with no price stickiness. A change in nominal spending (from the rate, through C_star and investment) shows up in P within a quarter. With the rate following Euribor, the 2009 cut gives inflation near +10 % in 2010 and the 2022-23 hikes give −5 % in 2024. Place: B§P and the goods node: a sticky price (P moves toward spending/goods with a time constant, NAWM-II ξ ≈ 0.75 per quarter) with inventories absorbing the difference.'],
  ['Demand shocks move prices, not output',
    'Production follows capital and labour, and consumption takes what is left, so a fall in demand lowers prices while real GDP hardly moves (the risk premium shock even raises GDP). GDP falls only with exports (foreign demand) or production (TFP). That is why 2009 and 2012 are too shallow. Place: the goods market (Domestic_Demand as a residual) and the labour demand B_mpl (output reacts only through employment and the slow wage, τ_W = 3 years).'],
  ['Investment reacts to the level of the rate, without limit',
    'Firm_incentive_to_invest drives the change of investment by MPK − R_retail − δ. A lasting low rate (2009-2021) keeps raising investment until capital has grown about 30 %, a boom the data do not show; the 2023 hikes then cut it 20 %. Place: Firm_incentive_to_invest / L§Investment: larger adjustment costs (gam_Q, tau_I) or expected rather than current rates, and lasting shocks to the lending spread (md) and trend growth (gz) after 2008.'],
  ['The rule cannot reach the lower bound',
    'B_PI = R_star + Kp·e + limit(Ki∫e, ±3 pp) + D with Kp 0.06: the rate stays within about 3 pp of R_star (3.9 %), so it cannot follow the ECB to −0.5 % in 2015-2021, and it does not react to falling output (inflation only). Place: B_PI: a wider integral limit or a lower R_star after 2012, an output-gap term, or policy shocks (mpr) for forward guidance and asset purchases.'],
  ['Energy and import prices barely reach inflation',
    'Energy and import prices pass through only via import payments (B_imp_pay): there are no energy prices in consumption and no wage-price spiral. In the fit the 2010-11 and 2021-22 energy windows got size zero with the rule, and the 2022 import-price window hit its bound with the Euribor path. With the rule, the 2022-23 inflation wave of the fitted run comes from the end of the 2015-20 policy window and the COVID windows: the right shape for the wrong reason. Place: an energy share in P (as in NAWM-II’s oil block), import prices in the consumption price.'],
  ['With the actual rates, inflation moves against the data',
    'With the rate set to the 3-month Euribor, no set of shocks gives inflation the data’s shape (correlation about 0, against 0.5 for GDP): the 2009 cut raises inflation to about 5 % in 2010-11 and the 2023 hikes push it to −3.5 % in 2024, a few quarters after each move. In the data the rate followed inflation; in the model inflation follows the rate, at once and strongly. This is the first point above (no price stickiness, investment on the level of the rate) seen from the data.'],
];

export function ShocksView({ cat, s, set, run, compared, busy, onRunPair, upy }:
  { cat: Catalogue; s: Scenario; set: (p: Partial<Scenario>) => void; run?: SavedRun; compared: SavedRun[]; busy: boolean;
    onRunPair: (shocked: Scenario) => void; upy: number }) {
  const t = useTheme();
  const vintage = s.shock_vintage ?? 'wp2200';
  const [sc, setSc] = useState<ShockCatalogue>();
  const [vi, setVi] = useState<ValidationInfo>();
  const [shape, setShape] = useState<ShockShape>();
  const [cmp, setCmp] = useState<{ run?: Comparison; base?: Comparison; key: string }>({ key: '' });
  const [err, setErr] = useState('');
  const [t0, setT0] = useState(480);
  useEffect(() => { api<ShockCatalogue>(`/shocks?vintage=${vintage}&t0=${t0}`).then(c => { setSc(c); setErr(''); }).catch(e => setErr(String(e.message ?? e))); }, [vintage, t0]);
  useEffect(() => { api<ValidationInfo>('/validation').then(setVi).catch(e => setErr(String(e.message ?? e))); }, []);
  const byId = useMemo(() => Object.fromEntries((sc?.catalogue ?? []).filter(c => c.id).map(c => [c.id as string, c])), [sc]);
  const windows = s.shocks ?? [];
  const setWindows = (w: ShockWindow[]) => set({ shocks: w });
  const edit = (i: number, patch: Partial<ShockWindow>) => setWindows(windows.map((w, k) => k === i ? { ...w, ...patch } : w));
  const tStop = s.t_stop ?? cat.time.t_stop;

  // Calendar time for the validation runs: 2006Q1 = t run_in; a scenario of that length is shown in calendar years.
  const isVal = (x: { t_stop?: number } | undefined) => !!vi && (x?.t_stop ?? 0) >= vi.t_stop;
  const valNow = isVal(s);
  const y0 = vi ? 2006 - vi.run_in / upy : 0;                 // calendar year of t = 0 (2001)
  const toX = (yrs: number[], cal: boolean) => cal ? yrs.map(y => y + y0) : yrs;
  const startText = (tu: number) => valNow ? +(tu / upy + y0).toFixed(3) : +(tu / upy).toFixed(3);
  const startUnits = (v: number) => Math.round((valNow ? v - y0 : v) * upy * 100) / 100;

  // the shape of each shock in the scenario (the RC states alone, no model run), recomputed as the windows change
  const shapeKey = JSON.stringify([windows, vintage, s.shock_smooth, tStop]);
  useEffect(() => {
    if (!windows.length) { setShape(undefined); return; }
    const timer = window.setTimeout(() => {
      api<ShockShape>('/shocks/shape', { shocks: windows, shock_vintage: vintage, shock_smooth: s.shock_smooth ?? 5, t_stop: tStop })
        .then(r => { setShape(r); setErr(''); }).catch(e => setErr(String(e.message ?? e)));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [shapeKey]);

  // results: the active run with shocks, against a compared run without them (the baseline)
  const base = compared.find(c => !(c.scenario.shocks?.length) && (c.scenario.t_stop ?? 1600) === (run?.scenario.t_stop ?? 1600));
  const hasShocks = !!run?.scenario.shocks?.length;
  const runVal = isVal(run?.scenario);
  const tu = run ? run.years.map(y => y * upy) : [];

  // the validation comparison of the active run (and its baseline) against the data
  const cmpKey = run && runVal ? `${run.id}:${base?.id ?? ''}` : '';
  useEffect(() => {
    if (!cmpKey || cmp.key === cmpKey || !run) return;
    let live = true;
    (async () => {
      try {
        const a = await api<Comparison>('/validation/compare', run.scenario);
        const b = base ? await api<Comparison>('/validation/compare', base.scenario) : undefined;
        if (live) setCmp({ run: a, base: b, key: cmpKey });
      } catch (e) { if (live) setErr(String((e as Error).message ?? e)); }
    })();
    return () => { live = false; };
  }, [cmpKey]);
  const cmpReady = !!cmp.run && cmp.key === cmpKey;

  const runT0 = run?.scenario.shocks?.length ? Math.min(...run.scenario.shocks.map(w => w.start)) : t0;
  const presetT0 = hasShocks && run?.scenario.shocks?.some(w => w.shock === 'fd') ? Math.min(...run!.scenario.shocks!.filter(w => w.shock === 'rp' || w.shock === 'fd').map(w => w.start)) : runT0;
  const markers: Marker[] = hasShocks && !runVal ? [{ x: presetT0 / upy, label: ' shock' }] : [];

  const measures = run && base && !runVal && run.series['I(Goods_Exported)'] ? {
    gdp_2009: [yearGrowth(tu, run.series['I(GDP_real)'].values, presetT0), yearGrowth(tu, base.series['I(GDP_real)'].values, presetT0)],
    exports_2009: [yearGrowth(tu, run.series['I(Goods_Exported)'].values, presetT0), yearGrowth(tu, base.series['I(Goods_Exported)'].values, presetT0)],
    rate_cut: [rateCut(tu, run.series['I(R)'].values, presetT0), rateCut(tu, base.series['I(R)'].values, presetT0)],
  } as Record<string, number[]> : undefined;

  // episode bands (calendar years) behind the validation charts
  const bands = (vi?.episodes ?? []).map((e, i) => ({ type: 'rect', xref: 'x', yref: 'paper', x0: e.from, x1: e.to, y0: 0, y1: 1, layer: 'below', line: { width: 0 },
    fillcolor: i % 2 ? t.band : withAlpha(t.muted, 0.04) }));
  const zero = { type: 'line', xref: 'paper', x0: 0, x1: 1, y0: 0, y1: 0, line: { color: t.ink2, width: 1, dash: 'dot' } };

  function dev(key: string, pct: boolean, title: string, unit: string) {
    if (!run || !base || !run.series[key] || !base.series[key]) return null;
    const a = run.series[key].values, b = base.series[key].values;
    const y = a.map((v, i) => pct ? 100 * (v / (b[i] || 1) - 1) : v - b[i]);
    const lines: Line[] = [{ name: `${run.series[key].label}: shocked − baseline`, x: toX(run.years, runVal), y, color: seriesColor(t, key) }];
    return <div className="panel" key={key}><Chart title={title} unit={unit} markers={markers} lines={lines} height={220} hoverFormat=".2f"
      xSuffix={runVal ? '' : ' yr'} shapes={[...(runVal ? bands : []), zero]}/></div>;
  }

  function valChart(key: string) {
    if (!vi || !cmp.run) return null;
    const ind = vi.indicators.find(i => i.key === key)!;
    const d = vi.data.series[DATA_KEY[key]];
    const lines: Line[] = [
      { name: `Data: ${d.label}`, tag: 'data', x: vi.data.year, y: d.values, color: t.ink, width: 2.5 },
      { name: 'Model (quarterly mean)', tag: 'model', x: vi.data.year, y: cmp.run.model[key].map(v => v ?? NaN), color: t.sectors[key === 'rate' ? 0 : key === 'gdp' ? 2 : 1], width: 2 },
    ];
    if (cmp.base) lines.push({ name: 'Model without shocks', tag: 'no shocks', x: vi.data.year, y: cmp.base.model[key].map(v => v ?? NaN), color: t.muted, dash: 'dot', width: 1.5 });
    if (key === 'rate') lines.push({ name: 'ECB deposit facility rate', tag: 'DFR', x: vi.data.year, y: vi.data.series.dfr.values, color: t.ink2, dash: 'dash', width: 1 });
    const x = cmp.run.scores[key];
    return <div className="panel" key={key}>
      <Chart title={ind.label} unit="%" lines={lines} height={250} hoverFormat=".2f" xSuffix="" shapes={[...bands, zero]}
        note={`shape: correlation ${fmt(x.corr)} (changes ${fmt(x.corr_changes)}) · RMSE ${fmt(x.rmse)} pt · bias ${fmt(x.bias)} pt`}/>
    </div>;
  }

  const stateLines: Line[] = run ? Object.entries(run.series).filter(([k]) => k.startsWith('V(n_sh_')).map(([, v], i) => ({
    name: v.label.replace('Shock: ', ''), x: toX(run.years, runVal), y: v.values.map(x => 100 * x), color: t.sectors[i % t.sectors.length],
  })) : [];

  // the fitted shocks for the chosen rate source (the 'data' set has no monetary policy shocks: the rate is given)
  // 'ecb': the open loop on the ECB's steering rate with the fitted shocks, parameters and persistence (fit.py)
  const isEcb = s.rate_source === 'ecb';
  const loadPreset = () => vi && (isEcb
    ? set({ shocks: vi.fit_ecb?.shocks ?? [], constants: vi.fit_ecb?.constants ?? {}, shock_tau: vi.fit_ecb?.shock_tau ?? {}, closed: false, meetings: false, t_stop: vi.t_stop, steady_start: true })
    : set({ shocks: vi.presets[s.rate_source ?? 'rule'] ?? vi.preset, shock_tau: {}, closed: true, meetings: false, t_stop: vi.t_stop, steady_start: true }));
  const misses = cmpReady ? cmp.run!.episodes.flatMap(e => ['rate', 'gdp', 'inflation'].map(k => ({ e: e.episode as string, k, g: (e[k] as EpisodeGap).gap })))
    .filter(m => Math.abs(m.g) > MISS[m.k]).sort((a, b) => Math.abs(b.g) / MISS[b.k] - Math.abs(a.g) / MISS[a.k]) : [];

  return <>
    <div className="panel">
      <h2>Validation 2006–2025 (euro area)</h2>
      <p className="muted note">The model against three indicators: the short rate (3-month Euribor), real GDP growth and HICP inflation, both year on year.
        The data are quarterly means from the ECB Data Portal. The model starts at its steady state, but it is not at rest there: its first years swing.
        So the run has a 5-year run-in (shown as 2001–2005) and 2006Q1 starts at t = {vi?.run_in ?? 600}. After the run-in the model is at about
        R 3.3 %, inflation 2.0 % and growth 1.5 % (2006: 3.1 %, 2.2 %, 3.4 %). Model inflation and growth are P(t)/P(t−1 yr) − 1 and the same for
        real GDP, as in the data. The shape matters more than the level: the correlation of the paths (and of their quarter-to-quarter changes) is the main score.</p>
      <div className="grid2 tight">
        <label className="small">Policy rate after 2006 <select value={s.rate_source ?? 'rule'} onChange={e => { const v = e.target.value as 'rule' | 'data' | 'ecb'; set({ rate_source: v, closed: v !== 'ecb', meetings: false }); }}>
          <option value="rule">From the policy rule (tests the rule and the economy)</option>
          <option value="data">The actual 3-month Euribor (tests the economy alone)</option>
          <option value="ecb">Open loop: the ECB's steering rate from 2001 (fitted economy and shocks)</option>
        </select></label>
        <div className="row-actions">
          <button className="ghost" disabled={!vi} onClick={loadPreset}>Load the 2006–2025 shocks</button>
          <button className="primary" disabled={busy || !vi || !valNow}
            title="Two runs over 2001-2025: this scenario without shocks and with them, then the comparison with the data"
            onClick={() => onRunPair({ ...s, closed: !isEcb, meetings: false })}>{busy ? 'Simulating… (two runs, about 1 minute)' : 'Run the validation'}</button>
        </div>
      </div>
      {!valNow && <p className="muted note">Load the 2006–2025 shocks to set the run to 25 years (2001–2025) with the closed loop.</p>}
      <p className="muted note">"Load the 2006–2025 shocks" loads the fitted set for the chosen rate source: with the rule it includes monetary policy shocks
        (the ECB below its rule: forward guidance, negative rates, asset purchases); with the rate from the data it does not, because the rate is given.
        The sizes are fitted to the data's shape (least squares on the model's own responses), not estimated; see the README.</p>
    </div>

    {runVal && cmpReady && vi && <>
      <div className="panel">
        <h2>Model against the data</h2>
        <div className="kpis">{vi.indicators.map(ind => { const x = cmp.run!.scores[ind.key]; const b = cmp.base?.scores[ind.key]; return <div className="kpi" key={ind.key}>
          <span>{ind.label}</span>
          <strong>{fmt(x.corr)} <em>shape correlation</em></strong>
          <small>changes {fmt(x.corr_changes)} · RMSE {fmt(x.rmse)} pt · bias {fmt(x.bias)} pt</small>
          {b && <small className="muted">without shocks: correlation {fmt(b.corr)}, RMSE {fmt(b.rmse)} pt</small>}
        </div>; })}</div>
        <p className="muted note">Rate {run!.scenario.rate_source === 'data' ? 'from the data (Euribor), so its score is high by construction: the test is GDP and inflation' : run!.scenario.rate_source === 'ecb' ? 'given (open loop): the ECB\'s steering rate, MRO until Oct 2008, deposit rate after; the rate score compares it with the Euribor' : 'from the policy rule'}. Grey bands: the episodes in the table below.</p>
      </div>
      <div className="grid2">{['rate', 'gdp', 'inflation'].map(valChart)}</div>
      <div className="panel">
        <h2>Where the model misses</h2>
        <p className="muted note">Mean gap model − data per episode (% points). Marked: gaps above {MISS.rate} pt for the rate and {MISS.gdp} pt for GDP growth and inflation.</p>
        <div className="table-wrap"><table className="data">
          <thead><tr><th className="left">Episode</th><th>Years</th>{['Rate', 'GDP growth', 'Inflation'].map(h => <th key={h} colSpan={3}>{h}: model · data · gap</th>)}</tr></thead>
          <tbody>{cmp.run!.episodes.map(e => <tr key={e.episode as string}>
            <td className="left">{e.episode as string}</td><td>{(e.from as number).toFixed(1)}–{(e.to as number).toFixed(1)}</td>
            {['rate', 'gdp', 'inflation'].flatMap(k => { const g = e[k] as EpisodeGap; const miss = Math.abs(g.gap) > MISS[k]; return [
              <td key={k + 'm'}>{fmt(g.model, 1)}</td>, <td key={k + 'd'}>{fmt(g.data, 1)}</td>,
              <td key={k + 'g'} style={miss ? { color: t.critical, fontWeight: 650 } : undefined}>{g.gap > 0 ? '+' : ''}{fmt(g.gap, 1)}{miss ? ' ●' : ''}</td>]; })}
          </tr>)}</tbody>
        </table></div>
        {misses.length > 0 && <p className="note">Largest misses in this run: {misses.slice(0, 5).map(m => `${m.e} (${IND_NAME[m.k]} ${m.g > 0 ? '+' : ''}${m.g.toFixed(1)} pt)`).join('; ')}.</p>}
        <h3>Why, and where in the model</h3>
        <ul className="note">{DIAGNOSIS.map(([h, txt]) => <li key={h}><strong>{h}.</strong> {txt}</li>)}</ul>
      </div>
    </>}
    {runVal && !cmpReady && <p className="muted note">Comparing with the data…</p>}

    {shape && shape.shocks.length > 0 && <div className="panel">
      <h2>Shape of the shocks in this scenario</h2>
      <p className="muted note">The state x of each shock over the run: the RC circuit charged by its innovation windows, before it enters the model
        (no model run needed; it updates as you edit the windows). Rates in pp, levels in % (model units × 100). A persistent shock decays with
        τ = −30/ln ρ after each window; an iid shock (monetary policy, perceived objective) is the window itself.</p>
      <div className="grid2">{shape.shocks.map((x, i) => <Chart key={x.id} title={`${byId[x.id]?.number ?? ''}. ${x.name}`} compact height={170} hoverFormat=".2f"
        unit={RATE_LIKE.includes(x.id) ? 'pp' : '%'} xSuffix={valNow ? '' : ' yr'}
        note={x.kind === 'iid' ? 'iid (no persistence)' : `τ = ${fmt(x.tau, 0)} time units (half-life ${fmt(byId[x.id]?.half_life_q, 1)} quarters)`}
        lines={[{ name: x.name, x: toX(shape.years, valNow), y: x.values, color: t.sectors[i % t.sectors.length], fill: 'tozeroy', fillcolor: withAlpha(t.sectors[i % t.sectors.length], 0.15) }]}
        shapes={valNow ? bands : []}/>)}</div>
    </div>}

    <div className="panel">
      <h2>2008/09 Global Financial Crisis</h2>
      <p className="muted note">The catalogue's deterministic scenario (section 4.3): foreign demand and the domestic risk premium in the collapse
        (2008Q4–2009Q1) with a turnaround in 2009Q3–Q4, a wider lending spread, lasting weakness in investment-specific and trend technology,
        policy tighter than the rule right after Lehman, and wages adjusting too little in the recovery. Foreign demand is set so that exports fall
        12 % in 2009; the other sizes are the catalogue's starting values. The policy rate comes from the closed loop, so the preset switches it on.
        This preset uses the normal run (13.3 years); the 2006–2025 shocks above contain the same windows in calendar time.</p>
      <div className="grid2 tight">
        <label className="small">Lehman (t₀) at <input type="number" min={1} max={10} step={0.25} value={t0 / upy} onChange={e => setT0(Math.round(Number(e.target.value) * upy))}/> years
          <small className="muted"> (year 4 by default: the model's own first-year swing has settled)</small></label>
        <div className="row-actions">
          <button className="ghost" disabled={!sc} onClick={() => sc && set({ shocks: sc.gfc2008, closed: true, t_stop: cat.time.t_stop, rate_source: 'rule' })}>Load the 2008/09 preset</button>
          <button className="ghost" disabled={!windows.length} onClick={() => setWindows([])}>Clear all windows</button>
        </div>
      </div>
    </div>

    <div className="panel">
      <h2>Innovation windows in this scenario</h2>
      {!windows.length ? <p className="muted note">No shocks. Load a preset or add shocks from the catalogue below.</p> :
        <div className="table-wrap" style={{ maxHeight: 420 }}><table className="data">
          <thead><tr><th className="left">Shock</th><th>Size</th><th>{valNow ? 'Start (calendar year)' : 'Start (yr)'}</th><th>Length (quarters)</th><th className="left">Note</th><th></th></tr></thead>
          <tbody>{windows.map((w, i) => { const c = byId[w.shock]; return <tr key={i}>
            <td className="left"><select value={w.shock} onChange={e => edit(i, { shock: e.target.value })}>
              {(sc?.catalogue ?? []).filter(x => x.id).map(x => <option key={x.id!} value={x.id!}>{x.number}. {x.name}</option>)}
            </select></td>
            <td><input type="number" step={0.5} value={w.size} onChange={e => edit(i, { size: Number(e.target.value) })} style={{ width: 70 }}/> {unitText(c)}</td>
            <td><input type="number" step={0.25} min={valNow ? y0 : 0} max={valNow ? y0 + tStop / upy : tStop / upy} value={startText(w.start)} onChange={e => edit(i, { start: startUnits(Number(e.target.value)) })} style={{ width: 80 }}/></td>
            <td><input type="number" step={1} min={0.1} max={40} value={+(w.length / Q).toFixed(2)} onChange={e => edit(i, { length: Math.max(1, Number(e.target.value) * Q) })} style={{ width: 60 }}/></td>
            <td className="left small">{w.note ?? ''}</td>
            <td><button className="ghost icon" aria-label="Remove window" title="Remove" onClick={() => setWindows(windows.filter((_, k) => k !== i))}>×</button></td>
          </tr>; })}</tbody>
        </table></div>}
      <button className="primary" disabled={busy || !windows.length} onClick={() => onRunPair(s)}
        title="Two runs: this scenario without shocks (baseline) and with them; shown together">
        {busy ? 'Simulating… (two runs)' : 'Run shocked vs baseline'}</button>
    </div>

    {hasShocks && run && <>
      {measures && sc && <div className="panel">
        <h2>Against the data (2008/09 targets)</h2>
        <p className="muted note">Model values with t₀ = {(presetT0 / upy).toFixed(2)} yr (2009 = t₀ + 1 quarter … t₀ + 5 quarters, yearly averages). The baseline is the same scenario without shocks, so the shock's own effect is the difference.</p>
        <div className="kpis">{sc.targets.map(tg => { const [m, b] = measures[tg.key] ?? []; return <div className="kpi" key={tg.key}>
          <span>{tg.label}</span>
          <strong>{fmt(m, tg.unit === 'bp' ? 0 : 1)} <em>{tg.unit}</em></strong>
          <small>data {tg.value} {tg.unit} · baseline {fmt(b, tg.unit === 'bp' ? 0 : 1)} {tg.unit}</small>
          <small className="muted">{tg.source}</small>
        </div>; })}</div>
      </div>}
      {!base && <p className="notice warn">No baseline to compare with: run "Run shocked vs baseline", or tick a run without shocks (same run length) for comparison in the Simulation tab.</p>}
      <div className="panel"><Chart title="Shock states x in the run (the RC voltages at the ports)" unit="model units × 100 (% or pp)" markers={markers} lines={stateLines} height={260} hoverFormat=".3f"
        xSuffix={runVal ? '' : ' yr'} shapes={runVal ? bands : []}/></div>
      {base && <div className="grid2">
        {dev('I(GDP_real)', true, 'Real GDP', '% vs baseline')}
        {dev('I(Goods_Exported)', true, 'Exported goods', '% vs baseline')}
        {dev('I(Investment)', true, 'Investment', '% vs baseline')}
        {dev('I(L_cons)', true, 'Consumption', '% vs baseline')}
        {dev('I(CPI_filtered)', false, 'Inflation (filtered CPI)', 'pt vs baseline')}
        {dev('I(R)', false, 'Policy rate', 'pt vs baseline')}
        {dev('I(R_retail)', false, 'Retail loan rate', 'pt vs baseline')}
        {dev('I(Labour_Service)', true, 'Employment', '% vs baseline')}
      </div>}
    </>}

    <div className="panel">
      <h2>Catalogue</h2>
      <p className="muted note">Persistence from {vintage === 'v1.5' ? 'NAWM-II v1.5 (WP2200 Annex 3, Table 2)' : 'WP2200 (posterior modes, Tables 4 and 6)'}. Foreign shocks: ρ assumed (0.9; foreign demand uses ρ of shock 15) until the SVAR is looked up. Shocks without a port need model parts that do not exist yet.</p>
      <div className="grid2 tight">
        <label className="small">Persistence vintage <select value={vintage} onChange={e => set({ shock_vintage: e.target.value as 'wp2200' | 'v1.5' })}>
          <option value="wp2200">WP2200 (original estimate)</option><option value="v1.5">NAWM-II v1.5 (Annex 3): shocks 4, 8, 14 differ</option>
        </select></label>
        <label className="small">Edge smoothing w <input type="number" min={1} max={30} step={1} value={s.shock_smooth ?? 5} onChange={e => set({ shock_smooth: Number(e.target.value) })}/> time units</label>
      </div>
      <p className="muted note">Each shock becomes a deterministic disturbance at a named port. A persistent shock is an RC circuit: the innovation
        (a current source) charges C = 1, which leaks through R = τ<sub>ρ</sub> = −30/ln ρ time units (30 = one quarter). Sizes are in NAWM-II σ
        (or % / pp for the foreign shocks); 1σ of a rate wedge = σ × 0.04 (quarterly % → annual), a level shock σ × 0.01 (an assumption).</p>
      {err && <p className="notice bad">{err}</p>}
      <div className="table-wrap" style={{ maxHeight: 520 }}><table className="data">
        <thead><tr><th>#</th><th className="left">Shock</th><th className="left">Group</th><th>ρ</th><th>σ</th><th>τ (units)</th><th>half-life (q)</th><th className="left">Port · what it does</th><th></th></tr></thead>
        <tbody>{(sc?.catalogue ?? []).map(c => <tr key={c.number} style={c.port ? undefined : { opacity: 0.55 }}>
          <td>{c.number}</td><td className="left">{c.name}</td><td className="left">{c.group}</td>
          <td>{c.kind === 'iid' ? 'iid' : c.rho != null ? `${c.rho.toFixed(2)}${c.assumed_rho ? '*' : ''}` : c.rho_text ?? '–'}</td>
          <td>{fmt(c.sigma)}</td><td>{c.tau != null ? c.tau.toFixed(0) : c.kind === 'iid' ? 'pulse' : '–'}</td><td>{fmt(c.half_life_q, 1)}</td>
          <td className="left small">{c.port ? <><code>{c.port}</code> · {c.how}</> : <>no port yet: {c.how}</>}</td>
          <td>{c.id && <button className="ghost" onClick={() => setWindows([...windows, { shock: c.id!, size: c.unit === 'sigma' ? 1 : -5, start: valNow && vi ? vi.run_in + 2 * upy : t0, length: Q }])}>Add</button>}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="muted note">* assumed persistence. Source: Shocks_NAWM-II_2008_GFC.md (thesis notes, 7 Dec 2026).</p>
    </div>
  </>;
}
