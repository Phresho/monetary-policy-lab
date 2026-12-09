import { useEffect, useMemo, useRef, useState } from 'react';
import { Analysis, AnalysisResult } from './Analysis';
import { ModelMap } from './ModelMap';
import { FlowsView } from './FlowsView';
import { RobustView } from './RobustView';
import { ModelVars } from './ModelVars';
import { RunLibrary, SimView } from './SimView';
import { ShocksView } from './ShocksView';
import { api } from './api';
import { Marker } from './Chart';
import { autoLabel, Catalogue, Run, SavedRun, Scenario } from './types';
import { applyThemeChoice, storedThemeChoice, ThemeChoice } from './viz';

const MAX_RUNS = 8;
const SIDE_KEY = 'mpl.sideOpen', RIGHT_KEY = 'mpl.rightOpen', WIDE_KEY = 'mpl.rightWide';
function stored(key: string, dflt: boolean): boolean { try { const v = localStorage.getItem(key); return v == null ? dflt : v === '1'; } catch { return dflt; } }
function store(key: string, v: boolean) { try { localStorage.setItem(key, v ? '1' : '0'); } catch { /* private window */ } }
type RightTab = 'sim' | 'shocks' | 'freq' | 'robust' | 'flows' | 'vars';
const RIGHT_TABS: [RightTab, string][] = [['sim', 'Simulation'], ['shocks', 'Shocks'], ['freq', 'Frequency'], ['robust', 'Robust control'], ['flows', 'Sector flows'], ['vars', 'Model variables']];

function Slider({ label, value, min, max, step, onChange, hint, format = v => v.toFixed(2) }:
  { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void; hint?: string; format?: (v: number) => string }) {
  return <label className="slider">
    <span className="slider-head">{label}<output>{format(value)}</output></span>
    <input type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(Number(e.target.value))}/>
    {hint && <small>{hint}</small>}
  </label>;
}

export default function App() {
  const [cat, setCat] = useState<Catalogue>();
  const [s, setS] = useState<Scenario>();
  const [runs, setRuns] = useState<SavedRun[]>([]);
  const [activeId, setActiveId] = useState(0);
  const [compareIds, setCompareIds] = useState<number[]>([]);
  const nextId = useRef(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [extra, setExtra] = useState('I(Exchange_rate)');
  // The page has three columns: settings (left), the circuit map (centre, always), results (right, in tabs)
  const [tab, setTab] = useState<RightTab>('sim');
  const [locate, setLocate] = useState<{ key: string; seq: number }>();   // a result clicked on the right: shown on the map
  const [an, setAn] = useState<AnalysisResult>();
  const [anBusy, setAnBusy] = useState(false);
  const [tOp, setTOp] = useState(0);
  const anSeq = useRef(0);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(storedThemeChoice);
  useEffect(() => applyThemeChoice(themeChoice), [themeChoice]);
  const [sideOpen, setSideOpen] = useState(() => stored(SIDE_KEY, true));     // the settings column folds in to a narrow rail
  const [rightOpen, setRightOpen] = useState(() => stored(RIGHT_KEY, true));  // so does the results column
  const [rightWide, setRightWide] = useState(() => stored(WIDE_KEY, false));
  useEffect(() => store(SIDE_KEY, sideOpen), [sideOpen]);
  useEffect(() => store(RIGHT_KEY, rightOpen), [rightOpen]);
  useEffect(() => store(WIDE_KEY, rightWide), [rightWide]);
  const locateOnMap = (key: string) => setLocate(l => ({ key, seq: (l?.seq ?? 0) + 1 }));

  // Frequency tab: re-analyse 300 ms after the last change (the plant is cached, so gain changes are instant;
  // a new Kp, R* or year needs a new linearisation, 15-40 s). Only the latest request is shown.
  useEffect(() => {
    if (tab !== 'freq' || !rightOpen || !s) return;
    const id = ++anSeq.current;
    const timer = window.setTimeout(async () => {
      setAnBusy(true);
      try {
        const r = await api<AnalysisResult>('/analysis', { scenario: s, t_op_years: tOp });
        if (id === anSeq.current) { setAn(r); setError(''); }
      } catch (e) { if (id === anSeq.current) setError(e instanceof Error ? e.message : String(e)); }
      finally { if (id === anSeq.current) setAnBusy(false); }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [tab, rightOpen, s, tOp]);

  useEffect(() => { api<Catalogue>('/catalogue').then(c => { setCat(c); setS(c.defaults); }).catch(e => setError(String(e.message ?? e))); }, []);
  const upy = cat?.time.units_per_year ?? 120;
  // merged over the defaults, so a scenario from an older server (without a newer field) still renders
  const set = (patch: Partial<Scenario>) => setS(old => old && { ...cat?.defaults, ...old, ...patch });

  const run = runs.find(r => r.id === activeId);
  const compared = useMemo(() => runs.filter(r => r.id !== activeId && compareIds.includes(r.id)), [runs, activeId, compareIds]);

  // A new run becomes the active one; the run that was active is ticked for comparison (as the old "previous run").
  // The 2008 comparison: the same crisis at a fixed 3 % policy rate (open loop) and with the policy rule (closed loop).
  // Both runs go to the library; the rule is the active one and the fixed rate is ticked for comparison.
  async function run2008() {
    if (!s) return;
    const base = { ...s, crisis: true };
    const fixed: Scenario = { ...base, closed: false, rate_pct: 3.9, step_pct: 0, name: '2008 crisis, fixed rate 3.9 %' };
    const rule: Scenario = { ...base, closed: true, name: '2008 crisis, policy rule' };
    setBusy(true); setError('');
    try {
      const a = await api<Run>('/runs', fixed);
      const b = await api<Run>('/runs', rule);
      const ia = nextId.current++, ib = nextId.current++;
      setRuns(old => {
        let all = [...old, { ...a, id: ia, label: autoLabel(ia, a.scenario) }, { ...b, id: ib, label: autoLabel(ib, b.scenario) }];
        while (all.length > MAX_RUNS) all = all.filter(x => x !== all.find(y => y.id !== ia && y.id !== ib));
        return all;
      });
      setCompareIds([ia]); setActiveId(ib); setS(rule); setTab('sim'); setRightOpen(true);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  // Shocks tab: the scenario without its shocks (baseline) and with them; the shocked run is active, the baseline ticked.
  async function runShockPair(shocked: Scenario) {
    const baseline: Scenario = { ...shocked, shocks: [], name: 'baseline (no shocks)' };
    const hit: Scenario = { ...shocked, name: 'with shocks' };
    setBusy(true); setError('');
    try {
      const a = await api<Run>('/runs', baseline);
      const b = await api<Run>('/runs', hit);
      const ia = nextId.current++, ib = nextId.current++;
      setRuns(old => {
        let all = [...old, { ...a, id: ia, label: autoLabel(ia, a.scenario) + ' · baseline' }, { ...b, id: ib, label: autoLabel(ib, b.scenario) }];
        while (all.length > MAX_RUNS) all = all.filter(x => x !== all.find(y => y.id !== ia && y.id !== ib));
        return all;
      });
      setCompareIds([ia]); setActiveId(ib); setS(hit); setRightOpen(true);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function simulate(next = s) {
    if (!next) return;
    setBusy(true); setError('');
    try {
      const r = await api<Run>('/runs', next);
      const id = nextId.current++;
      setRuns(old => {
        let all = [...old, { ...r, id, label: autoLabel(id, r.scenario) }];
        while (all.length > MAX_RUNS) all = all.filter(x => x !== all.find(y => y.id !== id && y.id !== activeId) );
        return all;
      });
      setCompareIds(activeId ? [activeId] : []);
      setActiveId(id);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => { if (s && !runs.length && !busy) void simulate(s); }, [s]);
  // a loop switch clicked on the map during a run: the switch flips at once, the run follows when the current one ends
  const pendingRun = useRef(false);
  useEffect(() => { if (!busy && pendingRun.current && runs.length) { pendingRun.current = false; void simulate(); } }, [busy]);  // first run with the defaults

  const markers = useMemo<Marker[]>(() => {
    const sc = run?.scenario; if (!sc) return [];
    const out: Marker[] = sc.closed ? [{ x: sc.t_start / upy, label: ' rule fully on' }] : sc.step_pct !== 0 ? [{ x: sc.step_time / upy, label: ` rate step ${sc.step_pct >= 0 ? '+' : ''}${sc.step_pct}` }] : [];
    if (sc.crisis) out.push({ x: sc.crisis_time / upy, label: ' 2008 crisis' });
    if (sc.shocks?.length) out.push({ x: Math.min(...sc.shocks.map(w => w.start)) / upy, label: ' shocks' });
    return out;
  }, [run, upy]);

  if (!cat || !s) return <div className="startup">{error ? <p className="notice bad">{error}</p> : <p className="muted">Loading…</p>}</div>;
  const nl = cat.netlist;
  return <>
    <header className="topbar">
      <div className="brand"><span className="mark">%</span>Monetary Policy Lab</div>
      <div className="top-actions">
        <span className={`mode ${s.closed ? 'closed' : 'open'}`}>{s.closed ? 'Closed loop: policy rule sets the rate' : 'Open loop: rate path given'}</span>
        <span className="muted small">solver: {cat.solver ?? 'not available'}</span>
        <label className="theme-pick small">Theme <select value={themeChoice} onChange={e => setThemeChoice(e.target.value as ThemeChoice)}>
          <option value="auto">System</option><option value="light">Light</option><option value="dark">Dark</option>
        </select></label>
      </div>
    </header>
    <div className={`layout3${sideOpen ? '' : ' left-closed'}${rightOpen ? '' : ' right-closed'}${rightWide ? ' right-wide' : ''}`}>
      {!sideOpen ? <aside className="panel rail" aria-label="Settings (folded in)">
        <button className="ghost icon" onClick={() => setSideOpen(true)} title="Show the settings" aria-label="Show the settings" aria-expanded={false}>»</button>
        <span className="rail-label" onClick={() => setSideOpen(true)}>{s.closed ? 'Closed loop' : 'Open loop'} · settings</span>
        {<button className="ghost icon rail-run" onClick={() => void simulate()} disabled={busy} title={busy ? 'Simulating…' : 'Run simulation'} aria-label="Run simulation">{busy ? '…' : '▶'}</button>}
      </aside> : <aside className="panel controls">
        <div className="side-head">
          <span className="small muted">Settings</span>
          <button className="ghost icon" onClick={() => setSideOpen(false)} title="Fold the settings in (bigger circuit map)" aria-label="Fold the settings in" aria-expanded={true}>«</button>
        </div>
        <div className="segmented" role="group" aria-label="Loop">
          <button className={!s.closed ? 'active' : ''} onClick={() => set({ closed: false })}>Open loop</button>
          <button className={s.closed ? 'active' : ''} onClick={() => set({ closed: true })}>Closed loop</button>
        </div>
        {s.closed || tab === 'freq' || tab === 'robust' ? <>
          {(tab === 'freq' || tab === 'robust') && !s.closed && <p className="muted note">Analysis designs the rule; the open-loop setting only sets where the economy is linearised (the base rate below the plots).</p>}
          <h2>Policy rule</h2>
          <p className="muted note">R = R* + Kp·(π − π*) + Ki·∫(π − π*) + Kd·filtered dπ/dt, smoothed by R15·C8 (207 units). Integral and derivative act from the start time.</p>
          <Slider label="Kp (proportional)" value={s.kp} min={0} max={2} step={0.01} onChange={v => set({ kp: v })} hint={`netlist ${nl.kp}`}/>
          <Slider label="Ki (integral)" value={s.ki} min={0} max={2} step={0.01} onChange={v => set({ ki: v })} hint={`netlist ${nl.ki}`}/>
          <Slider label="Kd (derivative)" value={s.kd} min={0} max={10} step={0.05} onChange={v => set({ kd: v })} hint={`netlist ${nl.kd}`}/>
          <Slider label="Derivative filter" value={s.tau_d} min={0.1} max={30} step={0.1} onChange={v => set({ tau_d: v })} format={v => `${v.toFixed(1)} units`} hint="Kd·s/(1 + s·τd); a raw derivative stalls the solver"/>
          <Slider label="Neutral rate R*" value={s.r_star} min={-1} max={6} step={0.05} onChange={v => set({ r_star: v })} format={v => `${v.toFixed(2)} %`}/>
          <Slider label="Inflation target π*" value={s.target_pct} min={0} max={5} step={0.1} onChange={v => set({ target_pct: v })} format={v => `${v.toFixed(1)} %`}/>
          <Slider label="Integral and derivative start" value={s.t_start} min={0} max={600} step={12} onChange={v => set({ t_start: v })} format={v => `${(v / upy).toFixed(1)} yr`}/>
          <label className="check"><input type="checkbox" checked={s.meetings} onChange={e => set({ meetings: e.target.checked })}/>Rate decisions at meetings</label>
          {s.meetings && <>
            <p className="muted note">At each meeting the rate moves toward the smoothed rule by the gap rounded to whole steps (no change when the gap is under half a step), at most the largest move; between meetings it stays put. The rate starts at the rule's rate at rest, rounded to the step. Frequency and robust analysis use the continuous rule.</p>
            <Slider label="Meeting every" value={s.meeting_weeks} min={1} max={26} step={1} onChange={v => set({ meeting_weeks: v })} format={v => `${v.toFixed(0)} weeks (${(v / 52 * upy).toFixed(1)} units)`}/>
            <Slider label="Step" value={s.meeting_step_bp} min={5} max={100} step={5} onChange={v => set({ meeting_step_bp: v })} format={v => `${v.toFixed(0)} bp`}/>
            <Slider label="Largest move per meeting" value={s.meeting_max_steps} min={1} max={8} step={1} onChange={v => set({ meeting_max_steps: v })} format={v => `${v.toFixed(0)} × ${s.meeting_step_bp} = ${(v * s.meeting_step_bp).toFixed(0)} bp`}/>
          </>}
        </> : <>
          <h2>Interest-rate path</h2>
          <p className="muted note">The policy rate is given: a base rate, then a step. The rule's output is still computed, so you can see what it would have asked for.</p>
          <Slider label="Base rate" value={s.rate_pct} min={-1} max={8} step={0.05} onChange={v => set({ rate_pct: v })} format={v => `${v.toFixed(2)} %`}/>
          <Slider label="Step size" value={s.step_pct} min={-3} max={3} step={0.05} onChange={v => set({ step_pct: v })} format={v => `${v >= 0 ? '+' : ''}${v.toFixed(2)} pt`}/>
          <Slider label="Step at" value={s.step_time} min={0} max={cat.time.t_stop} step={12} onChange={v => set({ step_time: v })} format={v => `${(v / upy).toFixed(1)} yr`}/>
        </>}
        <h2>Financial crisis (2008)</h2>
        <p className="muted note">Banks write off part of their net worth B_NW (losses on their assets). Leverage rises, so the wholesale spread rises and banks lend less: investment falls, and with it the capital stock, output and employment. Banks then rebuild their net worth from retained profit.</p>
        <label className="check"><input type="checkbox" checked={s.crisis} onChange={e => set({ crisis: e.target.checked })}/>Crisis in this run</label>
        {s.crisis && <>
          <Slider label="Write-off of bank net worth" value={s.crisis_loss_pct} min={0} max={80} step={1} onChange={v => set({ crisis_loss_pct: v })} format={v => `${v.toFixed(0)} %`} hint="share of the start value NW0"/>
          <Slider label="Crisis at" value={s.crisis_time} min={0} max={cat.time.t_stop} step={12} onChange={v => set({ crisis_time: v })} format={v => `${(v / upy).toFixed(1)} yr`}/>
          <Slider label="Losses spread over" value={s.crisis_width} min={6} max={240} step={6} onChange={v => set({ crisis_width: v })} format={v => `${(v / upy * 12).toFixed(0)} months`}/>
        </>}
        <button className="ghost" onClick={() => void run2008()} disabled={busy} title="Two runs with this crisis: the policy rate fixed at 3.9 %, and the policy rule; shown together">{busy ? 'Simulating…' : 'Run the 2008 comparison: fixed 3.9 % vs policy rule'}</button>
        <p className="muted note">The NAWM-II shocks of 2008/09 (foreign demand, risk premium, ...) are in the Shocks tab.</p>
        <label className="check"><input type="checkbox" checked={s.steady_start} onChange={e => set({ steady_start: e.target.checked })}/>Start in steady state</label>
        {!s.steady_start && <p className="notice warn">The netlist's own start: filtered inflation starts at 0 and jumps to the economy's inflation in the first time units.</p>}
        {s.shocks?.length ? <p className="muted note">This scenario has {s.shocks.length} shock window{s.shocks.length > 1 ? 's' : ''} (Shocks tab).</p> : null}
        <p className="muted note">Click a flow or an element on the map to plot it for the active run (the first run starts by itself).</p>
        <button className="primary" onClick={() => void simulate()} disabled={busy}>{busy ? 'Simulating… (10–15 s)' : 'Run simulation'}</button>
        {(tab === 'freq' || tab === 'robust') && rightOpen && <p className="muted note">The analysis on the right updates by itself when you move a slider. Then run the simulation to see the gains in time.</p>}
        <p className="muted note">Units (model notes, 7 Dec 2026): 120 time units = 1 year (30 = one NAWM-II quarter); money 1 = EUR 100 bn; goods 1 = output worth EUR 100 bn at t = 0 prices.</p>
      </aside>}
      <main className="centre">
        {error && <p className="notice bad">{error}</p>}
        <ModelMap scenario={run?.scenario ?? s} closed={s.closed} run={run} busy={busy} expectSec={run?.seconds ?? 12} locate={locate}
          onLoop={c => { const next = { ...s, closed: c }; setS(next); if (busy) pendingRun.current = true; else void simulate(next); }}/>
      </main>
      {!rightOpen ? <aside className="panel rail right" aria-label="Results (folded in)">
        <button className="ghost icon" onClick={() => setRightOpen(true)} title="Show the results" aria-label="Show the results" aria-expanded={false}>«</button>
        <span className="rail-label" onClick={() => setRightOpen(true)}>Results · {RIGHT_TABS.find(x => x[0] === tab)?.[1]}</span>
      </aside> : <aside className="rightcol" aria-label="Results">
        <div className="rc-head">
          <div className="tabs" role="tablist">
            {RIGHT_TABS.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>)}
          </div>
          <div className="rc-tools">
            <button className="ghost icon" onClick={() => setRightWide(w => !w)} title={rightWide ? 'Narrower results column' : 'Wider results column'} aria-label={rightWide ? 'Narrower results column' : 'Wider results column'}>{rightWide ? '→' : '←'}</button>
            <button className="ghost icon" onClick={() => setRightOpen(false)} title="Fold the results in (bigger circuit map)" aria-label="Fold the results in" aria-expanded={true}>»</button>
          </div>
        </div>
        {tab === 'vars' ? <div className="panel"><ModelVars vars={cat.constants ?? []} draft={s} applied={run?.scenario} set={set} onRun={() => void simulate()} busy={busy}/></div>
          : tab === 'shocks' ? <ShocksView cat={cat} s={s} set={set} run={run} compared={compared} busy={busy} onRunPair={sc => void runShockPair(sc)} upy={upy}/>
          : tab === 'flows' ? (run ? <FlowsView scenario={run.scenario}/> : <div className="panel empty"><p className="muted">Run a simulation first.</p></div>)
          : tab === 'robust' ? <RobustView scenario={s} tOp={tOp} onApply={g => set({ ...g, closed: true })}/>
          : tab === 'freq' ? <Analysis a={an} busy={anBusy} tOp={tOp} setTOp={setTOp} closedMode={s.closed} scenario={s} onPick={(ki, kd) => set({ ki, kd, closed: true })}/>
          : !run ? <div className="panel empty"><p className="muted">{busy ? 'Running the first simulation…' : 'No run yet.'}</p></div> : <>
          <p className="muted note locate-hint">Click a chart or a tile to see where that signal sits in the circuit.</p>
          <SimView cat={cat} run={run} compared={compared} markers={markers} extra={extra} setExtra={setExtra} onLocate={locateOnMap} located={locate?.key}/>
          <RunLibrary runs={runs} activeId={activeId} compareIds={compareIds}
            setActive={id => { setActiveId(id); setCompareIds(c => c.filter(x => x !== id)); const r = runs.find(x => x.id === id); if (r) setS({ ...cat.defaults, ...r.scenario }); }}
            toggleCompare={id => setCompareIds(c => c.includes(id) ? c.filter(x => x !== id) : [...c, id])}
            rename={(id, label) => setRuns(rs => rs.map(r => r.id === id ? { ...r, label } : r))}
            remove={id => { setRuns(rs => rs.filter(r => r.id !== id)); setCompareIds(c => c.filter(x => x !== id)); if (id === activeId) { const rest = runs.filter(r => r.id !== id); setActiveId(rest[rest.length - 1]?.id ?? 0); } }}/>
        </>}
      </aside>}
    </div>
  </>;
}
