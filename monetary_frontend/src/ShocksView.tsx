import { useEffect, useMemo, useState } from 'react';
import { Chart, Line, Marker } from './Chart';
import { api } from './api';
import { Catalogue, SavedRun, Scenario, ShockCatalogue, ShockInfo, ShockWindow } from './types';
import { seriesColor, useTheme } from './viz';

// The Shocks tab: the NAWM-II structural shocks as shaped, deterministic disturbances at named ports of the model
// (backend/monetary/shocks.py, after Documents/Thesis/Shocks_NAWM-II_2008_GFC.md). Each shock state x is an RC
// circuit (AR(1): C = 1, leak R = tau_rho = -30/ln rho) charged by a smooth plateau of innovation; iid shocks are the
// plateau itself. The tab holds the catalogue, the innovation windows of the scenario, the 2008/09 preset, and the
// shocked run against its baseline (the same scenario without shocks) with the data targets.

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
const fmt = (v: number | null | undefined, d = 2) => v == null ? '–' : v.toFixed(d);

export function ShocksView({ cat, s, set, run, compared, busy, onRunPair, upy }:
  { cat: Catalogue; s: Scenario; set: (p: Partial<Scenario>) => void; run?: SavedRun; compared: SavedRun[]; busy: boolean;
    onRunPair: (shocked: Scenario) => void; upy: number }) {
  const t = useTheme();
  const vintage = s.shock_vintage ?? 'wp2200';
  const [sc, setSc] = useState<ShockCatalogue>();
  const [err, setErr] = useState('');
  const [t0, setT0] = useState(480);
  useEffect(() => { api<ShockCatalogue>(`/shocks?vintage=${vintage}&t0=${t0}`).then(c => { setSc(c); setErr(''); }).catch(e => setErr(String(e.message ?? e))); }, [vintage, t0]);
  const byId = useMemo(() => Object.fromEntries((sc?.catalogue ?? []).filter(c => c.id).map(c => [c.id as string, c])), [sc]);
  const windows = s.shocks ?? [];
  const setWindows = (w: ShockWindow[]) => set({ shocks: w });
  const edit = (i: number, patch: Partial<ShockWindow>) => setWindows(windows.map((w, k) => k === i ? { ...w, ...patch } : w));

  // results: the active run with shocks, against a compared run without them (the baseline)
  const base = compared.find(c => !(c.scenario.shocks?.length));
  const hasShocks = !!run?.scenario.shocks?.length;
  const tu = run ? run.years.map(y => y * upy) : [];
  const runT0 = run?.scenario.shocks?.length ? Math.min(...run.scenario.shocks.map(w => w.start)) : t0;
  const presetT0 = hasShocks && run?.scenario.shocks?.some(w => w.shock === 'fd') ? Math.min(...run!.scenario.shocks!.filter(w => w.shock === 'rp' || w.shock === 'fd').map(w => w.start)) : runT0;
  const markers: Marker[] = hasShocks ? [{ x: presetT0 / upy, label: ' shock' }] : [];

  const measures = run && base && run.series['I(Goods_Exported)'] ? {
    gdp_2009: [yearGrowth(tu, run.series['I(GDP_real)'].values, presetT0), yearGrowth(tu, base.series['I(GDP_real)'].values, presetT0)],
    exports_2009: [yearGrowth(tu, run.series['I(Goods_Exported)'].values, presetT0), yearGrowth(tu, base.series['I(Goods_Exported)'].values, presetT0)],
    rate_cut: [rateCut(tu, run.series['I(R)'].values, presetT0), rateCut(tu, base.series['I(R)'].values, presetT0)],
  } as Record<string, number[]> : undefined;

  function dev(key: string, pct: boolean, title: string, unit: string) {
    if (!run || !base || !run.series[key] || !base.series[key]) return null;
    const a = run.series[key].values, b = base.series[key].values;
    const y = a.map((v, i) => pct ? 100 * (v / (b[i] || 1) - 1) : v - b[i]);
    const lines: Line[] = [{ name: `${run.series[key].label}: shocked − baseline`, x: run.years, y, color: seriesColor(t, key) }];
    return <div className="panel" key={key}><Chart title={title} unit={unit} markers={markers} lines={lines} height={220} hoverFormat=".2f"
      shapes={[{ type: 'line', xref: 'paper', x0: 0, x1: 1, y0: 0, y1: 0, line: { color: t.ink2, width: 1, dash: 'dot' } }]}/></div>;
  }
  const stateLines: Line[] = run ? Object.entries(run.series).filter(([k]) => k.startsWith('V(n_sh_')).map(([k, v], i) => ({
    name: v.label.replace('Shock: ', ''), x: run.years, y: v.values.map(x => 100 * x), color: t.sectors[i % t.sectors.length],
  })) : [];

  return <>
    <div className="panel">
      <h2>Economic shocks (NAWM-II)</h2>
      <p className="muted note">Each NAWM-II structural shock becomes a deterministic disturbance at a named port of the circuit. A persistent shock is an RC circuit:
        a current source (the innovation) charges C = 1, which leaks through R = τ<sub>ρ</sub> = −30/ln ρ time units (30 = one quarter), so the AR(1)
        persistence ρ of NAWM-II (WP2200 Tables 4, 6) becomes a time constant. The innovation is a smooth plateau of total size A over a window;
        iid shocks (monetary policy, perceived objective) are the plateau itself. A reversal is a second window with the opposite sign.</p>
      <p className="muted note">Sizes are in NAWM-II σ (or % / pp for the foreign shocks). Conversion to model units is an assumption: a rate wedge
        of 1σ = σ × 0.04 (quarterly % → annual), a level shock σ × 0.01; the mark-down σ is read as pp of the annual retail rate. The catalogue's sizes are
        starting values, to be tuned to the data targets.</p>
      <div className="grid2 tight">
        <label className="small">Persistence vintage <select value={vintage} onChange={e => set({ shock_vintage: e.target.value as 'wp2200' | 'v1.5' })}>
          <option value="wp2200">WP2200 (original estimate)</option><option value="v1.5">NAWM-II v1.5 (Annex 3): shocks 4, 8, 14 differ</option>
        </select></label>
        <label className="small">Edge smoothing w <input type="number" min={1} max={30} step={1} value={s.shock_smooth ?? 5} onChange={e => set({ shock_smooth: Number(e.target.value) })}/> time units</label>
      </div>
      {err && <p className="notice bad">{err}</p>}
    </div>

    <div className="panel">
      <h2>2008/09 Global Financial Crisis</h2>
      <p className="muted note">The catalogue's deterministic scenario (section 4.3): foreign demand and the domestic risk premium in the collapse
        (2008Q4–2009Q1) with a turnaround in 2009Q3–Q4, a wider lending spread, lasting weakness in investment-specific and trend technology,
        policy tighter than the rule right after Lehman, and wages adjusting too little in the recovery. Foreign demand is set so that exports fall
        12 % in 2009; the other sizes are the catalogue's starting values. The policy rate comes from the closed loop, so the preset switches it on.</p>
      <div className="grid2 tight">
        <label className="small">Lehman (t₀) at <input type="number" min={1} max={10} step={0.25} value={t0 / upy} onChange={e => setT0(Math.round(Number(e.target.value) * upy))}/> years
          <small className="muted"> (year 4 by default: the model's own first-year swing has settled)</small></label>
        <div className="row-actions">
          <button className="ghost" disabled={!sc} onClick={() => sc && set({ shocks: sc.gfc2008, closed: true })}>Load the 2008/09 preset</button>
          <button className="ghost" disabled={!windows.length} onClick={() => setWindows([])}>Clear all windows</button>
        </div>
      </div>
    </div>

    <div className="panel">
      <h2>Innovation windows in this scenario</h2>
      {!windows.length ? <p className="muted note">No shocks. Load the preset or add shocks from the catalogue below.</p> :
        <div className="table-wrap" style={{ maxHeight: 360 }}><table className="data">
          <thead><tr><th className="left">Shock</th><th>Size</th><th>Start (yr)</th><th>Length (quarters)</th><th className="left">Note</th><th></th></tr></thead>
          <tbody>{windows.map((w, i) => { const c = byId[w.shock]; return <tr key={i}>
            <td className="left"><select value={w.shock} onChange={e => edit(i, { shock: e.target.value })}>
              {(sc?.catalogue ?? []).filter(x => x.id).map(x => <option key={x.id!} value={x.id!}>{x.number}. {x.name}</option>)}
            </select></td>
            <td><input type="number" step={0.5} value={w.size} onChange={e => edit(i, { size: Number(e.target.value) })} style={{ width: 70 }}/> {unitText(c)}</td>
            <td><input type="number" step={0.25} min={0} max={13.3} value={+(w.start / upy).toFixed(3)} onChange={e => edit(i, { start: Math.round(Number(e.target.value) * upy * 100) / 100 })} style={{ width: 70 }}/></td>
            <td><input type="number" step={1} min={0.1} max={40} value={+(w.length / Q).toFixed(2)} onChange={e => edit(i, { length: Math.max(1, Number(e.target.value) * Q) })} style={{ width: 60 }}/></td>
            <td className="left small">{w.note ?? ''}</td>
            <td><button className="ghost icon" aria-label="Remove window" title="Remove" onClick={() => setWindows(windows.filter((_, k) => k !== i))}>×</button></td>
          </tr>; })}</tbody>
        </table></div>}
      <button className="primary" disabled={busy || !windows.length} onClick={() => onRunPair(s)}
        title="Two runs: this scenario without shocks (baseline) and with them; shown together">
        {busy ? 'Simulating… (two runs, 25–30 s)' : 'Run shocked vs baseline'}</button>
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
      {!base && <p className="notice warn">No baseline to compare with: run "Run shocked vs baseline", or tick a run without shocks for comparison in the Simulation tab.</p>}
      <div className="panel"><Chart title="Shock states x (the RC voltages at the ports)" unit="model units × 100 (% or pp)" markers={markers} lines={stateLines} height={260} hoverFormat=".3f"/></div>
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
      <div className="table-wrap" style={{ maxHeight: 520 }}><table className="data">
        <thead><tr><th>#</th><th className="left">Shock</th><th className="left">Group</th><th>ρ</th><th>σ</th><th>τ (units)</th><th>half-life (q)</th><th className="left">Port · what it does</th><th></th></tr></thead>
        <tbody>{(sc?.catalogue ?? []).map(c => <tr key={c.number} style={c.port ? undefined : { opacity: 0.55 }}>
          <td>{c.number}</td><td className="left">{c.name}</td><td className="left">{c.group}</td>
          <td>{c.kind === 'iid' ? 'iid' : c.rho != null ? `${c.rho.toFixed(2)}${c.assumed_rho ? '*' : ''}` : c.rho_text ?? '–'}</td>
          <td>{fmt(c.sigma)}</td><td>{c.tau != null ? c.tau.toFixed(0) : c.kind === 'iid' ? 'pulse' : '–'}</td><td>{fmt(c.half_life_q, 1)}</td>
          <td className="left small">{c.port ? <><code>{c.port}</code> · {c.how}</> : <>no port yet: {c.how}</>}</td>
          <td>{c.id && <button className="ghost" onClick={() => setWindows([...windows, { shock: c.id!, size: c.unit === 'sigma' ? 1 : -5, start: t0, length: Q }])}>Add</button>}</td>
        </tr>)}</tbody>
      </table></div>
      <p className="muted note">* assumed persistence. Source: Shocks_NAWM-II_2008_GFC.md (thesis notes, 7 Dec 2026).</p>
    </div>
  </>;
}
