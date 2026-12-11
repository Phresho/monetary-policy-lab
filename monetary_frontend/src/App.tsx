import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Analysis, AnalysisResult } from './Analysis';
import { ModelMap } from './ModelMap';
import { FlowsView } from './FlowsView';
import { RobustView } from './RobustView';
import { ModelVars } from './ModelVars';
import { RunLibrary, SimView } from './SimView';
import { ShocksView } from './ShocksView';
import { NawmView } from './NawmView';
import { api } from './api';
import { Marker } from './Chart';
import { autoLabel, Catalogue, Run, SavedRun, Scenario } from './types';
import { applyThemeChoice, storedThemeChoice, ThemeChoice } from './viz';

const MAX_RUNS = 8;
const SIDE_KEY = 'mpl.sideOpen', RIGHT_KEY = 'mpl.rightOpen', LW_KEY = 'mpl.leftWidth', RW_KEY = 'mpl.rightWidth';
// Column widths (px), dragged at the gutters; the circuit map keeps at least MIN_CENTRE
const LW_MIN = 220, LW_MAX = 560, RW_MIN = 360, RW_NARROW = 540, MIN_CENTRE = 460, RAIL = 44, GUTTER = 16, PAD = 40;
const rwWide = () => Math.min(Math.round(window.innerWidth * 0.5), 900);
function storedNum(key: string, dflt: number): number { try { const v = Number(localStorage.getItem(key)); return Number.isFinite(v) && v > 0 ? v : dflt; } catch { return dflt; } }
function storeNum(key: string, v: number) { try { localStorage.setItem(key, String(Math.round(v))); } catch { /* private window */ } }
function stored(key: string, dflt: boolean): boolean { try { const v = localStorage.getItem(key); return v == null ? dflt : v === '1'; } catch { return dflt; } }
function store(key: string, v: boolean) { try { localStorage.setItem(key, v ? '1' : '0'); } catch { /* private window */ } }
// The two pages, picked in the top bar: the lab (its own model, tuning) and the NAWM-II validation (model E, analysis only)
type Page = 'lab' | 'nawm2';
const pageOfHash = (): Page => window.location.hash.startsWith('#nawm2') ? 'nawm2' : 'lab';   // #nawm2/<block or element> opens that part of E's drawing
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
  const [page, setPage] = useState<Page>(pageOfHash);
  useEffect(() => { const on = () => setPage(pageOfHash()); window.addEventListener('hashchange', on); return () => window.removeEventListener('hashchange', on); }, []);
  const goPage = (p: Page) => { window.location.hash = p === 'nawm2' ? 'nawm2' : ''; setPage(p); window.scrollTo(0, 0); };
  const [home, setHome] = useState(0);   // the logo: the circuit map back to the overview
  const [locate, setLocate] = useState<{ key: string; seq: number }>();   // a result clicked on the right: shown on the map
  const [an, setAn] = useState<AnalysisResult>();
  const [anBusy, setAnBusy] = useState(false);
  const [tOp, setTOp] = useState(0);
  const anSeq = useRef(0);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(storedThemeChoice);
  useEffect(() => applyThemeChoice(themeChoice), [themeChoice]);
  const [sideOpen, setSideOpen] = useState(() => stored(SIDE_KEY, true));     // the settings column folds in to a narrow rail
  const [rightOpen, setRightOpen] = useState(() => stored(RIGHT_KEY, true));  // so does the results column
  const [leftW, setLeftW] = useState(() => storedNum(LW_KEY, 300));
  const [rightW, setRightW] = useState(() => storedNum(RW_KEY, RW_NARROW));
  const [winW, setWinW] = useState(() => window.innerWidth);
  useEffect(() => { const on = () => setWinW(window.innerWidth); window.addEventListener('resize', on); return () => window.removeEventListener('resize', on); }, []);
  useEffect(() => store(SIDE_KEY, sideOpen), [sideOpen]);
  useEffect(() => store(RIGHT_KEY, rightOpen), [rightOpen]);
  useEffect(() => storeNum(LW_KEY, leftW), [leftW]);
  useEffect(() => storeNum(RW_KEY, rightW), [rightW]);
  // Widths as shown: the outer columns give way so the circuit map never gets narrower than MIN_CENTRE
  const room = winW - PAD - 2 * GUTTER - MIN_CENTRE;
  const lwShown = sideOpen ? Math.max(LW_MIN, Math.min(leftW, LW_MAX, room - (rightOpen ? RW_MIN : RAIL))) : RAIL;
  const rwShown = rightOpen ? Math.max(RW_MIN, Math.min(rightW, room - lwShown)) : RAIL;
  const rightWide = rightOpen && rwShown >= 720;
  const drag = (side: 'left' | 'right') => (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX, w0 = side === 'left' ? lwShown : rwShown;
    const move = (ev: PointerEvent) => {
      const d = ev.clientX - x0;
      if (side === 'left') setLeftW(Math.max(LW_MIN, Math.min(LW_MAX, w0 + d)));
      else setRightW(Math.max(RW_MIN, Math.min(w0 - d, room - lwShown)));
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); document.body.classList.remove('col-dragging'); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    document.body.classList.add('col-dragging');
  };
  const gutterKeys = (side: 'left' | 'right') => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 50 : 10, d = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
    if (!d) return;
    e.preventDefault();
    if (side === 'left') setLeftW(Math.max(LW_MIN, Math.min(LW_MAX, lwShown + d)));
    else setRightW(Math.max(RW_MIN, Math.min(rwShown - d, room - lwShown)));
  };
  const gutter = (side: 'left' | 'right', active: boolean) => active
    ? <div className={`gutter ${side}`} role="separator" aria-orientation="vertical" tabIndex={0} aria-label={side === 'left' ? 'Width of the settings column' : 'Width of the results column'}
        title="Drag to change the width (double-click: default)" onPointerDown={drag(side)} onKeyDown={gutterKeys(side)}
        onDoubleClick={() => side === 'left' ? setLeftW(300) : setRightW(RW_NARROW)}/>
    : <div className={`gutter ${side} off`} aria-hidden="true"/>;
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

  const topbar = <header className="topbar">
    <div className="top-left">
      <button className="brand" onClick={() => { goPage('lab'); setHome(h => h + 1); }} title="Back to the system and control overview">
        <span className="mark">%</span>Monetary Policy Lab</button>
      <label className="page-pick"><span className="sr-only">Page</span>
        <select value={page} onChange={e => goPage(e.target.value as Page)} aria-label="Page">
          <option value="lab">Control lab (the lab's model)</option>
          <option value="nawm2">NAWM-II validation (model E)</option>
        </select></label>
    </div>
    <div className="top-actions">
      {page === 'lab' && s && <span className={`mode ${s.closed ? 'closed' : 'open'}`}>{s.closed ? 'Closed loop: policy rule sets the rate' : 'Open loop: rate path given'}</span>}
      {page === 'lab' && cat && <span className="muted small">solver: {cat.solver ?? 'not available'}</span>}
      <label className="theme-pick small">Theme <select value={themeChoice} onChange={e => setThemeChoice(e.target.value as ThemeChoice)}>
        <option value="auto">System</option><option value="light">Light</option><option value="dark">Dark</option>
      </select></label>
    </div>
  </header>;
  if (page === 'nawm2') return <>{topbar}<NawmView/></>;
  if (!cat || !s) return <>{topbar}<div className="startup">{error ? <p className="notice bad">{error}</p> : <p className="muted">Loading…</p>}</div></>;
  const nl = cat.netlist;
  return <>
    {topbar}
    <div className={`layout3${sideOpen ? '' : ' left-closed'}${rightOpen ? '' : ' right-closed'}${rightWide ? ' right-wide' : ''}`}
      style={{ '--lw': `${lwShown}px`, '--rw': `${rwShown}px` } as React.CSSProperties}>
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
          <Slider label="Kp (proportional)" value={s.kp} min={0} max={2} step={0.01} onChange={v => set({ kp: v })} hint={`netlist ${nl.kp}`}/>
          <Slider label="Ki (integral)" value={s.ki} min={0} max={2} step={0.01} onChange={v => set({ ki: v })} hint={`netlist ${nl.ki}`}/>
          <Slider label="Kd (derivative)" value={s.kd} min={0} max={10} step={0.05} onChange={v => set({ kd: v })} hint={`netlist ${nl.kd}`}/>
          <Slider label="Derivative filter" value={s.tau_d} min={0.1} max={30} step={0.1} onChange={v => set({ tau_d: v })} format={v => `${v.toFixed(1)} units`}/>
          <Slider label="Neutral rate R*" value={s.r_star} min={-1} max={6} step={0.05} onChange={v => set({ r_star: v })} format={v => `${v.toFixed(2)} %`}/>
          <Slider label="Inflation target π*" value={s.target_pct} min={0} max={5} step={0.1} onChange={v => set({ target_pct: v })} format={v => `${v.toFixed(1)} %`}/>
          <Slider label="Integral and derivative start" value={s.t_start} min={0} max={600} step={12} onChange={v => set({ t_start: v })} format={v => `${(v / upy).toFixed(1)} yr`}/>
          <label className="check"><input type="checkbox" checked={s.meetings} onChange={e => set({ meetings: e.target.checked })}/>Rate decisions at meetings</label>
          {s.meetings && <>
            <Slider label="Meeting every" value={s.meeting_weeks} min={1} max={26} step={1} onChange={v => set({ meeting_weeks: v })} format={v => `${v.toFixed(0)} weeks (${(v / 52 * upy).toFixed(1)} units)`}/>
            <Slider label="Step" value={s.meeting_step_bp} min={5} max={100} step={5} onChange={v => set({ meeting_step_bp: v })} format={v => `${v.toFixed(0)} bp`}/>
            <Slider label="Largest move per meeting" value={s.meeting_max_steps} min={1} max={8} step={1} onChange={v => set({ meeting_max_steps: v })} format={v => `${v.toFixed(0)} × ${s.meeting_step_bp} = ${(v * s.meeting_step_bp).toFixed(0)} bp`}/>
          </>}
        </> : <>
          <h2>Interest-rate path</h2>
          <Slider label="Base rate" value={s.rate_pct} min={-1} max={8} step={0.05} onChange={v => set({ rate_pct: v })} format={v => `${v.toFixed(2)} %`}/>
          <Slider label="Step size" value={s.step_pct} min={-3} max={3} step={0.05} onChange={v => set({ step_pct: v })} format={v => `${v >= 0 ? '+' : ''}${v.toFixed(2)} pt`}/>
          <Slider label="Step at" value={s.step_time} min={0} max={cat.time.t_stop} step={12} onChange={v => set({ step_time: v })} format={v => `${(v / upy).toFixed(1)} yr`}/>
        </>}
        <label className="check"><input type="checkbox" checked={s.steady_start} onChange={e => set({ steady_start: e.target.checked })}/>Start in steady state</label>
        {!s.steady_start && <p className="notice warn">The netlist's own start: filtered inflation starts at 0 and jumps to the economy's inflation in the first time units.</p>}
        {s.shocks?.length ? <p className="muted note">This scenario has {s.shocks.length} shock window{s.shocks.length > 1 ? 's' : ''} (Shocks tab).</p> : null}
        <button className="primary" onClick={() => void simulate()} disabled={busy}>{busy ? 'Simulating… (10–15 s)' : 'Run simulation'}</button>
        {(tab === 'freq' || tab === 'robust') && rightOpen && <p className="muted note">The analysis on the right updates by itself when you move a slider. Then run the simulation to see the gains in time.</p>}
        <p className="muted note">120 time units = 1 year · money 1 = EUR 100 bn</p>
      </aside>}
      {gutter('left', sideOpen)}
      <main className="centre">
        {error && <p className="notice bad">{error}</p>}
        <ModelMap scenario={run?.scenario ?? s} draft={s} onGain={set} closed={s.closed} run={run} busy={busy} expectSec={run?.seconds ?? 12} locate={locate} home={home}
          onLoop={c => { const next = { ...s, closed: c }; setS(next); if (busy) pendingRun.current = true; else void simulate(next); }}/>
      </main>
      {gutter('right', rightOpen)}
      {!rightOpen ? <aside className="panel rail right" aria-label="Results (folded in)">
        <button className="ghost icon" onClick={() => setRightOpen(true)} title="Show the results" aria-label="Show the results" aria-expanded={false}>«</button>
        <span className="rail-label" onClick={() => setRightOpen(true)}>Results · {RIGHT_TABS.find(x => x[0] === tab)?.[1]}</span>
      </aside> : <aside className="rightcol" aria-label="Results">
        <div className="rc-head">
          <div className="tabs" role="tablist">
            {RIGHT_TABS.map(([id, label]) => <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>{label}</button>)}
          </div>
          <div className="rc-tools">
            <button className="ghost icon" onClick={() => setRightW(rightWide ? RW_NARROW : rwWide())} title={rightWide ? 'Narrower results column' : 'Wider results column'} aria-label={rightWide ? 'Narrower results column' : 'Wider results column'}>{rightWide ? '→' : '←'}</button>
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
