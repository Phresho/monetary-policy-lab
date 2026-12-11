import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { Chart } from './Chart';
import { Plot } from './Plot';
import { SavedRun, Scenario, ShockShape } from './types';
import { sectorColor, Theme, useTheme, withAlpha } from './viz';

// The circuit map, after the housing app's model map (Jesse), in layers that unfold in place:
//   the feedback loop of the literature figure (ECB macroeconomic models): target setting, Σ, controller (ECB: the
//   policy rule and the rate smoothing), the input u (the policy rate r) through a switch from the controller (closed
//   loop) or the given rate path (open loop, feedback cut), the plant, the output (inflation), the economic shock d;
//   the plant opened: the boxes of the user's LTspice drawing in its own arrangement (Households, Banks, Fiscal
//   Authority, NFC, Foreign Sector) at their exact places, with the user's own wires between them; a closed box covers
//   its part of the circuit, opening it lifts the cover (Banks and NFC first show their sub-agents), so the wiring is
//   the drawing's at every level; port marks where wires cross a box edge.
// The current sources drawn outside the plant boxes are imported variables, shown in a dashboard below the map.
// Nothing is plotted until a port, element, instrument or tile is clicked.

interface El { name: string; ref: string; symbol: string; kind: string; rot: string; x: number; y: number; pins: number[][]; sector: string | null; expr: string; nodes: string[];
  nawm?: { tag: string; note: string } | null }   // model E only: the element's NAWM-II reference
interface Rect { x1: number; y1: number; x2: number; y2: number; title: string | null }
interface Txt { x: number; y: number; align: string; size: number; text: string }
interface Flow { element: string; ref: string; kind: string; from: string; to: string; node: string; steady: number }
export interface MapData { bounds: number[]; wires: number[][]; wire_nodes: (string | null)[]; flags: { x: number; y: number; name: string; ground: boolean }[]; rects: Rect[]; sectors: string[]; texts: Txt[]; elements: El[]; flows: Flow[] }
interface Trace { element: string; trace: string; years: number[]; values: number[] }
// a wire crossing a box edge: f (flow, with its name) on a flow wire; ret: the nearest return wire on the same edge
type Port = { x: number; y: number; node: string; box: string; ground: boolean; gap: number; vert: boolean; name: string; ret?: { x: number; y: number } }
type Box = { x: number; y: number; w: number; h: number };
type VB = [number, number, number, number];

// ---------------------------------------------------------------- the blocks
// The loop follows the literature figure (ECB macroeconomic models): target setting → Σ → controller (ECB) → u (the
// policy rate r) → plant (economy) → output (inflation) → back to Σ; an economic shock d enters the plant. In open loop the
// switch takes u from the given rate path and the feedback is open.
// The plant is the user's drawing at one scale: its boxes at their own places, its own wires between them. A closed
// box covers its part of the circuit; opening it lifts the cover, so the wiring is right at every level.
const PLANT = 'Plant';
const CHILDREN: Record<string, string[]> = {
  [PLANT]: ['Households', 'Banks', 'Fiscal Authority', 'NFC', 'Foreign Sector'],
  Banks: ['Wholesale banks', 'Retail banks'],
  NFC: ['Domestic goods producers', 'Intermediate goods producer', 'Capital producers'],
};
const PARENT: Record<string, string> = Object.fromEntries(Object.entries(CHILDREN).flatMap(([p, cs]) => cs.map(c => [c, p])));
// the loop's blocks; the target π* and the open-loop rate path are bullets on their lines, not blocks
const LOOP = ['Controller', PLANT, 'Output'];
// block -> box of the LTspice drawing whose circuit it holds (plant blocks are the drawing's boxes themselves)
const DRAWING: Record<string, string> = { Controller: 'Central Bank', Output: 'CPI values' };
const drawingOf = (id: string) => DRAWING[id] ?? (id === PLANT ? undefined : id);
const blockOfDrawing = (title: string) => Object.entries(DRAWING).find(([, v]) => v === title)?.[0] ?? title;
const TITLE: Record<string, [string, string]> = {   // title and subtitle, as in the figure
  Controller: ['ECB', 'policy rule'],
  [PLANT]: ['Eurozone economy', 'NAWM-II multiport'],
  Output: ['Eurostat', 'HICP'],
};
const disp = (id: string) => TITLE[id]?.[0] ?? id;   // the name shown for a block (the ids stay as in the code)
const INFO: Record<string, { role: string; about: string; element?: string }> = {
  Controller: { role: 'ECB', about: 'The policy rule B_PI and the smoothing R15·C8 set the policy rate r.' },
  [PLANT]: { role: 'Eurozone economy', about: 'Households, banks, fiscal authority, firms (NFC) and the foreign sector. Open it for the agents.' },
  Output: { role: 'Eurostat', about: 'Measures the price level P and inflation π (filtered), fed back to Σ.' },
  Households: { role: 'agent', about: 'Income, consumption decision, savings and deposits, bonds, loans for investment, labour services and the taxes households pay.' },
  Banks: { role: 'agent', about: 'Wholesale and retail banks. Open it for the two.' },
  'Wholesale banks': { role: 'sub-agent of Banks', about: 'Bank balance sheet: deposits, wholesale loans, bond holdings, net worth and dividends.' },
  'Retail banks': { role: 'sub-agent of Banks', about: 'Loans to firms and capital producers, funded by wholesale loans.' },
  'Fiscal Authority': { role: 'agent', about: 'Government spending, taxes, bond issuance, coupons and debt.' },
  NFC: { role: 'agent', about: 'Non-financial corporations: the goods market (drawn in the NFC box itself), domestic goods producers and capital producers. Open it for them.' },
  'Domestic goods producers': { role: 'sub-agent of NFC', about: 'Production, revenue, labour demand, wages, loans and interest.' },
  'Intermediate goods producer': { role: 'sub-agent of NFC', about: 'Aggregate supply into the goods market and the inventory buffer.' },
  'Capital producers': { role: 'sub-agent of NFC', about: 'Investment financing (R_fin) and capital income paid to households.' },
  'Foreign Sector': { role: 'agent', about: 'Imports, exports, foreign bonds and the exchange rate.' },
};
// the figure's colours
const FIG = {
  target: { fill: '#fff2a8', stroke: '#e3c23a', sub: '#7a6400' },
  ctrl: { fill: '#ffd21a', stroke: '#d9a400', sub: '#c0392b' },
  path: { fill: '#fff8d6', stroke: '#c9a227', sub: '#7a6400' },
  plant: { fill: '#7f9dba', stroke: '#5b7c9c', sub: '#1d3550' },
  output: { fill: '#6aa84f', stroke: '#3f7d2c', sub: '#173d0c' },
  region: { fill: '#e9e9e9', stroke: '#9a9a9a' },
  dist: '#e53935', line: '#2b2b2b', off: '#b8c2bd',
};
// The flows of goods (the goods market: supply into it, demand out of it). A wire whose node carries one of them is
// drawn in the goods colour (orange), and so is labour (a flow of labour services); every other flow wire carries money (ECB blue).
const GOODS_FLOWS = new Set(['Domestic_Supply', 'Imported_supply', 'Domestic_Demand', 'HH_goods', 'Public_Demand', 'Aggregate_Supply', 'Foreign_Demand', 'Investment_goods', 'Labour_Service']);
// Buses (after the housing app's bus view, J. de Klerk): with the economy open, the cables between the agents are
// replaced by one bus per conserved quantity (money; goods, labour services included). A bus is one node, so its flows add up to zero;
// every agent port reaches its bus by a short stub. The returns run through ground, so they are not drawn.
type Quantity = 'money' | 'goods';
const BUS_ORDER: Quantity[] = ['money', 'goods'];
const BUS_LABEL: Record<Quantity, string> = { money: 'Money (EUR)', goods: 'Goods and labour services' };
// The nodes of the goods and labour cables: the node of each goods flow, and both ends of a goods element drawn between
// the agents (Labour_Service runs from the firms' n_bid to the households' n_wreal, so the whole cable is labour)
const goodsNodeSet = (m: MapData) => new Set([...m.flows.filter(f => GOODS_FLOWS.has(f.ref)).map(f => f.node),
  ...m.elements.filter(e => !e.sector && GOODS_FLOWS.has(e.ref)).flatMap(e => e.nodes)].filter(n => n !== '0'));
// The goods and labour parts of the circuit: every node of an element that carries goods or labour (also inside the
// agents: exports N025-N026, imports N023, production Goods, capital n_K), for the units on a chart
const domainOf = (m: MapData, test: (ref: string) => boolean) => new Set(m.elements.filter(e => test(e.ref)).flatMap(e => e.nodes).filter(n => n !== '0'));
const labourNodeSet = (m: MapData) => new Set([...m.flows.filter(f => /labour/i.test(f.ref)).map(f => f.node),
  ...m.elements.filter(e => !e.sector && /labour/i.test(e.ref)).flatMap(e => e.nodes)].filter(n => n !== '0'));
// What a cable carries, in words and in units a reader knows. The model's flows are per time unit (120 per year):
// money 1 = EUR 100 bn, goods are a count (#), labour 1 = 1 million FTE-years.
type Carried = 'money' | 'goods' | 'labour';
const CARRIED: Record<Carried, { what: string; unit: string; scale: number; fmt: string; note?: string }> = {
  money: { what: 'Money', unit: 'EUR bn per year', scale: 100 * 120, fmt: ',.0f' },
  goods: { what: 'Goods', unit: 'goods per year (#)', scale: 120, fmt: ',.1f' },
  labour: { what: 'Labour services', unit: 'million FTE per year', scale: 120, fmt: ',.1f' },
};
const BUS_OFF = 90, BUS_STAGGER = 45;   // stub: distance out of a side edge, and the spacing of stubs on one edge (drawing units)
// The breadboard under the circuit when zoomed in on the components: hole pitch in drawing units, and its opacity from
// the pitch on screen (pixels): hidden below 14 px, fully there from 30 px.
const BB = 64;
const bbOp = (pitchPx: number) => Math.max(0, Math.min(1, (pitchPx - 14) / 16));
const FIG_BAR = 30;   // the header bar of a closed loop block (the + sits in it, as on the plant's agents)

// ---------------------------------------------------------------- layout (map units)
const HEAD = 40;   // header band of a block
const SUM = { x: 340, y: 386, r: 24 };
const TGT_X = SUM.x - 230;   // the target π*: a bullet at the start of its line to Σ
const CTRL: Box = { x: 460, y: 300, w: 250, h: 172 };
const RATE: Box = { x: 460, y: 520, w: 250, h: 104 };
const SWITCH_X = 860;   // where u is taken from the controller (closed) or the rate path (open)
const P_CLOSED: Box = { x: 1080, y: 256, w: 440, h: 260 };
const YC = CTRL.y + CTRL.h / 2;   // the loop's axis: e, u, P run along it
// Eurostat (the CPI values of the drawing): closed a small block; opened in place, growing round the loop's axis
const OUT_OPEN = { w: 440, h: 520 };
const outputBox = (p: Box, opened = false): Box => opened ? { x: p.x + p.w + 200, y: YC - OUT_OPEN.h / 2, w: OUT_OPEN.w, h: OUT_OPEN.h } : { x: p.x + p.w + 200, y: YC - 60, w: 240, h: 120 };
// The PID figure of the central bank (TikZ cm x 100, y up): its viewBox, and its scale when the block is opened.
const PID = { x0: -545, y0: -185, w: 1460, h: 370, s: 0.75 };
const PID_VB = `${PID.x0} ${PID.y0} ${PID.w} ${PID.h}`;
// The opened central bank is drawn in place, its figure on the loop's axis: e enters at its left edge, r leaves at its
// right edge, and everything right of it (switch, economy, inflation measurement) moves right by `shift`.
const CTRL_OPEN: Box = { x: CTRL.x, y: YC + PID.y0 * PID.s - HEAD - 10, w: PID.w * PID.s, h: HEAD + 10 + PID.h * PID.s + 62 };
type LoopLy = { ctrl: Box; rate: Box; switchX: number; pClosed: Box; shift: number };
const loopLy = (ctrlOpen: boolean): LoopLy => {
  const c = ctrlOpen ? CTRL_OPEN : CTRL, shift = c.w - CTRL.w;
  return { ctrl: c, rate: { ...RATE, y: c.y + c.h + 48 }, switchX: SWITCH_X + shift, pClosed: { ...P_CLOSED, x: P_CLOSED.x + shift }, shift };
};
type R4 = { x1: number; y1: number; x2: number; y2: number };
// The opened plant is the drawing itself at one scale K: every box at its exact place, the wires between them as drawn.
const K = 0.31, MARGIN = 140;
type View = { x: number; y: number; w: number; h: number };
type Geo = { VIEW: View; P_OPEN: Box; mapRect: (r: R4) => Box; inView: (x: number, y: number) => boolean };
function makeGeo(v: View, shift = 0): Geo {
  const P_OPEN: Box = { x: 1080 + shift, y: 120, w: v.w * K, h: v.h * K + HEAD };
  return { VIEW: v, P_OPEN,
    mapRect: r => ({ x: P_OPEN.x + (r.x1 - v.x) * K, y: P_OPEN.y + HEAD + (r.y1 - v.y) * K, w: (r.x2 - r.x1) * K, h: (r.y2 - r.y1) * K }),
    inView: (x, y) => x >= v.x && x <= v.x + v.w && y >= v.y && y <= v.y + v.h };
}
// The part of the drawing that is the plant: its boxes, every element in them, and every wire of their nodes (the
// drawing's long connecting wires run outside the boxes); ground wires near the boxes. Plus a margin.
function plantView(m: MapData, rects: Record<string, R4>, inPlantBox: (t: string) => boolean): View {
  const boxes = Object.entries(rects).filter(([k]) => inPlantBox(k)).map(([, r]) => r);
  const bx = { x1: Math.min(...boxes.map(r => r.x1)), y1: Math.min(...boxes.map(r => r.y1)), x2: Math.max(...boxes.map(r => r.x2)), y2: Math.max(...boxes.map(r => r.y2)) };
  const nodes = new Set<string>(m.flows.map(f => f.node));
  for (const e of m.elements) if (e.sector && inPlantBox(e.sector)) for (const n of e.nodes) if (n !== '0') nodes.add(n);
  const xs = [bx.x1, bx.x2], ys = [bx.y1, bx.y2], near = (x: number, y: number) => x > bx.x1 - 500 && x < bx.x2 + 500 && y > bx.y1 - 500 && y < bx.y2 + 500;
  m.wires.forEach((w, i) => {
    const n = m.wire_nodes[i];
    if ((n && n !== '0' && nodes.has(n)) || (n === '0' && near(w[0], w[1]) && near(w[2], w[3]))) { xs.push(w[0], w[2]); ys.push(w[1], w[3]); }
  });
  const x1 = Math.min(...xs) - MARGIN, y1 = Math.min(...ys) - MARGIN;
  return { x: x1, y: y1, w: Math.max(...xs) + MARGIN - x1, h: Math.max(...ys) + MARGIN - y1 };
}
const GEO0 = makeGeo({ x: 950, y: 980, w: 7750, h: 5910 });
// where the segment p-q crosses the border of r (Liang-Barsky): the points strictly inside the segment
function crossings(p: number[], q: number[], r: R4): number[][] {
  const dx = q[0] - p[0], dy = q[1] - p[1], out: number[][] = [];
  let t0 = 0, t1 = 1;
  for (const [pp, qq] of [[-dx, p[0] - r.x1], [dx, r.x2 - p[0]], [-dy, p[1] - r.y1], [dy, r.y2 - p[1]]]) {
    if (pp === 0) { if (qq < 0) return []; continue; }
    const t = qq / pp;
    if (pp < 0) { if (t > t1) return []; if (t > t0) t0 = t; } else { if (t < t0) return []; if (t < t1) t1 = t; }
  }
  for (const t of [t0, t1]) if (t > 1e-9 && t < 1 - 1e-9) out.push([p[0] + dx * t, p[1] + dy * t]);
  return out;
}


const kindColor = (t: Theme): Record<string, string> => ({ resistor: t.ink2, inductor: t.sectors[0], capacitor: t.sectors[2], 'behavioural current': t.sectors[1], 'current source': t.sectors[1], 'behavioural voltage': t.sectors[6], 'voltage source': t.sectors[6] });
const pretty = (s: string) => s.replace(/_/g, ' ');

// Glyphs in LTspice symbol coordinates, between the symbol's pins (see backend/monetary/schematic.py PINS).
export function Glyph({ symbol }: { symbol: string }) {
  switch (symbol) {
    case 'res': return <path d="M16 16 V30 L28 36 L4 44 L28 52 L4 60 L28 68 L4 76 L16 82 V96"/>;
    case 'ind': case 'ind2': return <path d="M16 16 V28 a7 7 0 0 1 0 14 a7 7 0 0 1 0 14 a7 7 0 0 1 0 14 a7 7 0 0 1 0 14 V96"/>;
    case 'cap': return <><path d="M16 0 V26 M16 38 V64"/><path d="M0 26 H32 M0 38 H32" strokeWidth={5}/></>;
    case 'bv': case 'voltage': return <><path d="M0 16 V32 M0 80 V96 M0 32 L24 56 L0 80 L-24 56 Z"/><path d="M-6 44 H6 M0 38 V50 M-6 68 H6" strokeWidth={2.5}/></>;
    case 'bi2': return <><path d="M0 0 V16 M0 64 V80 M0 16 L24 40 L0 64 L-24 40 Z"/><path d="M0 54 V28 M-6 34 L0 26 L6 34" strokeWidth={2.5}/></>;
    default: return <><path d="M0 0 V16 M0 64 V80 M0 16 L24 40 L0 64 L-24 40 Z"/><path d="M0 26 V52 M-6 46 L0 54 L6 46" strokeWidth={2.5}/></>;
  }
}
export const transform = (e: { x: number; y: number; rot: string }) => `translate(${e.x} ${e.y})${e.rot.startsWith('M') ? ' scale(-1 1)' : ''} rotate(${Number(e.rot.slice(1))})`;

// two hex colours blended (an opaque tint for the cover of a closed box)
const mix = (a: string, b: string, k: number) => { const p = (h: string) => { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; };
  const x = p(a), y = p(b); return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * k)).join(',')})`; };
const within = (outer: string, inner: string) => { let v: string | undefined = inner; while (v) { v = PARENT[v]; if (v === outer) return true; } return false; };
const inPlant = (id: string) => within(PLANT, id);
interface DashVar { name: string; ref: string; group: string; expr: string; constant?: boolean; box: string | null; readers: { name: string; ref: string; sector: string | null }[] }
type DashVals = { years: number[]; series: Record<string, number[]> };
const T_DEFAULT = 13.33;
// A validation run (Shocks tab, 2006-2025: backend validation.py, t_stop 3000 with a 5-year run-in) is shown in calendar
// years: t = 0 is 2001. The time state stays in model years; only what is shown is shifted.
const VAL_T_STOP = 3000, VAL_YEAR0 = 2001;   // years of a default run; a longer run (the 2006-2025 validation) sets its own end
type Sel = { type: 'block' | 'port' | 'node' | 'el' | 'instr' | 'pid'; id: string; q?: 'e' | 'f'; fl?: string };   // fl: the flow picked on a cable with several
// a pinned details card: its selection, where it sits in the map panel, and its own trace (sk: the scenario and trace it belongs to)
type Pin = { key: number; sel: Sel; at: [number, number]; trace?: Trace; busy: boolean; sk: string };
const fmt = (v: number) => !isFinite(v) ? '–' : Math.abs(v) >= 100 ? v.toFixed(1) : Math.abs(v) >= 1 ? v.toFixed(3) : v.toPrecision(3);

// transfer function between two picked flows (POST /api/transfer): an extra flow into the first, the second's current
interface TF { input: string; output: string; closed: boolean; note: string; w: number[]; cycle_yr: number[]; mag_db: number[]; phase_deg: number[];
  dc_gain: number; zero: boolean; fit: { order: number; rel_rms_pct: number } | null; verdict?: string;
  poles: { re: number; im: number; cycle_yr: number | null }[]; zeros: { re: number; im: number; cycle_yr: number | null }[]; step: { years: number[]; y: number[] } | null }
// loop signals of the figure -> the element that carries them
const INSTR_EL: Record<string, string> = { u: 'B§R', rpath: 'B§R', d: 'B§Shock', 'pi*': 'B§Target_CPI', pi: 'B§CPI_filtered', P: 'B§P' };
const SIGNAL_NAME: Record<string, string> = { 'B§R': 'u = policy rate r', 'B§CPI_filtered': 'π (filtered inflation)', 'B§Target_CPI': 'π* (target)', 'B§Shock': 'd (economic shock)', 'B§P': 'price level P' };
const LOGX = { type: 'log', title: { text: 'frequency (rad/yr)' }, exponentformat: 'power' };
const cycTxt = (v: number) => v >= 1 ? `${v.toFixed(1)} yr` : v >= 1 / 12 ? `${(v * 12).toFixed(1)} months` : `${(v * 365).toFixed(0)} days`;

// The central bank's rule as a classic PID (after the user's TikZ figure): e = π_f − π* splits into P, I and D with the
// gains filled in, a bus sums them into Σ with the neutral rate r*, the effective lower bound (the max(−0.5 %, …) of
// B_PI) clips the result, and the smoothing R15·C8 gives the policy rate r. Units: the TikZ cm × 100, y up. Each part
// is clickable: its share of the control effort over the run opens in the details panel; `now` holds each part's
// value (in %) at the moment shown on the time bar.
type PidNow = Partial<Record<'e' | 'P' | 'I' | 'D' | 'rstar' | 'sat' | 'smooth' | 'r', number>>;
// The gains shown are the settings being edited (live, before a run); ▲ ▼ in each K box step its gain.
const GAIN_STEP = { kp: 0.01, ki: 0.005, kd: 0.05 } as const;
type GainKey = keyof typeof GAIN_STEP;
function PidFigure({ sc, t, pick, onPart, now, at, atLabel, active, onStep, stale }: { sc?: Scenario; t: Theme; pick: (id: string) => string; onPart: (part: string, ctrl: boolean) => void; now?: PidNow; at?: number; atLabel?: string; active?: string;
  onStep?: (key: GainKey, dir: 1 | -1) => void; stale?: boolean }) {
  const Y = (y: number) => -y * 100, X = (x: number) => x * 100;
  const ink = t.ink, red = '#c0392b', box = { fill: t.panel, stroke: ink, strokeWidth: 1.6 };
  const v = (x: number | undefined) => x == null ? '–' : String(Number(x.toPrecision(3)));
  const pct = (id: keyof PidNow) => now?.[id] == null ? '' : `${now[id]! >= 0 ? '+' : '−'}${Math.abs(now[id]!).toFixed(2)} %`;
  const filt = sc?.derivative !== 'netlist';
  const part = (id: string, node: ReactNode) => <g className={'pid-part' + pick(id) + (active === id ? ' on' : '')} data-pid={id} onClick={e => { e.stopPropagation(); onPart(id, e.ctrlKey || e.metaKey); }}>
    <title>Click: the share of {id === 'e' ? 'the error' : id === 'r' ? 'the policy rate' : 'this part'} in the control effort over the run</title>{node}</g>;
  const arrow = (d: string) => <path d={d} fill="none" stroke={ink} strokeWidth={1.6} markerEnd="url(#pid-ah)"/>;
  // ▲ ▼ at the right of a K box: step the gain (the click does not open the part's plot)
  const stepper = (y: number, key: GainKey) => onStep && <g className="pid-step">
    {([1, -1] as const).map(dir => <g key={dir} data-gainstep={key} onClick={e => { e.stopPropagation(); onStep(key, dir); }}>
      <title>{dir > 0 ? 'Raise' : 'Lower'} {key === 'kp' ? 'Kp' : key === 'ki' ? 'Ki' : 'Kd'} by {GAIN_STEP[key]}</title>
      <rect x={X(1.3) - 34} y={Y(y) + (dir > 0 ? -45 : 1)} width={32} height={44} fill="transparent"/>
      <path d={dir > 0 ? `M${X(1.3) - 30} ${Y(y) - 10} L${X(1.3) - 18} ${Y(y) - 32} L${X(1.3) - 6} ${Y(y) - 10} Z` : `M${X(1.3) - 30} ${Y(y) + 10} L${X(1.3) - 18} ${Y(y) + 32} L${X(1.3) - 6} ${Y(y) + 10} Z`}
        fill={t.ink2}/></g>)}</g>;
  const pidBox = (y: number, main: ReactNode, id: 'P' | 'I' | 'D', key: GainKey) => part(id, <>
    <rect x={X(-1.3)} y={Y(y) - 47} width={260} height={94} {...box}/>
    <text x={-14} y={Y(y) - 6} textAnchor="middle" fontSize={25} fill={stale ? '#c0392b' : ink}>{main}</text>
    <text x={-14} y={Y(y) + 30} textAnchor="middle" fontSize={16} fontWeight={650} fill={t.ink}>{pct(id)}</text>
    {stepper(y, key)}</>);
  return <g className="pid">
    <defs><marker id="pid-ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto"><path d="M0 0 L10 5 L0 10 Z" fill={ink}/></marker></defs>
    {part('e', <>{arrow(`M${X(-5.45)} 0 H${X(-2)}`)}<path d={`M${X(-5.45)} -16 H${X(-2)} V16 H${X(-5.45)} Z`} fill="transparent"/>
      <text x={X(-4.7)} y={-12} fontSize={24} fill={ink}>e = π<tspan fontSize={16} dy={6}>f</tspan><tspan dy={-6}> − π*</tspan></text>
      <text x={X(-4.7)} y={30} fontSize={16} fontWeight={650} fill={ink}>{pct('e')}</text></>)}
    <path d={`M${X(-1.95)} ${Y(1.2)} V${Y(-1.2)}`} stroke={ink} strokeWidth={1.6}/>
    {arrow(`M${X(-1.95)} ${Y(1.2)} H${X(-1.3)}`)}{arrow(`M${X(-1.95)} 0 H${X(-1.3)}`)}{arrow(`M${X(-1.95)} ${Y(-1.2)} H${X(-1.3)}`)}
    {pidBox(1.2, <>{v(sc?.kp)} · e</>, 'P', 'kp')}
    {pidBox(0, <>{v(sc?.ki)} · ∫e</>, 'I', 'ki')}
    {pidBox(-1.2, <>{v(sc?.kd)} · ė{filt ? '' : ' (raw)'}</>, 'D', 'kd')}
    <path d={`M${X(1.3)} ${Y(1.2)} H${X(2.15)} M${X(1.3)} 0 H${X(2.15)} M${X(1.3)} ${Y(-1.2)} H${X(2.15)} M${X(2.15)} ${Y(1.2)} V${Y(-1.2)}`} stroke={ink} strokeWidth={1.6} fill="none"/>
    {arrow(`M${X(2.15)} 0 H${X(2.95 - 0.31)}`)}
    <circle cx={X(2.95)} cy={0} r={31} {...box}/><text x={X(2.95)} y={9} textAnchor="middle" fontSize={28} fill={ink}>Σ</text>
    {part('rstar', <>{arrow(`M${X(2.95)} ${Y(1.3)} V${Y(0.31)}`)}<path d={`M${X(2.6)} ${Y(1.75)} H${X(3.3)} V${Y(0.35)} H${X(2.6)} Z`} fill="transparent"/>
      <text x={X(2.95)} y={Y(1.42)} textAnchor="middle" fontSize={23} fill={ink}>r*{sc ? ` = ${sc.r_star.toFixed(2)} %` : ''}</text></>)}
    {arrow(`M${X(2.95 + 0.31)} 0 H${X(4.4)}`)}
    {part('sat', <>
      <rect x={X(4.4)} y={-65} width={130} height={130} {...box}/>
      <path d={`M${X(4.5)} 0 H${X(5.4)} M${X(4.95)} -50 V50`} stroke={t.muted} strokeWidth={1}/>
      <path d={`M${X(4.45)} 30 H${X(4.72)} L${X(5.4)} -38`} stroke={red} strokeWidth={2.4} fill="none"/>
      <text x={X(4.95)} y={90} textAnchor="middle" fontSize={20} fill={red}>r̲ = −0.5 %</text>
      <text x={X(4.95)} y={114} textAnchor="middle" fontSize={16} fontWeight={650} fill={ink}>{pct('sat')}</text></>)}
    {arrow(`M${X(5.7)} 0 H${X(6.45)}`)}
    {part('smooth', <>
      <rect x={X(6.45)} y={-37} width={150} height={74} {...box} strokeDasharray="6 4"/>
      <text x={X(7.2)} y={8} textAnchor="middle" fontSize={21} fill={ink}>1/(1 + 207 s)</text></>)}
    {part('r', <>{arrow(`M${X(7.95)} 0 H${X(9.15)}`)}<path d={`M${X(7.95)} -16 H${X(9.15)} V16 H${X(7.95)} Z`} fill="transparent"/>
      <text x={X(8.55)} y={-12} textAnchor="middle" fontSize={26} fill={ink}>r</text>
      <text x={X(8.55)} y={32} textAnchor="middle" fontSize={16} fontWeight={650} fill={ink}>{pct('r')}</text></>)}
    {at != null && now && <text x={X(-5.3)} y={Y(1.62)} fontSize={15} fill={t.ink2}>{atLabel ?? `t = ${at.toFixed(1)} yr`}</text>}
    {stale && <text x={X(-1.3)} y={Y(1.85)} fontSize={15} fill="#c0392b">changed: run to apply</text>}
  </g>;
}
// What each part of the rule is, for the details panel (the series key of /api/controller/parts).
const PID_PART: Record<string, { title: string; about: string; key: string }> = {
  e: { title: 'Error e = π_f − π*', key: 'e', about: 'Filtered inflation minus the target: what the rule reacts to.' },
  P: { title: 'Proportional part Kp·e', key: 'P', about: 'Reacts to the error now: Kp times the error.' },
  I: { title: 'Integral part Ki·∫e', key: 'I', about: 'The error added up since t₀ (Ki times its integral), limited to ±3 points: it removes a gap that lasts.' },
  D: { title: 'Derivative part Kd·ė', key: 'D', about: 'Reacts to how fast the error changes (filtered), limited to ±2 points.' },
  rstar: { title: 'Neutral rate r*', key: 'r_star', about: 'The rate when inflation is on target: the base the other parts add to.' },
  sat: { title: 'Effective lower bound', key: 'elb', about: 'max(−0.5 %, …): what the lower bound adds when r* + P + I + D falls below −0.5 %. Zero while the bound is not reached.' },
  smooth: { title: 'Smoothing R15·C8', key: 'r', about: 'The policy rate follows the rule’s output with a time constant of 207 time units (1.7 years).' },
  r: { title: 'Policy rate r', key: 'r', about: 'The output of the central bank: the rate the economy gets in closed loop (in open loop the rate path is used and this is what the rule would ask).' },
};
type Parts = { years: number[]; closed: boolean; series: Record<string, number[]> };

// current along the drawn wires (POST /api/wireflow), positive in a segment's drawn direction
type WireFlow = { years: number[]; segments: { w: number; p: number[]; node: string; i: number[] }[] };
const PLAY_SECONDS = 20;   // playing the whole run (13.3 years) takes this long
const DOT_PERIODS = [100, 200, 400, 800, 1600];   // dot spacing in drawing units; one is picked for about 30 screen pixels
// How far the dots move: drawing units per (typical current x year). With the run played in PLAY_SECONDS a typical
// current moves its dots about one spacing per second.
const DOT_TRAVEL = 400;
// Flow marks (the f dot with its name, e, the return ring) and the moving dots have a fixed size in drawing units, as
// in the housing app (there r = 6.2 against 12 between a flow wire and its return): they shrink with the drawing when
// zoomed out, and grow when zoomed in up to a fixed height on screen, where they stop. Below a minimum they are left out.
const MARK_R = 32, MARK_MAX_PX = 10, MARK_MIN_PX = 2;   // radius of the f dot: drawing units; screen pixels
const DOT_D = 24, DOT_MAX_PX = 6, DOT_MIN_PX = 1.5;    // diameter of a moving dot
const sized = (du: number, unit: number, maxPx: number) => Math.min(du, maxPx * unit);   // unit: drawing units per pixel

// draft: the settings being edited (the ECB block shows its gains live); onGain: the ▲ ▼ steps in the K boxes
export function ModelMap({ scenario, closed, run, busy = false, expectSec = 12, vars, locate, home = 0, onLoop, draft, onGain, source = 'lab', shockPreview, outputs, onDisturbance, onOutput }: { source?: 'lab' | 'nawm2'; shockPreview?: ShockShape;
  outputs?: { title: string; years: number[]; data: number[]; model: number[] }[]; onDisturbance?: () => void; onOutput?: () => void; scenario: unknown; closed: boolean; run?: SavedRun; busy?: boolean; expectSec?: number; vars?: ReactNode; locate?: { key: string; seq: number }; home?: number; onLoop?: (closed: boolean) => void;
  draft?: Scenario; onGain?: (patch: Partial<Scenario>) => void }) {
  const t = useTheme();
  const KIND = kindColor(t);
  // 'nawm2': model E on the NAWM-II page, read-only: its own map and its one validation run (shaped disturbances in, the
  // validation graphs out); no tuning, no transfer functions
  const ro = source === 'nawm2', apiBase = ro ? '/nawm2' : '';
  const sc = scenario as Scenario | undefined;
  const live = draft ?? sc;   // the gains, target and r* shown in the loop: the settings being edited
  const hasShocks = !!live?.shocks?.length;
  const gainsStale = !!draft && !!sc && (['kp', 'ki', 'kd', 'r_star', 'target_pct', 'tau_d'] as const).some(k => draft[k] !== sc[k]);
  const stepGain = (key: GainKey, dir: 1 | -1) => { if (!live || !onGain) return; const v = Math.max(0, +(live[key] + dir * GAIN_STEP[key]).toFixed(4)); onGain({ [key]: v }); };
  const [m, setM] = useState<MapData>();
  const [dash, setDash] = useState<DashVar[]>([]);
  const [vals, setVals] = useState<DashVals>();
  const [error, setError] = useState('');
  const [open, setOpen] = useState<string[]>([]);       // every opened block (several agents can be open)
  const [focus, setFocus] = useState<string>();          // the block toggled last: the camera and the breadcrumbs follow it
  const T_END = run ? +((run.scenario.t_stop ?? T_DEFAULT * 120) / 120).toFixed(2) : T_DEFAULT;
  const calendar = (run?.scenario.t_stop ?? 0) >= VAL_T_STOP, yOff = calendar ? VAL_YEAR0 : 0, ySuf = calendar ? '' : ' yr';
  const yrTxt = (v: number) => calendar ? (v + yOff).toFixed(1) : `${v.toFixed(1)} yr`;
  const [win, setWin] = useState<[number, number]>([0, T_DEFAULT]);   // time window (years) for the plots and the dashboard
  useEffect(() => { setWin([0, T_END]); setTNow(v => Math.min(v, T_END)); }, [T_END]);
  const [wf, setWf] = useState<WireFlow>();       // currents along the wires of the active run
  const [tNow, setTNow] = useState(0);            // the moment shown by the dots and the time bar (years)
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);      // seconds since the running simulation started
  const [wfError, setWfError] = useState('');     // why the wire currents could not be fetched
  const [dashOpen, setDashOpen] = useState<string>();   // the imported variable whose tile is opened (chart inside it)
  const [whole, setWhole] = useState(false);
  const [tfPick, setTfPick] = useState<string[]>([]);   // ctrl-clicked flows: [input, output]
  const [tfClosed, setTfClosed] = useState(closed);
  const [tf, setTf] = useState<TF>();
  const [tfBusy, setTfBusy] = useState(false);
  const [tfError, setTfError] = useState('');
  const [ctrlDrawing, setCtrlDrawing] = useState(ro);   // model E: its rule is not a PID, so the drawing
  const [busView, setBusView] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  // a point on the page -> a point in the map panel (for the cards and the shock preview, which sit where you click or hover)
  const panelPos = (cx: number, cy: number): [number, number] => { const r = panelRef.current?.getBoundingClientRect(); return r ? [cx - r.left, cy - r.top] : [0, 0]; };
  const [selAt, setSelAt] = useState<[number, number]>();   // where the details card opens: the click, in map units (else top right)
  const [pins, setPins] = useState<Pin[]>([]);               // pinned details cards, each with its own trace
  const pinSeq = useRef(0);
  const [shockTip, setShockTip] = useState<[number, number]>();
  const [shockShape, setShockShape] = useState<ShockShape>();   // the economy's cables as drawn (default) or as buses   // the opened controller: PID figure (default) or the .asc drawing
  const [parts, setParts] = useState<Parts>();             // each part of the rule over the run (the opened central bank)
  const tfBox = useRef<HTMLDivElement>(null);
  const [sel, setSel] = useState<Sel>();
  const [hover, setHover] = useState<string>();
  const [trace, setTrace] = useState<Trace>();
  const [traceBusy, setTraceBusy] = useState(false);
  const [vb, setVb] = useState<VB>([0, 0, 1900, 900]);
  const [px, setPx] = useState(1);
  const svg = useRef<SVGSVGElement>(null);
  const vbRef = useRef<VB>(vb);
  const anim = useRef(0);
  const drag = useRef<{ x: number; y: number; vb: VB; moved: boolean } | null>(null);
  vbRef.current = vb;

  useEffect(() => {
    api<MapData>(`${apiBase}/model/map`).then(setM).catch(e => setError(String(e.message ?? e)));
    api<DashVar[]>(`${apiBase}/dashboard`).then(setDash).catch(() => undefined);
  }, [apiBase]);
  useEffect(() => {   // the dashboard values of the active run
    if (!run) return;
    let live = true;
    api<DashVals>(`${apiBase}/dashboard/values`, scenario).then(v => { if (live) setVals(v); }).catch(() => undefined);
    return () => { live = false; };
  }, [run, scenario]);
  const rects = useMemo(() => Object.fromEntries((m?.rects ?? []).filter(r => r.title).map(r => [r.title!, r])), [m]);
  const ownerAt = useCallback((x: number, y: number) => {
    let best: string | null = null, area = Infinity;
    for (const [k, r] of Object.entries(rects)) { const a = (r.x2 - r.x1) * (r.y2 - r.y1); if (x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2 && a < area) { best = k; area = a; } }
    return best;
  }, [rects]);

  const plantOpen = open.includes(PLANT);

  // ---------------------------------------------------------------- time: playback and the running simulation
  // the wires' currents of the active run, fetched after every run (the run itself is cached, so this is quick);
  // the time bar sets the moment the dots show, nothing plays by itself
  const scenarioKey = JSON.stringify(scenario);
  useEffect(() => {
    if (busy || !run) return;
    let live = true;
    api<WireFlow>(`${apiBase}/wireflow`, scenario).then(r => { if (live) { setWf(r); setWfError(''); } })
      .catch(e => { if (live) { setWf(undefined); setWfError(String(e instanceof Error ? e.message : e)); } });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenarioKey, busy, run]);
  useEffect(() => setTfClosed(closed), [closed]);
  const ctrlOpenNow = open.includes('Controller') && !ctrlDrawing;
  useEffect(() => {   // the parts of the rule, once the central bank is opened (or a part is clicked) and a run exists
    if (busy || !run || !(ctrlOpenNow || sel?.type === 'pid')) return;
    let live = true;
    api<Parts>('/controller/parts', scenario).then(r => { if (live) setParts(r); }).catch(() => { if (live) setParts(undefined); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scenarioKey, busy, run, ctrlOpenNow, sel?.type]);
  useEffect(() => {
    if (tfPick.length < 2) { setTf(undefined); setTfError(''); return; }
    let live = true; setTfBusy(true); setTfError('');
    api<TF>('/transfer', { scenario, input: tfPick[0], output: tfPick[1], closed: tfClosed, t_op_years: 0 })
      .then(r => { if (live) setTf(r); })
      .catch(e => { if (live) { setTf(undefined); setTfError(e instanceof Error ? e.message : String(e)); } })
      .finally(() => { if (live) setTfBusy(false); });
    window.setTimeout(() => tfBox.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tfPick.join('|'), tfClosed, scenarioKey]);
  useEffect(() => {   // Escape clears the picked flows
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setTfPick([]); };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, []);
  // ctrl-click: the first pick is the input, the second the output; a third starts again
  const addPick = (el: string) => setTfPick(p => p.length >= 2 ? [el] : p.length === 1 && p[0] === el ? [] : [...p, el]);
  const pickCls = (el: string) => tfPick[0] === el ? ' tf-in' : tfPick[1] === el ? ' tf-out' : '';
  useEffect(() => {   // playback: T_END years in PLAY_SECONDS
    if (!playing) return;
    let raf = 0, last = performance.now();
    const step = (now: number) => {
      const dt = (now - last) / 1000; last = now;
      setTNow(v => { const n = v + dt * T_END / PLAY_SECONDS; if (n >= T_END) { setPlaying(false); return T_END; } return n; });
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing]);
  useEffect(() => {   // while a simulation runs: seconds elapsed, for the progress estimate
    if (!busy) { setElapsed(0); return; }
    const t0 = performance.now(), id = window.setInterval(() => setElapsed((performance.now() - t0) / 1000), 200);
    return () => window.clearInterval(id);
  }, [busy]);
  // a typical current (95th percentile over wires and time) sets the dots' speed scale
  const iRef = useMemo(() => {
    if (!wf) return 1;
    const all = wf.segments.flatMap(sg => sg.i.map(Math.abs)).filter(v => v > 0).sort((a, b) => a - b);
    return all[Math.floor(all.length * 0.95)] || 1;
  }, [wf]);
  // Where the dots are (as in Falstad's circuit simulator): a dot moves as far as the charge that has passed, so its
  // position is the integral of the current from t = 0 to the moment shown. Sliding the time back moves the dots back.
  // sign(i)*sqrt(|i|) is integrated instead of i, so small flows still move visibly next to large ones; it stays a
  // fixed function of time, so back and forth agree.
  const charge = useMemo(() => {
    if (!wf) return [] as Float64Array[];
    const dt = wf.years[1] - wf.years[0];
    return wf.segments.map(sg => {
      const g = sg.i.map(v => Math.sign(v) * Math.sqrt(Math.abs(v) / iRef)), q = new Float64Array(g.length);
      for (let j = 1; j < g.length; j++) q[j] = q[j - 1] + (g[j - 1] + g[j]) / 2 * dt;
      return q;
    });
  }, [wf, iRef]);
  const ti = wf ? Math.min(wf.years.length - 1, Math.round(tNow / (wf.years[1] - wf.years[0]))) : 0;   // sample nearest the moment
  const chargeAt = (k: number) => {   // linear between samples, so the dots glide while playing
    const q = charge[k]; if (!q || !wf) return 0;
    const x = tNow / (wf.years[1] - wf.years[0]), j = Math.min(Math.floor(x), q.length - 2), f = Math.min(Math.max(x - j, 0), 1);
    return q[j] + (q[j + 1] - q[j]) * f;
  };
  const pview = useMemo(() => m && rects.Households ? plantView(m, rects, inPlant) : GEO0.VIEW, [m, rects]);
  const geoFor = useCallback((o: string[]) => makeGeo(pview, loopLy(o.includes('Controller')).shift), [pview]);
  const geo = useMemo(() => geoFor(open), [geoFor, open]);
  const layoutFor = useCallback((o: string[]) => { const g = geoFor(o); return { ly: loopLy(o.includes('Controller')), outOpen: o.includes('Output'), boxes: o.includes(PLANT)
    ? { [PLANT]: g.P_OPEN, ...Object.fromEntries(Object.entries(rects).filter(([k]) => inPlant(k)).map(([k, r]) => [k, g.mapRect(r)])) } as Record<string, Box>
    : {} as Record<string, Box> }; }, [rects, geoFor]);
  const lay = useMemo(() => layoutFor(open), [layoutFor, open]);
  const loopLeaf = undefined as string | undefined;   // no block opens over a scrim any more: ECB, economy and Eurostat open in place
  const boxIn = useCallback((id: string, l: ReturnType<typeof layoutFor>, po: boolean): Box => {
    if (id === 'Controller') return l.ly.ctrl;
    const P = po ? (l.boxes[PLANT] ?? l.ly.pClosed) : l.ly.pClosed;
    if (id === PLANT) return P;
    if (id === 'Output') return outputBox(P, l.outOpen);
    return l.boxes[id] ?? { x: 0, y: 0, w: 10, h: 10 };
  }, []);
  const boxOf = useCallback((id: string) => boxIn(id, lay, plantOpen), [boxIn, lay, plantOpen]);
  // the controller and the output open over the loop (their circuit grows around the block's centre)
  const expanded = useCallback((id: string): Box => {
    const b = boxOf(id), w = Math.max(b.w * 2.8, 760), h = Math.max(b.h * 2.8, 500);
    return { x: Math.max(-200, b.x + b.w / 2 - w / 2), y: Math.max(-100, b.y + b.h / 2 - h / 2), w, h };
  }, [boxOf]);
  const visible = useCallback((id: string): string => { let v = id; while (PARENT[v] && !open.includes(PARENT[v])) v = PARENT[v]; return v; }, [open]);
  const shownBlocks = useMemo(() => {
    const out = [...LOOP];
    const add = (p: string) => { if (open.includes(p)) for (const c of CHILDREN[p] ?? []) { out.push(c); add(c); } };
    add(PLANT);
    return out;
  }, [open]);
  // the dashed region around controller, rate path and plant, and the feedback line below it
  // the region around central bank, rate path and economy (no longer drawn; it sets where the feedback line runs)
  const regionOf = (p: Box, ly: LoopLy): Box => { const y1 = Math.min(ly.ctrl.y, p.y) - 60, y2 = Math.max(ly.rate.y + ly.rate.h, p.y + p.h) + 80; return { x: ly.ctrl.x - 40, y: y1, w: p.x + p.w + 40 - (ly.ctrl.x - 40), h: y2 - y1 }; };
  const loopView = (p: Box, ly: LoopLy, outOpen = false): Box => { const r = regionOf(p, ly), o = outputBox(p, outOpen), y1 = Math.min(r.y - 230, o.y - 60), y2 = Math.max(r.y + r.h + 170, o.y + o.h + 170); return { x: TGT_X - 80, y: y1, w: o.x + o.w + 40 + (ro && outputs ? 560 : 0) - (TGT_X - 80), h: y2 - y1 }; };

  // ---------------------------------------------------------------- camera
  const view = useCallback((b: Box, k = 0.06): VB => {
    const cw = svg.current?.clientWidth ?? 1000, ch = svg.current?.clientHeight ?? 700;
    const p = Math.max(b.w, b.h) * k, bw = b.w + 2 * p, bh = b.h + 2 * p, sc = Math.max(bw / cw, bh / ch);
    return [b.x - p - (sc * cw - bw) / 2, b.y - p - (sc * ch - bh) / 2, sc * cw, sc * ch];
  }, []);
  const measure = useCallback(() => { const w = svg.current?.clientWidth, h = svg.current?.clientHeight, v = vbRef.current; if (w && h) setPx(Math.max(v[2] / w, v[3] / h)); }, []);
  useEffect(measure, [vb, measure]);
  useEffect(() => { const ro = new ResizeObserver(measure); if (svg.current) ro.observe(svg.current); return () => ro.disconnect(); }, [measure, m]);
  const flyTo = useCallback((to: VB, ms = 450) => {
    cancelAnimationFrame(anim.current);
    const from = vbRef.current, t0 = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, (now - t0) / ms), e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
      setVb(from.map((v, i) => v + (to[i] - v) * e) as VB);
      if (k < 1) anim.current = requestAnimationFrame(step);
    };
    anim.current = requestAnimationFrame(step);
  }, []);
  const zoomAt = useCallback((cx: number, cy: number, k: number) => {
    const v = vbRef.current;
    cancelAnimationFrame(anim.current);
    const w = Math.min(Math.max(v[2] * k, 30), whole ? 80000 : 20000), kk = w / v[2];
    setVb([cx - (cx - v[0]) * kk, cy - (cy - v[1]) * kk, v[2] * kk, v[3] * kk]);
  }, [whole]);
  const toSvg = (clientX: number, clientY: number) => { const p = new DOMPoint(clientX, clientY).matrixTransform(svg.current!.getScreenCTM()!.inverse()); return [p.x, p.y]; };
  useEffect(() => {   // non-passive wheel: zoom the map, not the page
    const node = svg.current; if (!node) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const [x, y] = toSvg(e.clientX, e.clientY), dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(x, y, Math.exp(dy * (e.ctrlKey ? 0.01 : 0.0015)));
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, [m, zoomAt]);
  const zoomCentre = (k: number) => { const v = vbRef.current; zoomAt(v[0] + v[2] / 2, v[1] + v[3] / 2, k); };

  // ---------------------------------------------------------------- open / close (the camera flies to the new layout)
  const pathTo = (id: string): string[] => { const p: string[] = []; let v: string | undefined = id; while (v) { p.unshift(v); v = PARENT[v]; } return p; };
  const focusBoxOf = (id: string | undefined, o: string[]): Box => {
    const l = layoutFor(o), po = o.includes(PLANT);
    if (id === 'Controller') {   // the opened central bank with its neighbours: mandate, Σ, rate path and the switch
      const c = l.ly.ctrl, r = l.ly.rate;
      return { x: TGT_X - 80, y: c.y - 40, w: l.ly.switchX + 160 - (TGT_X - 80), h: r.y + r.h + 60 - (c.y - 40) };
    }
    if (!id || id === PLANT || id === 'Output') return loopView(boxIn(PLANT, l, po), l.ly, l.outOpen);
    if (!inPlant(id) && !CHILDREN[id]) return expanded(id);
    return boxIn(id, l, po);
  };
  function toggle(id: string) {
    let next: string[], f: string | undefined;
    if (open.includes(id)) { next = open.filter(o => o !== id && !within(id, o)); f = PARENT[id]; }
    else {
      next = [...open, ...pathTo(id).filter(x => !open.includes(x))];
      f = id;
    }
    setOpen(next); setFocus(f); setSel(undefined);
    flyTo(view(focusBoxOf(f, next), 0.04));
  }
  const trail = focus ? pathTo(focus).filter(x => open.includes(x)) : [];
  function crumb(i: number) {   // the first crumb closes everything; the others fly to that level
    if (i === 0) { setOpen([]); setFocus(undefined); setSel(undefined); flyTo(view(loopView(P_CLOSED, loopLy(false)), 0.04)); return; }
    setFocus(trail[i - 1]); flyTo(view(focusBoxOf(trail[i - 1], open), 0.04));
  }
  function showWhole(on: boolean) {
    setWhole(on); setSel(undefined); cancelAnimationFrame(anim.current);
    if (on && m) { const b = m.bounds; setVb([b[0], b[1], b[2] - b[0], b[3] - b[1]]); } else setVb(view(focusBoxOf(focus, open), 0.03));
  }
  useEffect(() => {   // the app's logo: back to the system and control overview (the feedback loop, everything closed)
    if (!home || !m) return;
    setWhole(false); setPins([]); crumb(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home]);
  useEffect(() => {   // start: the feedback loop, or the blocks named in ?open=Plant,Banks (a link to a view)
    if (!m) return;
    const want = (new URLSearchParams(window.location.search).get('open') ?? '').split(',').map(x => x.trim()).filter(x => LOOP.includes(x) || inPlant(x));
    if (!want.length) { setVb(view(loopView(P_CLOSED, loopLy(false)), 0.04)); return; }
    const next = [...new Set(want.flatMap(pathTo))], f = want[want.length - 1];
    setOpen(next); setFocus(f); setVb(view(focusBoxOf(f, next), 0.04));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m]);

  // ---------------------------------------------------------------- the plant as drawn
  // Visible plant boxes that are closed cover their part of the circuit. Port marks sit where a wire crosses the edge
  // of a visible box (closed or open): f on a flow wire, a small ring on a return (ground) wire.
  // Where wires cross the edge of a box. A flow port carries the name of its flow (the element that carries the current
  // between the two agents), and the return (ground) wire that crosses the same edge nearest to it: the effort e is
  // the voltage between the two wires, so its mark sits on a line between them (as in the housing app).
  const findPorts = useCallback((wires: { w: number[]; node: string | null }[], boxes: string[]): Port[] => {
    if (!m) return [];
    const ports: Port[] = [];
    const seen = new Set<string>();
    for (const id of boxes) {
      const r = rects[id]; if (!r) continue;
      for (const { w, node } of wires) {
        if (!node) continue;
        for (const [x, y] of crossings([w[0], w[1]], [w[2], w[3]], r)) {
          const k = `${Math.round(x)}|${Math.round(y)}`; if (seen.has(k)) continue; seen.add(k);
          if (ports.some(q => q.node === node && Math.hypot(q.x - x, q.y - y) < 160)) continue;   // the same wire at two close edges
          ports.push({ x, y, node, box: id, ground: node === '0', gap: Infinity, vert: Math.abs(x - r.x1) < 1 || Math.abs(x - r.x2) < 1, name: '' });
        }
      }
    }
    for (const q of ports) for (const o of ports) if (o !== q) q.gap = Math.min(q.gap, Math.hypot(o.x - q.x, o.y - q.y));
    const carriers = ['inductor', 'behavioural current', 'current source'];
    for (const q of ports) {
      if (q.ground) continue;
      const near = (a: string) => a === q.box || within(q.box, a) || within(a, q.box);
      const f = m.flows.find(x => x.node === q.node && (near(x.from) || near(x.to)));
      const el = f ? undefined : m.elements.find(e => e.nodes.includes(q.node) && !!e.sector && near(e.sector) && carriers.includes(e.kind));
      q.name = f ? f.ref : el ? el.ref : q.node;
      const back = ports.filter(o => o.ground && o.box === q.box && o.vert === q.vert && Math.hypot(o.x - q.x, o.y - q.y) < 900)
        .sort((a, b) => Math.hypot(a.x - q.x, a.y - q.y) - Math.hypot(b.x - q.x, b.y - q.y))[0];
      if (back) q.ret = { x: back.x, y: back.y };
    }
    return ports;
  }, [m, rects]);
  // the colour of a node: its hub agent (the agent in every flow on that node)
  const hubOf = useMemo(() => {
    const hub: Record<string, string> = {}, byNode: Record<string, Flow[]> = {};
    for (const f of m?.flows ?? []) (byNode[f.node] ??= []).push(f);
    for (const [n, fl] of Object.entries(byNode)) { const common = [fl[0].from, fl[0].to].find(a => fl.every(f => f.from === a || f.to === a)); if (common) hub[n] = common; }
    return hub;
  }, [m]);
  const wholePorts = useMemo(() => whole && m ? findPorts(m.wires.map((w, i) => ({ w, node: m.wire_nodes[i] })), Object.keys(rects)) : [], [whole, m, rects, findPorts]);
  const plantDraw = useMemo(() => {
    if (!m || !plantOpen) return null;
    const shownPlant = shownBlocks.filter(id => inPlant(id));
    const closedBoxes = shownPlant.filter(id => !open.includes(id)).map(id => rects[id]).filter(Boolean);
    const coveredBy = (x: number, y: number) => closedBoxes.find(r => x > r.x1 && x < r.x2 && y > r.y1 && y < r.y2);
    // the colour of a node: its hub agent (the agent in every flow on that node)
    const hub: Record<string, string> = {};
    const byNode: Record<string, Flow[]> = {};
    for (const f of m.flows) (byNode[f.node] ??= []).push(f);
    for (const [n, fl] of Object.entries(byNode)) {
      const common = [fl[0].from, fl[0].to].find(a => fl.every(f => f.from === a || f.to === a));
      if (common) hub[n] = common;
    }
    const wires = m.wires.map((w, i) => ({ w, i, node: m.wire_nodes[i] })).filter(({ w }) => {
      if (!geo.inView(w[0], w[1]) && !geo.inView(w[2], w[3])) return false;
      const a = coveredBy(w[0], w[1]), b = coveredBy(w[2], w[3]);
      return !(a && a === b);
    });
    const shown = (x: number, y: number) => geo.inView(x, y) && !coveredBy(x, y);
    const els = m.elements.filter(e => { const cx = (e.pins[0][0] + e.pins[1][0]) / 2, cy = (e.pins[0][1] + e.pins[1][1]) / 2; return shown(cx, cy); });
    const flags = m.flags.filter(f => shown(f.x, f.y));
    const texts = m.texts.filter(x => shown(x.x, x.y) && !rects[x.text.trim()]);
    const ports = findPorts(wires, shownPlant);
    if (!busView) return { wires, els, flags, texts, ports, hub, buses: null, clipped: new Set<number>() };
    // ---- buses: keep the circuit inside the boxes, drop the cables between them, add a bus per quantity
    const boxR = shownPlant.map(id => rects[id]).filter(Boolean);
    const inBox = (x: number, y: number) => boxR.filter(r => x >= r.x1 - 1 && x <= r.x2 + 1 && y >= r.y1 - 1 && y <= r.y2 + 1)
      .sort((a, b) => (a.x2 - a.x1) * (a.y2 - a.y1) - (b.x2 - b.x1) * (b.y2 - b.y1))[0];
    const clipped = new Set<number>();
    const bw = wires.flatMap(x => {
      const a = inBox(x.w[0], x.w[1]), b = inBox(x.w[2], x.w[3]);
      const holds = (o: R4, i: R4) => o.x1 <= i.x1 && o.y1 <= i.y1 && o.x2 >= i.x2 && o.y2 >= i.y2;
      if (a && b) return a === b || holds(a, b) || holds(b, a) ? [x] : [];   // a cable from one agent into another: the bus carries it
      if (!a && !b) return [];
      const r = (a ?? b)!, cut = crossings([x.w[0], x.w[1]], [x.w[2], x.w[3]], r)[0];
      if (!cut) return [];   // starts on the box edge: nothing of it lies inside
      clipped.add(x.i);
      return [{ ...x, w: a ? [x.w[0], x.w[1], cut[0], cut[1]] : [cut[0], cut[1], x.w[2], x.w[3]] }];
    });
    const keep = (x: number, y: number) => !!inBox(x, y);
    // where the buses run: in the gap between the upper and the lower row of agents (else below them all)
    const top = (CHILDREN[PLANT] ?? []).map(id => rects[id]).filter(Boolean);
    const cy = top.map(r => (r.y1 + r.y2) / 2), thr = (Math.min(...cy) + Math.max(...cy)) / 2;
    const up = top.filter(r => (r.y1 + r.y2) / 2 < thr), lo = top.filter(r => (r.y1 + r.y2) / 2 >= thr);
    let g0 = Math.max(...up.map(r => r.y2)), g1 = Math.min(...lo.map(r => r.y1));
    if (!(g1 - g0 > 120)) { g0 = Math.max(...top.map(r => r.y2)) + 60; g1 = g0 + 300; }
    const busY: Record<Quantity, number> = Object.fromEntries(BUS_ORDER.map((q, k) => [q, g0 + (g1 - g0) * (k + 1) / (BUS_ORDER.length + 1)])) as Record<Quantity, number>;
    const goodsN = goodsNodeSet(m);
    const qOf = (node: string): Quantity => goodsN.has(node) ? 'goods' : 'money';
    const fN = new Set([...m.flows.map(f => f.node), ...m.elements.filter(e => !e.sector).flatMap(e => e.nodes).filter(n => n !== '0' && !/^NC_/i.test(n))]);
    const isFlowNode = (n: string) => fN.has(n);
    const stubs = ports.filter(pt => !pt.ground && isFlowNode(pt.node)).map(pt => {
      const r = rects[pt.box], q = qOf(pt.node), y = busY[q];
      const side = Math.abs(pt.x - r.x1) < 1 ? 'L' : Math.abs(pt.x - r.x2) < 1 ? 'R' : Math.abs(pt.y - r.y1) < 1 ? 'T' : 'B';
      const down = r.y2 <= y || r.y1 < y && (r.y1 + r.y2) / 2 < y;
      // ports of one quantity on one box edge share their drop line to the bus (one line per quantity and edge)
      const off = BUS_OFF + BUS_ORDER.indexOf(q) * BUS_STAGGER;
      let pts: number[][];
      if ((side === 'B' && down) || (side === 'T' && !down)) pts = [[pt.x, pt.y], [pt.x, y]];
      else if (side === 'L' || side === 'R') { const ox = side === 'L' ? r.x1 - off : r.x2 + off; pts = [[pt.x, pt.y], [ox, pt.y], [ox, y]]; }
      else {   // the far edge: out, round the nearer side, then to the bus
        const oy = side === 'T' ? r.y1 - off : r.y2 + off, sx = pt.x - r.x1 < r.x2 - pt.x ? r.x1 - off : r.x2 + off;
        pts = [[pt.x, pt.y], [pt.x, oy], [sx, oy], [sx, y]];
      }
      return { q, pts, name: pt.name, box: pt.box };
    });
    const buses = BUS_ORDER.map(q => {
      const xs = stubs.filter(st => st.q === q).map(st => st.pts[st.pts.length - 1][0]);
      return xs.length ? { q, y: busY[q], x1: Math.min(...xs) - 200, x2: Math.max(...xs) + 120, flows: [...new Set(stubs.filter(st => st.q === q).map(st => st.name))] } : null;
    }).filter((b): b is { q: Quantity; y: number; x1: number; x2: number; flows: string[] } => !!b);
    return { wires: bw, els: els.filter(e => keep((e.pins[0][0] + e.pins[1][0]) / 2, (e.pins[0][1] + e.pins[1][1]) / 2)), flags: flags.filter(f => keep(f.x, f.y)),
      texts: texts.filter(x => keep(x.x, x.y)), ports, hub, buses: { bars: buses, stubs }, clipped };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m, plantOpen, shownBlocks, open, rects, findPorts, busView]);

  // what to plot: nothing until a port, an element, the input u or a dashboard tile is clicked
  // a port (box|node) or a wire's node: e is the node voltage, f the current of the box's flow element on that node
  const portOf = (x?: Sel) => x?.type === 'port' || x?.type === 'node' ? (() => {
    const [box, node] = x.type === 'port' ? x.id.split('|') : [undefined, x.id];
    const onNode = (m?.elements ?? []).filter(e => e.nodes.includes(node));
    const inBox = (e: El) => !!box && (e.sector === box || (!!e.sector && within(box, e.sector)));
    const carriers = onNode.filter(e => (box ? inBox(e) : true) && ['inductor', 'behavioural current', 'current source'].includes(e.kind));
    const near = (a: string) => !box || a === box || within(box, a) || within(a, box);
    // the flows over this cable: the model's flows between agents on this node, else the carrying elements
    const recs = (m?.flows ?? []).filter(f => f.node === node && (near(f.from) || near(f.to)));
    const flows = recs.length ? recs.filter((f, i) => recs.findIndex(g => g.ref === f.ref) === i).map(f => ({ ref: f.ref, element: f.element, from: f.from, to: f.to }))
      : carriers.map(e => ({ ref: e.ref, element: e.name, from: undefined as string | undefined, to: undefined as string | undefined }));
    return { box, node, onNode, carriers, flows };
  })() : undefined;
  const traceKey = (x?: Sel) => { const ps = portOf(x); return ps ? (ps.node === '0' ? undefined : x?.q === 'f' && ps.flows.length ? (ps.flows.find(f => f.element === x.fl) ?? ps.flows[0]).element : `V(${ps.node})`)
    : x?.type === 'el' ? x.id : x?.type === 'instr' ? 'B§R' : undefined; };
  const traceOf = traceKey(sel);
  // the pinned cards' traces: fetched when a card is pinned or changed, and again for a new run
  const pinsKey = pins.map(q => `${q.key}:${traceKey(q.sel) ?? ''}`).join('|');
  useEffect(() => {
    for (const q of pins) {
      const tk = traceKey(q.sel), want = `${scenarioKey}|${tk ?? ''}`;
      if (!tk || q.sk === want) continue;
      setPins(ps => ps.map(o => o.key === q.key ? { ...o, busy: true, sk: want } : o));
      api<Trace>(`${apiBase}/trace`, { scenario, element: tk }).then(r => setPins(ps => ps.map(o => o.key === q.key && o.sk === want ? { ...o, trace: r, busy: false } : o)))
        .catch(() => setPins(ps => ps.map(o => o.key === q.key && o.sk === want ? { ...o, trace: undefined, busy: false } : o)));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinsKey, scenarioKey]);
  useEffect(() => {
    if (!traceOf) { setTrace(undefined); return; }
    let live = true; setTrace(undefined); setTraceBusy(true);
    api<Trace>(`${apiBase}/trace`, { scenario, element: traceOf }).then(r => { if (live) setTrace(r); }).catch(() => { if (live) setTrace(undefined); }).finally(() => { if (live) setTraceBusy(false); });
    return () => { live = false; };
  }, [traceOf, scenario]);

  // ---------------------------------------------------------------- a result clicked in the right column: where it is
  // The signal's element is found (I(x): the element x, V(node): the element on that node), its block is opened and
  // the camera flies to it; a ring pulses on it and its details open, so a chart on the right ties to its place here.
  const [pulse, setPulse] = useState<{ x: number; y: number; r: number; seq: number; label: string }>();
  useEffect(() => {
    if (!locate || !m) return;
    const mI = /^I\((.+)\)$/i.exec(locate.key), mV = /^V\((.+)\)$/i.exec(locate.key);
    let el: El | undefined;
    if (mI) el = m.elements.find(e => e.ref.toLowerCase() === mI[1].toLowerCase());
    else if (mV) {
      const node = mV[1];
      el = node.toLowerCase() === 'n_pi' ? m.elements.find(e => e.name === 'B_PI')
        : m.elements.find(e => e.nodes.includes(node) && ['inductor', 'behavioural current', 'current source', 'capacitor'].includes(e.kind)) ?? m.elements.find(e => e.nodes.includes(node));
    }
    if (!el) return;
    setWhole(false);
    const cx = (el.pins[0][0] + el.pins[1][0]) / 2, cy = (el.pins[0][1] + el.pins[1][1]) / 2;
    const base = open.filter(o => o !== 'Controller' && o !== 'Output');
    if (el.sector && inPlant(el.sector)) {   // inside the plant: open its agent, fly there, ring on the element
      const next = [...new Set([...base, ...pathTo(el.sector)])], l = layoutFor(next), P = l.boxes[PLANT] ?? geo.P_OPEN;
      setOpen(next); setFocus(el.sector);
      flyTo(view(focusBoxOf(el.sector, next), 0.15));
      setPulse({ x: P.x + (cx - geo.VIEW.x) * K, y: P.y + HEAD + (cy - geo.VIEW.y) * K, r: 30, seq: locate.seq, label: el.ref.replace(/_/g, ' ') });
    } else {   // on the loop: the block that holds it (central bank, inflation measurement), u, or the plant it feeds
      const l = layoutFor(base), po = base.includes(PLANT);
      setOpen(base); setFocus(undefined);
      flyTo(view(focusBoxOf(undefined, base), 0.04));
      const label = el.ref.replace(/_/g, ' ');
      if (el.name === 'B§R') {
        const c = boxIn('Controller', l, po), P = boxIn(PLANT, l, po);
        setPulse({ x: (c.x + c.w + P.x) / 2, y: c.y + c.h / 2, r: 40, seq: locate.seq, label });
      } else {
        const id = el.sector === 'Central Bank' ? 'Controller' : el.sector === 'CPI values' ? 'Output' : PLANT, b = boxIn(id, l, po);
        if (id === PLANT) setDashOpen(el.name);   // an imported variable: its tile below the map opens too
        setPulse({ x: b.x + b.w / 2, y: b.y + b.h / 2, r: Math.max(b.w, b.h) / 2 + 24, seq: locate.seq, label });
      }
    }
    setSel({ type: 'el', id: el.name }); setSelAt(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locate?.seq, m]);
  const shockKey = JSON.stringify([live?.shocks, live?.shock_vintage, live?.shock_smooth, live?.t_stop]);
  useEffect(() => {   // the shapes of the loaded shocks, for the preview on the shock arrow
    if (ro) { setShockShape(shockPreview); return; }
    if (!hasShocks || !live) { setShockShape(undefined); return; }
    let ok = true;
    api<ShockShape>('/shocks/shape', { shocks: live.shocks, shock_vintage: live.shock_vintage ?? 'wp2200', shock_smooth: live.shock_smooth ?? 5, t_stop: live.t_stop ?? 1600 })
      .then(r => { if (ok) setShockShape(r); }).catch(() => { if (ok) setShockShape(undefined); });
    return () => { ok = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shockKey, ro, shockPreview]);
  useEffect(() => { if (!pulse) return; const id = window.setTimeout(() => setPulse(undefined), 4500); return () => window.clearTimeout(id); }, [pulse]);

  if (error) return <p className="notice bad">{error}</p>;
  if (!m) return <div className="panel empty"><p className="muted">Loading the circuit…</p></div>;

  const nameOf = (el: string) => SIGNAL_NAME[el] ?? m.elements.find(x => x.name === el)?.ref.replace(/_/g, ' ') ?? el;
  const colorOf = (id: string) => id === 'Banks' ? sectorColor(t, 'Wholesale banks') : id === 'NFC' ? sectorColor(t, 'Domestic goods producers') : sectorColor(t, id);
  const goodsNodes = goodsNodeSet(m), labourNodes = labourNodeSet(m);
  const labourDom = new Set([...labourNodes, ...domainOf(m, r => /labour/i.test(r))]);
  const goodsDom = new Set([...goodsNodes, ...domainOf(m, r => GOODS_FLOWS.has(r))].filter(n => !labourDom.has(n)));
  const domOf = (nodes: string[]): Carried | undefined => nodes.some(n => labourDom.has(n)) ? 'labour' : nodes.some(n => goodsDom.has(n)) ? 'goods' : undefined;
  const flowColor = (node: string) => goodsNodes.has(node) ? t.goods : t.money;
  const busColor = (q: Quantity) => q === 'goods' ? t.goods : t.money;
  // the nodes drawn as a flow: those of the flows between agents, and those of the elements drawn outside every box
  // (B_coup_bank, Forein_Cons, C_NFA, R14: they carry money between the agents' boxes)
  const flowNodes = new Set([...m.flows.map(f => f.node), ...m.elements.filter(e => !e.sector).flatMap(e => e.nodes).filter(n => n !== '0' && !/^NC_/i.test(n))]);
  const isFlow = (node: string | null | undefined) => !!node && flowNodes.has(node);
  const loopStyle = (id: string) => id === 'Controller' ? FIG.ctrl : id === PLANT ? FIG.plant : id === 'Output' ? FIG.output : null;
  const pathD = (q: number[][]) => 'M' + q.map(p => p.join(' ')).join(' L');

  // ---------------------------------------------------------------- flow and effort marks at the box edges
  function portMarks(ports: Port[], unit: number, hub: Record<string, string>) {
    const eff = t.sectors[6];
    return ports.map((pt, i) => {
      const id = `${pt.box}|${pt.node}`, c = isFlow(pt.node) ? flowColor(pt.node) : t.ink2;
      const r0 = Math.min(sized(MARK_R, unit, MARK_MAX_PX), pt.gap / 2.3);
      if (r0 < MARK_MIN_PX * unit) return null;   // too small to see: left out
      if (pt.ground) return <g key={i} className="pm ret"><circle cx={pt.x} cy={pt.y} r={r0 * 0.5} style={{ stroke: t.ink2 }}/><title>{pt.box}: return (ground) wire</title></g>;
      const onF = sel?.type === 'port' && sel.id === id && sel.q === 'f', onE = sel?.type === 'port' && sel.id === id && sel.q === 'e';
      // the name runs along the wire (sideways on a wire that crosses a top or bottom edge), so neighbouring ports on
      // the same edge never overlap; it shows once it is large enough to read
      const label = pretty(pt.name), fs = r0 * 1.15, wName = label.length * fs * 0.56 + r0 * 1.4;
      const showName = r0 >= 5.5 * unit, pw = showName ? Math.max(2 * r0, wName) : 2 * r0;
      const rot = showName && !pt.vert ? `rotate(-90 ${pt.x} ${pt.y})` : undefined;
      const e = pt.ret ? { x: (pt.x + pt.ret.x) / 2, y: (pt.y + pt.ret.y) / 2 }
        : pt.vert ? { x: pt.x, y: pt.y + 3.4 * r0 } : { x: pt.x + 3.4 * r0, y: pt.y };
      return <g key={i} className="pm">
        <line x1={pt.x} y1={pt.y} x2={pt.ret ? pt.ret.x : e.x} y2={pt.ret ? pt.ret.y : e.y} className={'pm-bridge' + (pt.ret ? '' : ' solo')} style={{ stroke: eff }}/>
        <g data-port={id} data-q="e" className={'pm-e' + (onE ? ' on' : '')}>
          <circle cx={e.x} cy={e.y} r={r0 * 0.78} style={{ stroke: eff }}/>
          {r0 >= 4 * unit && <text x={e.x} y={e.y} fontSize={r0 * 1.05} style={{ fill: eff }}>e</text>}
          <title>{`Effort e at ${pt.box}: the voltage of node ${pt.node} against ${pt.ret ? 'its return wire' : 'ground'}. Click to plot.`}</title></g>
        <g data-port={id} data-q="f" className={'pm-f' + (onF ? ' on' : '') + pickCls(id)}>
          <rect x={pt.x - pw / 2} y={pt.y - r0} width={pw} height={2 * r0} rx={r0} style={{ stroke: c }} transform={rot}/>
          {r0 >= 4 * unit && <text x={pt.x} y={pt.y} fontSize={showName ? fs : r0 * 1.2} style={{ fill: c }} className={showName ? 'nm' : ''} transform={rot}>{showName ? label : 'f'}</text>}
          <title>{`Flow f: ${label}, the current over this wire into or out of ${pt.box}. Click to plot; ctrl-click for a transfer function.`}</title></g>
      </g>;
    });
  }

  // ---------------------------------------------------------------- the drawing of one box (or all of it)
  function circuit(owner: string | null, k = 1, only = false) {
    const mine = (x: number, y: number) => owner == null || ownerAt(x, y) === owner;
    const els = m!.elements.filter(e => owner == null || e.sector === owner);
    const wires = m!.wires.filter(w => mine((w[0] + w[2]) / 2, (w[1] + w[3]) / 2));
    const flags = m!.flags.filter(f => mine(f.x, f.y));
    const texts = only ? [] : m!.texts.filter(x => mine(x.x, x.y) && !rects[x.text.trim()]);
    const fs = Math.min(Math.max(11 * px * k, 6), 400);
    return <>
      {texts.map((x, i) => <text key={i} x={x.x} y={x.y} className="asctext" fontSize={10 + x.size * 9} textAnchor={x.align.endsWith('Right') ? 'end' : 'start'} dominantBaseline="middle"
        transform={x.align.startsWith('V') ? `rotate(-90 ${x.x} ${x.y})` : undefined}>{x.text}</text>)}
      <g className="wires">{wires.map((w, i) => <line key={i} x1={w[0]} y1={w[1]} x2={w[2]} y2={w[3]}/>)}</g>
      {flags.map((f, i) => f.ground ? <path key={i} className="gnd" d={`M${f.x} ${f.y} v14 m-22 0 h44 m-32 10 h20 m-10 10 h0`}/>
        : <text key={i} x={f.x + 8} y={f.y - 10} className="flag" fontSize={fs * 0.8}>{f.name}</text>)}
      {els.map(e => {
        const cx = (e.pins[0][0] + e.pins[1][0]) / 2, cy = (e.pins[0][1] + e.pins[1][1]) / 2, on = sel?.type === 'el' && sel.id === e.name;
        return <g key={e.name} data-el={e.name} className={'el' + (on ? ' sel' : '') + pickCls(e.name)}>
          <g transform={transform(e)} style={{ stroke: KIND[e.kind] }} className="glyph"><Glyph symbol={e.symbol}/></g>
          <circle cx={cx} cy={cy} r={46} className="mark" style={{ fill: KIND[e.kind] }}/>
          <circle cx={cx} cy={cy} r={Math.max(56, 9 * px * k)} className="hit"/>
          <text x={cx + 40} y={cy} className="ellabel" fontSize={fs} dominantBaseline="middle">{e.ref}</text>
        </g>;
      })}
    </>;
  }

  // ---------------------------------------------------------------- header bars of the plant boxes
  // As in the housing app, every agent carries a bar with its title and its +/-. The bar sits on top of the box (in
  // the room the cleaned-up drawing leaves between the boxes), so it never covers the circuit; it is as high as a block
  // header (HEAD) where there is room, lower where a sub-agent sits close under its parent's top or under another box.
  const barAt: Record<string, { h: number; w: number; fs: number }> = {};
  for (const id of shownBlocks.filter(x => inPlant(x))) {
    const r = rects[id]; if (!r) continue;
    const par = PARENT[id], pr = par && par !== PLANT ? rects[par] : undefined;
    const above = Object.entries(rects).filter(([k, q]) => k !== id && q.y2 <= r.y1 && !(q.x2 < r.x1 || q.x1 > r.x2)).map(([, q]) => r.y1 - q.y2);
    const h = Math.max(12, Math.min(HEAD, Math.min(pr ? r.y1 - pr.y1 : Infinity, ...above) * K - 3));
    const fs = Math.min(h * 0.62, Math.max(13 * px, 12));
    barAt[id] = { h, fs, w: Math.max(boxOf(id).w, id.length * 0.6 * fs + h * 1.5) };
  }

  // ---------------------------------------------------------------- a block (as the housing app draws them: header band, toggle)
  function block(id: string) {
    const isOpen = open.includes(id), leaf = !CHILDREN[id], b = isOpen && id === loopLeaf ? expanded(id) : boxOf(id);
    const fig = loopStyle(id), c = fig ? fig.stroke : colorOf(id);
    const selected = sel?.type === 'block' && sel.id === id, hl = hover === id, big = !!fig;
    const offLoop = id === 'Controller' && !closed;
    const plantBox = inPlant(id), bar = barAt[id];
    const fill = fig ? (isOpen ? withAlpha(fig.fill, 0.18) : fig.fill) : isOpen ? 'none' : mix(t.panel, c, 0.16);
    const title = TITLE[id];
    const hasBar = !!fig && !isOpen, barH = hasBar ? FIG_BAR : 0;   // the blocks with a +
    const dr = drawingOf(id), r = dr ? rects[dr] : undefined;
    let innerSvg: ReactNode = null;
    if (isOpen && id === 'Controller' && !ctrlDrawing) {   // the central bank's rule as a classic PID, in place on the loop
      const pidPick = (part: string) => part === 'r' ? pickCls('B§R') : part === 'e' ? pickCls('B§CPI_filtered') : '';
      const at = parts ? Math.min(parts.years.length - 1, Math.max(0, Math.round(tNow / (parts.years[1] - parts.years[0])))) : -1;
      const now: PidNow | undefined = parts && at >= 0 ? { e: parts.series.e?.[at], P: parts.series.P[at], I: parts.series.I[at], D: parts.series.D[at],
        sat: parts.series.elb[at], r: parts.series.r[at] } : undefined;
      innerSvg = <>
        <rect x={b.x + 1} y={b.y + HEAD} width={b.w - 2} height={b.h - HEAD - 1} style={{ fill: mix(t.panel, FIG.ctrl.fill, 0.67), stroke: 'none' }}/>
        <svg x={b.x} y={YC + PID.y0 * PID.s} width={PID.w * PID.s} height={PID.h * PID.s} viewBox={PID_VB} className="inner-circuit pid-svg">
          <PidFigure sc={live} t={t} pick={pidPick} now={now} at={now ? tNow : undefined} atLabel={calendar ? `${(tNow + yOff).toFixed(1)}` : undefined} active={sel?.type === 'pid' ? sel.id : undefined} onStep={onGain ? stepGain : undefined} stale={gainsStale} onPart={(part, ctrl) => {
            if (ctrl) { if (part === 'r' || part === 'e') addPick(part === 'r' ? 'B§R' : 'B§CPI_filtered'); return; }
            setSel({ type: 'pid', id: part });
          }}/>
        </svg>
        <text x={b.x + 16} y={b.y + b.h - 13} fontSize={15} className="link-txt" data-ctrlview="1">LTspice drawing</text>
      </>;
    } else if (isOpen && r && leaf && !plantBox) {   // controller / output: their circuit fitted in the grown block
      const vw = r.x2 - r.x1 + 80, vh = r.y2 - r.y1 + 80, iw = b.w - 12, ih = b.h - HEAD - 8, k = Math.max(vw / iw, vh / ih);
      innerSvg = <><svg x={b.x + 6} y={b.y + HEAD + 2} width={iw} height={ih - (id === 'Controller' ? 26 : 0)} viewBox={`${r.x1 - 40} ${r.y1 - 40} ${vw} ${vh}`} preserveAspectRatio="xMidYMid meet" className="inner-circuit">
        {bbOp(BB / (k * px)) > 0 && <rect x={r.x1 - 40} y={r.y1 - 40} width={vw} height={vh} fill="url(#breadboard)" opacity={bbOp(BB / (k * px))} pointerEvents="none"/>}{circuit(dr!, k)}</svg>
        {id === 'Controller' && !ro && <text x={b.x + 16} y={b.y + b.h - 14} fontSize={15} className="link-txt" data-ctrlview="1">PID diagram</text>}</>;
    }
    return <g key={id} className={'blk' + (isOpen ? ' open' : '') + (selected ? ' sel' : '') + (hl ? ' focus' : '') + (fig ? ' fig' : '') + (offLoop ? ' offloop' : '')} data-block={id}
      onPointerEnter={() => setHover(id)} onPointerLeave={() => setHover(h => h === id ? undefined : h)}>
      <rect x={b.x} y={b.y} width={b.w} height={b.h} rx={big ? 4 : 6} className={plantBox && isOpen ? 'see-through' : undefined} style={{ fill, stroke: c, strokeWidth: selected ? 2.6 : 1.4, strokeDasharray: offLoop ? '8 6' : undefined }}/>
      {plantBox ? bar && <>
        <path d={`M${b.x} ${b.y} V${b.y - bar.h + 5} Q${b.x} ${b.y - bar.h} ${b.x + 5} ${b.y - bar.h} H${b.x + bar.w - 5} Q${b.x + bar.w} ${b.y - bar.h} ${b.x + bar.w} ${b.y - bar.h + 5} V${b.y} Z`}
          className="plant-bar" style={{ fill: mix(t.panel, c, 0.32), stroke: c, strokeWidth: selected ? 2.2 : 1.2 }}/>
        <text x={b.x + bar.h * 0.3} y={b.y - bar.h / 2} dominantBaseline="central" fontSize={bar.fs} className="blk-title">{id}</text>
      </> : fig && !isOpen ? <>
        {hasBar && <>
          <path d={`M${b.x} ${b.y + FIG_BAR} V${b.y + 4} Q${b.x} ${b.y} ${b.x + 4} ${b.y} H${b.x + b.w - 4} Q${b.x + b.w} ${b.y} ${b.x + b.w} ${b.y + 4} V${b.y + FIG_BAR} Z`}
            className="plant-bar" style={{ fill: mix(fig.fill, fig.stroke, 0.55), stroke: c, strokeWidth: selected ? 2.2 : 1.2 }}/>
        </>}
        <text x={b.x + b.w / 2} y={b.y + barH + (b.h - barH) / 2 - 8} textAnchor="middle" fontSize={Math.min(27, (b.w - 24) / (title[0].length * 0.56))} className="fig-title">{title[0]}</text>
        <text x={b.x + b.w / 2} y={b.y + barH + (b.h - barH) / 2 + 22} textAnchor="middle" fontSize={id === PLANT ? 17 : 19} style={{ fill: fig.sub }}>{offLoop ? 'out of the loop' : id === 'Controller' && ro ? 'φ_R 0.93 · φ_Π 2.74' : id === 'Controller' && live ? `Kp ${+live.kp.toFixed(3)} · Ki ${+live.ki.toFixed(3)} · Kd ${+live.kd.toFixed(2)}` : title[1]}</text>
      </> : <>
        <path d={`M${b.x} ${b.y + HEAD} V${b.y + 6} Q${b.x} ${b.y} ${b.x + 6} ${b.y} H${b.x + b.w - 6} Q${b.x + b.w} ${b.y} ${b.x + b.w} ${b.y + 6} V${b.y + HEAD} Z`} style={{ fill: fig ? fig.fill : withAlpha(c, 0.3), stroke: c, strokeWidth: 1.2 }}/>
        <text x={b.x + 12} y={b.y + HEAD / 2} dominantBaseline="central" fontSize={Math.min(Math.max(13 * px, 15), HEAD * 0.62)} className="blk-title">{title ? `${title[0]} ${title[1]}` : id}</text>
        {INFO[id] && !isOpen && b.h > HEAD + 30 && <text x={b.x + 12} y={b.y + HEAD + 24} fontSize={Math.min(Math.max(11 * px, 12), 22)} className="blk-sub">{INFO[id].role}</text>}
      </>}
      {innerSvg}
      {<g className="blk-toggle" data-toggle={id} transform={plantBox && bar ? `translate(${b.x + bar.w - bar.h / 2} ${b.y - bar.h / 2}) scale(${bar.h * 0.6 / 20})` : `translate(${b.x + b.w - 20} ${b.y + (hasBar ? FIG_BAR / 2 : fig && !isOpen ? 20 : HEAD / 2)})`}>
        <rect x={-10} y={-10} width={20} height={20} rx={3} strokeWidth={1.3}/><path d={'M-5 0 H5' + (isOpen ? '' : ' M0 -5 V5')} strokeWidth={2}/>
        <title>{isOpen ? `Close ${disp(id)}` : `Open ${disp(id)}`}</title></g>}
    </g>;
  }

  // ---------------------------------------------------------------- the loop of the figure (open or closed)
  const LY = lay.ly, CB = LY.ctrl, RB = LY.rate, P = boxOf(PLANT), O = boxOf('Output'), RG = regionOf(P, LY);
  const yc = YC, yr = RB.y + RB.h / 2, fbY = Math.max(RG.y + RG.h, O.y + O.h) + 70;
  const dx = P.x + P.w / 2, sw = { a: [LY.switchX - 22, yc], b: [LY.switchX - 22, yc + 46], p: [LY.switchX + 22, yc] };
  // a loop signal's letter in a dot on its line, as the flows' names are in dots on the economy's wires
  const sym = (x: number, y: number, s: string, red = false) => <g className={'sigdot' + (red ? ' red' : '')}><circle cx={x} cy={y} r={17}/><text x={x} y={y + 1}>{s}</text></g>;
  // a source on the loop as a bullet (the target π*, the open-loop rate path): a filled dot with its symbol, its value below
  const bullet = (x: number, y: number, s: string, value: string, off = false) => <g className={'loop-bullet' + (off ? ' off' : '')}>
    <circle cx={x} cy={y} r={24}/><text x={x} y={y + 1} className="lb-sym">{s}</text><text x={x} y={y + 48} className="lb-val">{value}</text></g>;
  const loopTip = closed ? 'Loop closed: click to open it (the rate follows the given path)' : 'Loop open: click to close it (the central bank’s rule sets the rate)';
  const on = (live: boolean) => live ? '' : ' off';
  const L = (d: string, cls = '') => <path d={d} className={'figline' + cls} markerEnd="url(#fig-ah)"/>;
  const lab = (x: number, y: number, s: string, cls = 'figlab', anchor: 'middle' | 'start' | 'end' = 'middle') => <text x={x} y={y} textAnchor={anchor} className={cls}>{s}</text>;
  const swx = (SUM.x + O.x) / 2 - 300;   // the loop switch on the feedback line (open in open loop)

  const selBlock = sel?.type === 'block' ? sel.id : undefined;
  const el = sel?.type === 'el' ? m.elements.find(e => e.name === sel.id) : undefined;
  const dashOf = (name: string) => dash.find(d => d.name === name);
  const crumbs = ['Feedback loop', ...trail.map(disp)];
  const imported = dash.filter(d => !d.constant);   // the fixed ones are in the Changeable model variables panel
  const groups = [...new Set(imported.map(d => d.group))];
  // the time window applied to a trace (charts) and to the dashboard series
  const inWin = (years: number[], values: number[]) => { const x: number[] = [], y: number[] = []; years.forEach((v, i) => { if (v >= win[0] - 1e-9 && v <= win[1] + 1e-9) { x.push(v + yOff); y.push(values[i]); } }); return { x, y }; };
  const wTrace = trace ? inWin(trace.years, trace.values) : undefined;
  const nowMark = wf && tNow >= win[0] && tNow <= win[1] ? [{ x: tNow + yOff, label: calendar ? ` ${(tNow + yOff).toFixed(1)}` : ` t = ${tNow.toFixed(1)}` }] : [];
  const nowAt = nowMark.length ? tNow + yOff : undefined;   // the charts here replay with the time bar: grey ahead, colour up to it
  const at = (ys: number[], v: number) => { const yrs = vals!.years; let i = yrs.findIndex(t2 => t2 >= v - 1e-9); if (i < 0) i = yrs.length - 1; return ys[i]; };

  // the details of a selection (a port, node, element, PID part, u or block): the live card and every pinned card
  function detail(s: Sel, tr: Trace | undefined, busy: boolean, set: (x: Sel | undefined) => void) {
    const ps = portOf(s), el = s.type === 'el' ? m!.elements.find(e => e.name === s.id) : undefined, selBlock = s.type === 'block' ? s.id : undefined;
    const wTr = tr ? inWin(tr.years, tr.values) : undefined;
    return <>
        {ps ? (() => {
          if (ps.node === '0') return <><h3>Return wire</h3><p className="small">Every flow comes back over this wire, so the circuit is closed. Nothing is traded over it.</p></>;
          const kind: Carried = domOf([ps.node]) ?? 'money', cu = CARRIED[kind];
          const color = kind === 'money' ? t.money : t.goods, agent = (a?: string) => a ? disp(blockOfDrawing(a)) : '';
          const cur = ps.flows.find(f => f.element === s.fl) ?? ps.flows[0];
          if (s.q !== 'f' || !cur) return <>   {/* the e mark: the effort behind the flow */}
            <h3>{cur ? pretty(cur.ref) : pretty(ps.node)}: effort</h3>
            <p className="small">The pressure that drives {cur ? <>the flow of <b>{pretty(cur.ref)}</b></> : 'the flows here'}, such as a price, a wage or an interest rate. The flow itself is on the coloured label.</p>
            {busy ? <p className="muted note">Simulating the current scenario…</p>
              : tr ? <Chart xSuffix={ySuf} title={pretty(cur?.ref ?? ps.node)} unit="effort" height={170} markers={nowMark} now={nowAt} lines={[{ name: 'effort', x: wTr!.x, y: wTr!.y, color: t.ink2 }]}/> : null}
            {cur && <button className="link-btn" onClick={() => set({ ...s, q: 'f' })}>Show the flow</button>}
          </>;
          const v = (y: number[]) => y.map(x => x * cu.scale), nowV = tr && wTr!.y.length ? (() => { const i = wTr!.x.findIndex(x => x >= (nowAt ?? Infinity)); return v(wTr!.y)[i < 0 ? wTr!.y.length - 1 : i]; })() : undefined;
          return <>
            <h3 style={{ color }}>{pretty(cur.ref)}</h3>
            <p className="small"><b>{cu.what}</b>{cur.from && cur.to ? <> flows from <b>{agent(cur.from)}</b> to <b>{agent(cur.to)}</b>.</> : <> flows over this cable.</>}
              {nowV != null && <> Now: <b>{nowV.toLocaleString(undefined, { maximumFractionDigits: kind === 'money' ? 0 : 1 })}</b> {cu.unit}.</>}</p>
            {ps.flows.length > 1 && <p className="small">This cable carries {ps.flows.length} flows: {ps.flows.map((f, i) => <span key={f.element + f.ref}>{i > 0 && ', '}
              {f === cur ? <b>{pretty(f.ref)}</b> : <button className="link-btn" onClick={() => set({ ...s, fl: f.element })}>{pretty(f.ref)}</button>}</span>)}.</p>}
            {busy ? <p className="muted note">Simulating the current scenario…</p>
              : tr ? <Chart xSuffix={ySuf} title={`${pretty(cur.ref)} (${cu.unit})`} unit={cu.unit} height={180} markers={nowMark} now={nowAt} hoverFormat={cu.fmt}
                  lines={[{ name: pretty(cur.ref), x: wTr!.x, y: v(wTr!.y), color }]}/>
              : <p className="muted note">Run a simulation to see this flow over time.</p>}
          </>;
        })() : s.type === 'pid' ? (() => {
          const info = PID_PART[s.id] ?? PID_PART.P;
          if (!parts) return <><h3>{info.title}</h3><p className="small">{info.about}</p><p className="muted note">{run ? 'Loading the parts of the rule…' : 'Run a simulation first.'}</p></>;
          const x = parts.years, S = parts.series, w = (k: string) => inWin(x, S[k]);
          const grey = t.muted, hi = t.rate;
          const lines = s.id === 'r' || s.id === 'smooth'
            ? [{ name: 'rule output (before smoothing)', ...w('rule'), color: s.id === 'smooth' ? grey : grey, width: 1.6 }, { name: 'policy rate r', ...w('r'), color: hi, width: 2.6 }]
            : s.id === 'e' ? [{ name: 'error e', ...w('e'), color: hi, width: 2.6 }]
            : (['r_star', 'P', 'I', 'D', 'elb'] as const).filter(k => k !== 'elb' || s.id === 'sat' || S.elb.some(v => Math.abs(v) > 1e-6))
                .map(k => ({ name: { r_star: 'r*', P: 'P', I: 'I', D: 'D', elb: 'lower bound' }[k], ...w(k), color: k === info.key ? hi : grey, width: k === info.key ? 2.8 : 1.3 }));
          const sv = S[info.key], at = Math.min(x.length - 1, Math.max(0, Math.round(tNow / (x[1] - x[0])))), endV = sv[sv.length - 1];
          const share = s.id === 'P' || s.id === 'I' || s.id === 'D' || s.id === 'rstar' || s.id === 'sat';
          return <>
            <h3>{info.title}</h3>
            <p className="small">{info.about}</p>
            {!parts.closed && share && <p className="notice warn small">Open loop: the rate follows the given path, so these parts are what the rule would ask, not what the economy gets.</p>}
            <p className="small"><b>{sv[at] >= 0 ? '+' : '−'}{Math.abs(sv[at]).toFixed(3)} %</b> at {yrTxt(tNow)} · <b>{endV >= 0 ? '+' : '−'}{Math.abs(endV).toFixed(3)} %</b> at the end{share ? ` · rule output at the end ${S.rule[S.rule.length - 1].toFixed(3)} %` : ''}</p>
            <Chart xSuffix={ySuf} title={share ? 'Share of the control effort (%)' : info.title} unit="%" height={160} markers={nowMark} now={nowAt} lines={lines} hoverFormat=".3f"/>
            {share && <p className="muted note">r* + P + I + D (+ the lower bound) is the rule’s output; each part is its own source in the run netlist (B§PI_P, B§PI_I, B§PI_Dterm), so these are simulated values.</p>}
          </>;
        })() : s.type === 'instr' ? <>
          <h3>u: the policy rate r</h3>
          <p className="muted small">The input of the Eurozone economy, <code>B§R</code>: {closed ? 'set by the ECB (closed loop).' : 'the given rate path (open loop).'}</p>
          {busy ? <p className="muted note">Simulating…</p> : tr ? <Chart xSuffix={ySuf} title={tr.trace} unit="rate" height={150} markers={nowMark} now={nowAt} lines={[{ name: 'u = r', x: wTr!.x, y: wTr!.y, color: FIG.ctrl.stroke }]}/> : null}
        </> : el ? <>
          <h3>{el.ref}</h3>
          <p className="muted small">{el.kind}{el.sector ? ` · ${disp(blockOfDrawing(el.sector))}` : ' · imported variable'} · <code>{el.name}</code></p>
          {el.nodes.length > 0 && <p className="small">Nodes: <code>{el.nodes.join(' → ')}</code></p>}
          {el.nawm && <p className="small"><span className={`nawm-tag tag-${el.nawm.tag.replace(/[^a-z]/gi, '')}`}>{({ 'NAWM-II': 'NAWM-II equation', approx: 'Approximated', own: 'Own addition', meas: 'Measurement' } as Record<string, string>)[el.nawm.tag] ?? el.nawm.tag}</span> {el.nawm.note}</p>}
          <pre className="expr">{el.expr || '—'}</pre>
          {dashOf(el.name)?.readers.length ? <p className="small">Read by: {dashOf(el.name)!.readers.map(r => `${r.ref}${r.sector ? ` (${blockOfDrawing(r.sector)})` : ''}`).join(', ')}</p> : null}
          {busy ? <p className="muted note">Simulating the current scenario for this tr…</p>
            : tr ? (() => {   // an element of the goods or labour part: its flow in goods or labour per year
                const dk = domOf(el.nodes), du = dk ? CARRIED[dk] : undefined;
                return du ? <Chart xSuffix={ySuf} title={`${pretty(el.ref)} (${du.unit})`} unit={du.unit} height={170} markers={nowMark} now={nowAt} hoverFormat={du.fmt}
                    lines={[{ name: pretty(el.ref), x: wTr!.x, y: wTr!.y.map(v => v * du.scale), color: t.goods }]}/>
                  : <Chart xSuffix={ySuf} title={tr.trace} unit={el.kind === 'inductor' || el.kind.includes('current') ? 'current (flow)' : 'value'} height={150} markers={nowMark} now={nowAt}
                    lines={[{ name: tr.trace, x: wTr!.x, y: wTr!.y, color: KIND[el.kind] ?? t.inflation }]}/>;
              })()
            : <p className="muted note">{ro ? 'Model E is shown, not simulated, on this page: its runs against the data are below.' : 'No tr for this element.'}</p>}
        </> : selBlock ? <>
          <h3>{TITLE[selBlock] ? `${TITLE[selBlock][0]} ${TITLE[selBlock][1]}` : selBlock}</h3>
          {INFO[selBlock] && <><p className="muted small">{INFO[selBlock].role}</p><p className="small">{INFO[selBlock].about}</p></>}
          {INFO[selBlock]?.element ? <button className="ghost" onClick={() => set({ type: 'el', id: INFO[selBlock].element! })}>Show {INFO[selBlock].element}</button>
            : <button className="ghost" onClick={() => toggle(selBlock)}>{open.includes(selBlock) ? 'Close' : 'Open'} {selBlock}</button>}
        </> : null}
    </>;
  }
  // where a card sits: next to the click (kept inside the panel), else top right (the CSS default)
  // Cards are anchored in the map (map units), so they move with the map when it is panned or zoomed. mapToPanel: a map
  // point -> pixels in the map panel, from the view box (viewBox with xMidYMid meet) and where the svg sits in the panel.
  const mapToPanel = (at: [number, number]): [number, number] | undefined => {
    const el = svg.current, pr = panelRef.current?.getBoundingClientRect(); if (!el || !pr) return undefined;
    const r = el.getBoundingClientRect(), k = Math.min(r.width / vb[2], r.height / vb[3]);
    return [r.left - pr.left + (r.width - vb[2] * k) / 2 + (at[0] - vb[0]) * k, r.top - pr.top + (r.height - vb[3] * k) / 2 + (at[1] - vb[1]) * k];
  };
  // where a card sits: at its anchor (the live card kept inside the panel; a pinned one follows the map, hidden outside it)
  const cardPos = (at?: [number, number], pinned = false): React.CSSProperties | undefined => {
    if (!at) return undefined;
    const q = mapToPanel(at); if (!q) return undefined;
    const W = panelRef.current?.clientWidth ?? 1200, H = panelRef.current?.clientHeight ?? 900;
    if (pinned) return { left: q[0] + 10, top: q[1] + 10, right: 'auto', display: q[0] < -260 || q[0] > W || q[1] < -60 || q[1] > H ? 'none' : undefined };
    return { left: Math.max(8, Math.min(q[0] + 10, W - 290)), top: Math.max(8, Math.min(q[1] + 10, H - 200)), right: 'auto' };
  };
  const pinNow = () => {
    if (!sel) return;
    const W = panelRef.current?.clientWidth ?? 1200, pr = panelRef.current?.getBoundingClientRect();
    const at = selAt ?? (pr ? toSvg(pr.left + W - 300, pr.top + 110) as [number, number] : [0, 0] as [number, number]);
    setPins(ps => [...ps, { key: ++pinSeq.current, sel, at, trace, busy: false, sk: `${scenarioKey}|${traceOf ?? ''}` }]); setSel(undefined);
  };
  // drag a pinned card by its head
  const dragPin = (key: number, e: React.PointerEvent) => {
    const q = pins.find(o => o.key === key); if (!q) return;
    const x0 = e.clientX, y0 = e.clientY, a0 = q.at;
    const move = (ev: PointerEvent) => setPins(ps => ps.map(o => o.key === key ? { ...o, at: [a0[0] + (ev.clientX - x0) * px, a0[1] + (ev.clientY - y0) * px] } : o));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };
  return <div className="mapwrap">
    <div className="panel map-panel" ref={panelRef}>
      <div className="pick-row map-head">
        {whole ? <span className="crumbs"><b>Whole circuit</b></span> : <nav className="crumbs" aria-label="Layers">{crumbs.map((p, i) => <span key={p}>{i > 0 && <span className="sep">›</span>}
          <button className={'link-btn' + (i === crumbs.length - 1 ? ' here' : '')} onClick={() => crumb(i)}>{p}</button></span>)}</nav>}
        <div className="map-tools">
          {!ro && <button className={`mode ${closed ? 'closed' : 'open'}`} disabled={!onLoop} onClick={() => onLoop?.(!closed)} title={closed ? 'Click to open the loop (the rate follows the given path)' : 'Click to close the loop (the central bank’s rule sets the rate)'}>{closed ? 'closed loop' : 'open loop'} ⇄</button>}
          {<div className="win" role="group" aria-label="Time window">
            <span className="small">Time</span>
            <input type="range" min={0} max={T_END} step={0.25} value={win[0]} aria-label="From (years)" onChange={e => { const v = Math.min(Number(e.target.value), win[1] - 0.25); setWin([v, win[1]]); }}/>
            <input type="range" min={0} max={T_END} step={0.25} value={win[1]} aria-label="To (years)" onChange={e => { const v = Math.max(Number(e.target.value), win[0] + 0.25); setWin([win[0], v]); }}/>
            <output className="small">{calendar ? `${(win[0] + yOff).toFixed(1)}–${(win[1] + yOff).toFixed(1)}` : `${win[0].toFixed(1)}–${win[1].toFixed(1)} yr`}</output>
          </div>}
          <div className="segmented small-seg" role="group" aria-label="Cables between the agents">
            <button className={busView ? 'active' : ''} onClick={() => setBusView(true)} title="One bus per quantity (money; goods and labour services) between the agents">Buses</button>
            <button className={!busView ? 'active' : ''} onClick={() => setBusView(false)} title="The wires as in your LTspice drawing">Wires</button>
          </div>
          <label className="check small"><input type="checkbox" checked={whole} onChange={e => showWhole(e.target.checked)}/>Whole circuit</label>
          <button className="ghost icon" onClick={() => zoomCentre(1 / 1.4)} aria-label="Zoom in" title="Zoom in">+</button>
          <button className="ghost icon" onClick={() => zoomCentre(1.4)} aria-label="Zoom out" title="Zoom out">−</button>
          <button className="ghost" onClick={() => whole ? showWhole(true) : flyTo(view(focusBoxOf(open.includes(PLANT) ? PLANT : undefined, open), 0.03))} title="Show everything">Fit</button>
        </div>
      </div>
      {<div className="timebar" role="group" aria-label="Simulation time">
        {busy ? <>
          <span className="small tb-label">Simulating…</span>
          <div className="tb-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(Math.min(elapsed / expectSec, 0.95) * 100)}>
            <div className="tb-fill busy" style={{ width: `${Math.min(elapsed / expectSec, 0.95) * 100}%` }}/></div>
          <output className="small">{elapsed.toFixed(0)} s of about {Math.round(expectSec)} s</output>
        </> : <>
          <button className="ghost icon" disabled={!wf} onClick={() => { if (tNow >= T_END - 1e-6) setTNow(0); setPlaying(v => !v); }} aria-label={playing ? 'Pause' : 'Play'} title={wf ? (playing ? 'Pause' : 'Play the run from the moment shown') : 'Run a simulation first'}>{playing ? '❚❚' : '▶'}</button>
          <div className="tb-track">
            <div className="tb-fill" style={{ width: `${(tNow / T_END) * 100}%` }}/>
            <input type="range" min={0} max={T_END} step={0.05} value={tNow} aria-label="Moment shown (years)" disabled={!wf} onChange={e => { setPlaying(false); setTNow(Number(e.target.value)); }}/>
          </div>
          <output className="small">{wf ? (calendar ? `${(tNow + yOff).toFixed(1)} (${VAL_YEAR0}–${Math.round(T_END + yOff) - 1})` : `t = ${tNow.toFixed(1)} of ${T_END.toFixed(1)} yr`) : run ? 'loading the currents…' : 'run a simulation first'}</output>
          {wf && !plantOpen && <span className="small tb-hint">open the economy (+) to see the currents</span>}
          {wfError && <span className="small tb-error" title={wfError}>{/404|Not Found/i.test(wfError) ? 'The server is older than this page: restart start_monetary.cmd to see the currents.' : `Currents not available: ${wfError}`}</span>}
        </>}
      </div>}
      <p className="muted note">{ro ? '+ opens a block · click a flow (f), effort (e), element or loop signal to plot it (model E\'s validation run, 2001–2025) and for its NAWM-II reference · nothing here is tunable'
        : '+ opens a block · click a flow (f), effort (e), element or loop signal to plot it · ctrl-click two for a transfer function'}</p>
      <svg ref={svg} className="schem blockmap" viewBox={vb.join(' ')} preserveAspectRatio="xMidYMid meet" role="img" aria-label="Circuit map"
        onPointerDown={e => { if (e.button === 0) drag.current = { x: e.clientX, y: e.clientY, vb, moved: false }; }}
        onPointerMove={e => {
          const d = drag.current; if (!d) return;
          const ddx = e.clientX - d.x, ddy = e.clientY - d.y;
          if (!d.moved && Math.abs(ddx) + Math.abs(ddy) > 4) { d.moved = true; svg.current?.setPointerCapture(e.pointerId); }
          if (!d.moved) return;
          cancelAnimationFrame(anim.current);
          setVb([d.vb[0] - ddx * px, d.vb[1] - ddy * px, d.vb[2], d.vb[3]]);
        }}
        onPointerUp={e => {
          const d = drag.current; drag.current = null;
          if (!d || d.moved) return;
          setSelAt(toSvg(e.clientX, e.clientY) as [number, number]);   // the card's anchor in the map
          const hit = document.elementFromPoint(e.clientX, e.clientY) as Element | null;
          const tg = hit?.closest('[data-toggle]'), elh = hit?.closest('[data-el]'), pm = hit?.closest('[data-port]'), wn = hit?.closest('[data-node]'), ins = hit?.closest('[data-instr]'), bl = hit?.closest('[data-block]');
          if (hit?.closest('[data-pid]')) return;   // the PID figure handles its own clicks
          if (hit?.closest('[data-loopswitch]')) { onLoop?.(!closed); return; }   // a switch opens or closes the loop
          if (hit?.closest('[data-ctrlview]')) { if (!ro) setCtrlDrawing(v => !v); return; }
          if (!ro && (e.ctrlKey || e.metaKey)) {   // ctrl-click: pick a flow for the transfer function
            const carrier = pm && pm.getAttribute('data-q') !== 'e' ? (() => { const [box, node] = pm.getAttribute('data-port')!.split('|');
              return m!.elements.find(x => x.nodes.includes(node) && (x.sector === box || (!!x.sector && within(box, x.sector))) && ['inductor', 'behavioural current', 'current source'].includes(x.kind))?.name; })() : undefined;
            const picked = elh ? elh.getAttribute('data-el')! : ins ? INSTR_EL[ins.getAttribute('data-instr')!] : carrier;
            if (picked) addPick(picked);
            return;
          }
          if (tg) toggle(tg.getAttribute('data-toggle')!);
          else if (hit?.closest('[data-scrim]') && loopLeaf) toggle(loopLeaf);
          else if (elh) setSel({ type: 'el', id: elh.getAttribute('data-el')! });
          else if (pm) setSel({ type: 'port', id: pm.getAttribute('data-port')!, q: pm.getAttribute('data-q') === 'e' ? 'e' : 'f' });
          else if (wn && wn.getAttribute('data-node')) setSel({ type: 'node', id: wn.getAttribute('data-node')!, q: 'f' });
          else if (ins && ro && ins.getAttribute('data-instr') === 'd') onDisturbance?.();
          else if (ins && ro && ins.getAttribute('data-instr') === 'out') onOutput?.();
          else if (ins) { const id = ins.getAttribute('data-instr')!; setSel(id === 'rpath' ? { type: 'instr', id: 'u' } : id === 'd' ? { type: 'el', id: 'B§Shock' } : id === 'pi*' ? { type: 'el', id: 'B§Target_CPI' } : id === 'pi' ? { type: 'el', id: 'B§CPI_filtered' } : id === 'P' ? { type: 'el', id: 'B§P' } : { type: 'instr', id }); }
          else if (bl) setSel({ type: 'block', id: bl.getAttribute('data-block')! });
          else setSel(undefined);
        }}
        onDoubleClick={e => { const tg = e.target as Element, bl = tg.closest('[data-block]'); if (bl && !tg.closest('[data-el]') && !tg.closest('[data-toggle]') && !tg.closest('[data-port]')) { const id = bl.getAttribute('data-block')!; if (!open.includes(id)) toggle(id); } }}>
        <defs>
          <marker id="fig-ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 Z" fill="context-stroke"/></marker>
          {/* a breadboard in drawing units (hole pitch BB): power rails (red +, blue −), two blocks of five rows of holes
              with the centre channel between them; it shows once the components are close enough to read */}
          <pattern id="breadboard" patternUnits="userSpaceOnUse" width={BB} height={BB * 16}>
            <rect width={BB} height={BB * 16} className="bb-board"/>
            <line x1={0} x2={BB} y1={BB * 0.45} y2={BB * 0.45} className="bb-red"/><line x1={0} x2={BB} y1={BB * 2.55} y2={BB * 2.55} className="bb-blue"/>
            <rect x={0} y={BB * 8.7} width={BB} height={BB * 0.6} className="bb-groove"/>
            {[1, 2, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14].map(r => <rect key={r} x={BB / 2 - 10} y={r * BB - 10} width={20} height={20} rx={3} className="bb-hole"/>)}
          </pattern>
        </defs>
        {whole ? <>{bbOp(BB / px) > 0 && <rect x={m.bounds[0] - 2000} y={m.bounds[1] - 2000} width={m.bounds[2] - m.bounds[0] + 4000} height={m.bounds[3] - m.bounds[1] + 4000} fill="url(#breadboard)" opacity={bbOp(BB / px)} pointerEvents="none"/>}{circuit(null)}<g className="plant-ports">{portMarks(wholePorts, px, hubOf)}</g></> : <>
          <g className="figloop">
            <g data-instr="pi*" className={"figsig" + pickCls(INSTR_EL["pi*"])}><title>Inflation target π* (B§Target_CPI). Click to plot.</title>{L(`M${TGT_X + 24} ${SUM.y} H${SUM.x - SUM.r}`)}{bullet(TGT_X, SUM.y, 'π*', live ? `${live.target_pct.toFixed(1)} %` : '')}</g>
            <circle cx={SUM.x} cy={SUM.y} r={SUM.r} className="fig-sum"/>
            <path d={`M${SUM.x - SUM.r * 0.7} ${SUM.y - SUM.r * 0.7} L${SUM.x + SUM.r * 0.7} ${SUM.y + SUM.r * 0.7} M${SUM.x + SUM.r * 0.7} ${SUM.y - SUM.r * 0.7} L${SUM.x - SUM.r * 0.7} ${SUM.y + SUM.r * 0.7}`} className="fig-sumx"/>
            {lab(SUM.x - SUM.r - 6, SUM.y - SUM.r - 4, '+', 'figsign', 'end')}{lab(SUM.x - SUM.r - 6, SUM.y + SUM.r + 18, '−', 'figsign', 'end')}
            <g>{L(`M${SUM.x + SUM.r} ${SUM.y} H${CB.x}`, on(closed))}{sym((SUM.x + CB.x) / 2, SUM.y, 'e')}</g>
            {/* u: from the controller (closed loop) or the given rate path (open loop), selected by the switch */}
            <path d={`M${CB.x + CB.w} ${yc} H${sw.a[0]}`} className={'figline' + on(closed)}/>
            <g data-instr="rpath" className={'figsig' + pickCls('B§R')}><title>The given rate path (open loop): base rate, then a step. Click to plot r.</title>
              <path d={`M${sw.b[0] - 236} ${yr} H${sw.b[0]} V${sw.b[1]}`} className={'figline' + on(!closed)}/>
              {bullet(sw.b[0] - 260, yr, 'r̄', live ? `${live.rate_pct.toFixed(2)} %${live.step_pct ? ` ${live.step_pct > 0 ? '+' : '−'} ${Math.abs(live.step_pct).toFixed(2)}` : ''}` : '', closed)}</g>
            <g className="fig-switch" data-loopswitch="1"><title>{loopTip}</title>
              <rect x={sw.a[0] - 30} y={sw.a[1] - 30} width={sw.p[0] - sw.a[0] + 60} height={sw.b[1] - sw.a[1] + 60} className="switch-hit"/>
              <circle cx={sw.a[0]} cy={sw.a[1]} r={4}/><circle cx={sw.b[0]} cy={sw.b[1]} r={4}/><circle cx={sw.p[0]} cy={sw.p[1]} r={4}/>
              <line x1={sw.p[0]} y1={sw.p[1]} x2={closed ? sw.a[0] + 4 : sw.b[0] + 3} y2={closed ? sw.a[1] : sw.b[1] - 3} className="lever"/>
</g>
            <g data-instr="u" className={'figsig' + (sel?.type === 'instr' ? ' on' : '') + pickCls('B§R')}>
              <path d={`M${sw.p[0]} ${yc} H${P.x}`} className="figsig-hit"/>{L(`M${sw.p[0] + 4} ${yc} H${P.x}`)}
              {sym((sw.p[0] + P.x) / 2, yc, 'u')}{lab((sw.p[0] + P.x) / 2, yc + 38, 'r', 'figlab small')}
            </g>
            {hasShocks && <g data-instr="d" className={"figsig dist" + pickCls(INSTR_EL["d"])} onPointerEnter={e => setShockTip(panelPos(e.clientX, e.clientY))} onPointerMove={e => setShockTip(panelPos(e.clientX, e.clientY))} onPointerLeave={() => setShockTip(undefined)}>
              <path d={`M${dx - 30} ${P.y - 200} H${dx + 30} V${P.y} H${dx - 30} Z`} fill="transparent"/>{L(`M${dx} ${P.y - 190} V${P.y}`, ' red')}{sym(dx, P.y - 100, 'd', true)}
              {lab(dx - 14, P.y - 140, ro ? 'shaped disturbances' : `${live!.shocks!.length} shock window${live!.shocks!.length > 1 ? 's' : ''}`, 'figlab red', 'end')}</g>}
            {ro && outputs && (() => {   // model E: the loop's output, the validation graphs (data against the model, 2006-2025)
              const x0 = O.x + O.w + 110, w = 400, h = 118, gap = 22, y0 = O.y + O.h / 2 - (outputs.length * h + (outputs.length - 1) * gap) / 2;
              return <g className="figsig" data-instr="out"><title>Model E against euro-area data, 2006–2025 (the validation). Click for the full figures.</title>
                <path d={`M${O.x + O.w} ${O.y + O.h / 2 + 30} H${x0 - 30}`} className="figline" markerEnd="url(#fig-ah)"/>
                {outputs.map((g, i) => { const y = y0 + i * (h + gap), all = [...g.data, ...g.model].filter(Number.isFinite), lo = Math.min(...all), hi = Math.max(...all), span = hi - lo || 1;
                  const X = (yr: number) => x0 + 12 + ((yr - g.years[0]) / (g.years[g.years.length - 1] - g.years[0])) * (w - 24), Y = (v: number) => y + h - 12 - ((v - lo) / span) * (h - 40);
                  const line = (v: number[]) => v.map((a, k) => `${X(g.years[k])},${Y(a)}`).join(' ');
                  return <g key={g.title}>
                    <rect x={x0} y={y} width={w} height={h} rx={8} className="out-panel"/>
                    <text x={x0 + 12} y={y + 20} className="out-title">{g.title}</text>
                    {lo < 0 && hi > 0 && <line x1={x0 + 12} x2={x0 + w - 12} y1={Y(0)} y2={Y(0)} className="out-zero"/>}
                    <polyline points={line(g.data)} className="out-data"/><polyline points={line(g.model)} className="out-model"/>
                  </g>; })}
                <text x={x0} y={y0 + outputs.length * (h + gap) + 6} className="out-key"><tspan className="k-data">━ data</tspan>  <tspan className="k-model">━ model E</tspan>  · validation 2006–2025</text>
              </g>; })()}
            <g data-instr="P" className={"figsig" + pickCls(INSTR_EL["P"])}>{L(`M${P.x + P.w} ${O.y + O.h / 2} H${O.x}`)}{sym((P.x + P.w + O.x) / 2, O.y + O.h / 2, 'P')}</g>
            <g data-instr="pi" className={"figsig" + pickCls(INSTR_EL["pi"])}>
              {closed ? <><path d={`M${O.x + O.w / 2} ${O.y + O.h} V${fbY} H${swx + 24}`} className="figline"/>{L(`M${swx - 24} ${fbY} H${SUM.x} V${SUM.y + SUM.r}`)}</>
                : <>{/* open loop: the feedback is cut at the switch */}
                  <path d={`M${O.x + O.w / 2} ${O.y + O.h} V${fbY} H${swx + 24}`} className="figline"/>
                  <path d={`M${swx - 24} ${fbY} H${SUM.x} V${SUM.y + SUM.r}`} className="figline off" markerEnd="url(#fig-ah)"/>
                  <g className="fig-switch" data-loopswitch="1"><title>{loopTip}</title><rect x={swx - 50} y={fbY - 50} width={100} height={80} className="switch-hit"/>
                    <circle cx={swx - 24} cy={fbY} r={4}/><circle cx={swx + 24} cy={fbY} r={4}/><line x1={swx + 24} y1={fbY} x2={swx - 18} y2={fbY - 26} className="lever"/>
</g></>}
              {closed && <g className="fig-switch" data-loopswitch="1"><title>{loopTip}</title><rect x={swx - 50} y={fbY - 40} width={100} height={70} className="switch-hit"/>
                <circle cx={swx - 24} cy={fbY} r={4}/><circle cx={swx + 24} cy={fbY} r={4}/><line x1={swx + 24} y1={fbY} x2={swx - 20} y2={fbY} className="lever"/>
</g>}
              {sym((SUM.x + O.x) / 2 + 150, fbY, 'π')}
            </g>
          </g>
          {/* the plant block, then its circuit as drawn, then the plant's boxes (closed ones cover their part), then the ports */}
          {shownBlocks.filter(id => !inPlant(id) && id !== loopLeaf).map(block)}
          {plantDraw && <svg x={geo.P_OPEN.x} y={geo.P_OPEN.y + HEAD} width={geo.VIEW.w * K} height={geo.VIEW.h * K} viewBox={`${geo.VIEW.x} ${geo.VIEW.y} ${geo.VIEW.w} ${geo.VIEW.h}`} className="plant-drawing">
            {/* the breadboard only at the circuit level: under the opened agents (outermost ones, so nested boxes do not stack) */}
            {bbOp(BB * K / px) > 0 && open.filter(id => inPlant(id) && rects[id] && !open.some(o => o !== id && inPlant(o) && within(o, id))).map(id => {
              const r = rects[id];
              return <rect key={'bb' + id} x={r.x1} y={r.y1} width={r.x2 - r.x1} height={r.y2 - r.y1} fill="url(#breadboard)" opacity={bbOp(BB * K / px)} pointerEvents="none"/>;
            })}
            {plantDraw.texts.filter(x => (10 + x.size * 9) * 1.4 * K / px >= 4).map((x, i) => <text key={i} x={x.x} y={x.y} className="asctext halo" fontSize={(10 + x.size * 9) * 1.4} textAnchor={x.align.endsWith('Right') ? 'end' : 'start'} dominantBaseline="middle"
              transform={x.align.startsWith('V') ? `rotate(-90 ${x.x} ${x.y})` : undefined}>{x.text}</text>)}
            {plantDraw.wires.map(({ w, i, node }) => {
              const c = node && isFlow(node) ? flowColor(node) : undefined, ground = node === '0';
              const on = sel?.type === 'node' && sel.id === node;
              return <g key={i} data-node={node ?? ''} className={'pw' + (ground ? ' ground' : '') + (c ? ' flow' : '') + (on ? ' on' : '')}>
                <line x1={w[0]} y1={w[1]} x2={w[2]} y2={w[3]} className="pw-hit"/>
                <line x1={w[0]} y1={w[1]} x2={w[2]} y2={w[3]} style={c ? { stroke: c } : undefined}/>
              </g>;
            })}
            {plantDraw.buses && <g className="buses">
              {plantDraw.buses.stubs.map((st, k) => <polyline key={k} points={st.pts.map(p => p.join(',')).join(' ')} className="bus-stub" style={{ stroke: busColor(st.q) }}>
                <title>{`${pretty(st.name)} (${st.box}) on the ${BUS_LABEL[st.q].toLowerCase()} bus`}</title></polyline>)}
              {plantDraw.buses.bars.map(b => <g key={b.q} className="bus-bar-g">
                <line x1={b.x1} y1={b.y} x2={b.x2} y2={b.y} className="bus-bar" style={{ stroke: busColor(b.q) }}/>
                <text x={b.x1 - 50} y={b.y} className="bus-label" style={{ fill: busColor(b.q) }}>{BUS_LABEL[b.q]}</text>
                <title>{`${BUS_LABEL[b.q]} bus: ${b.flows.map(pretty).join(', ')}`}</title></g>)}
            </g>}
            {wf && (() => {
              // dots placed by the charge that has passed (see chargeAt): they move with the time bar, back and forth
              const shownW = new Set(plantDraw.wires.filter(x => !plantDraw.clipped.has(x.i)).map(x => x.i)), unit = px / K;   // drawing units per screen pixel
              const dot = sized(DOT_D, unit, DOT_MAX_PX);   // fixed in the drawing, at most DOT_MAX_PX on screen
              if (dot < DOT_MIN_PX * unit) return null;
              const period = DOT_PERIODS.find(q => q / unit >= Math.max(14, 5 * dot / unit)) ?? DOT_PERIODS[DOT_PERIODS.length - 1];
              return <g className="flow-dots-layer" aria-hidden="true">{wf.segments.map((sg, k) => {
                if (!shownW.has(sg.w)) return null;
                const v = sg.i[ti] ?? 0;
                if (Math.abs(v) / iRef < 2e-3 && Math.abs(chargeAt(k)) < 1e-3) return null;   // no current, none passed yet
                const c = isFlow(sg.node) ? flowColor(sg.node) : t.ink2;
                const offset = -((chargeAt(k) * DOT_TRAVEL) % period);   // a smaller dash offset moves the dots toward p[2:4]
                return <line key={k} x1={sg.p[0]} y1={sg.p[1]} x2={sg.p[2]} y2={sg.p[3]} className="flow-dots"
                  style={{ stroke: c, strokeWidth: dot, strokeDasharray: `0 ${period}`, strokeDashoffset: offset }}/>;
              })}</g>;
            })()}
            {plantDraw.flags.map((f, i) => f.ground ? <path key={i} className="gnd" d={`M${f.x} ${f.y} v14 m-22 0 h44 m-32 10 h20 m-10 10 h0`}/>
              : 40 * K / px >= 4 && <text key={i} x={f.x + 8} y={f.y - 10} className="flag" fontSize={40}>{f.name}</text>)}
            {plantDraw.els.map(e => {
              const cx = (e.pins[0][0] + e.pins[1][0]) / 2, cy = (e.pins[0][1] + e.pins[1][1]) / 2, onE = sel?.type === 'el' && sel.id === e.name;
              return <g key={e.name} data-el={e.name} className={'el' + (onE ? ' sel' : '') + pickCls(e.name)}>
                <g transform={transform(e)} style={{ stroke: KIND[e.kind] }} className="glyph"><Glyph symbol={e.symbol}/></g>
                <circle cx={cx} cy={cy} r={46} className="mark" style={{ fill: KIND[e.kind] }}/>
                <circle cx={cx} cy={cy} r={Math.max(56, 9 * px / K)} className="hit"/>
                {px / K < 9 && <text x={cx + 40} y={cy} className="ellabel" fontSize={Math.min(Math.max(11 * px / K, 22), 300)} dominantBaseline="middle">{e.ref}</text>}
              </g>;
            })}
          </svg>}
          {shownBlocks.filter(id => inPlant(id) && open.includes(id)).map(block)}
          {shownBlocks.filter(id => inPlant(id) && !open.includes(id)).map(block)}
          {plantDraw && <svg x={geo.P_OPEN.x} y={geo.P_OPEN.y + HEAD} width={geo.VIEW.w * K} height={geo.VIEW.h * K} viewBox={`${geo.VIEW.x} ${geo.VIEW.y} ${geo.VIEW.w} ${geo.VIEW.h}`} className="plant-ports">
            {portMarks(plantDraw.ports, px / K, plantDraw.hub)}
          </svg>}
          {pulse && <g key={pulse.seq} className="locate-pulse" aria-hidden="true">
            <circle cx={pulse.x} cy={pulse.y} r={pulse.r} className="lp-ring"/>
            <circle cx={pulse.x} cy={pulse.y} r={pulse.r} className="lp-wave"/>
            <text x={pulse.x} y={pulse.y - pulse.r - 10 * px} fontSize={Math.max(14 * px, 10)} className="lp-label">{pulse.label}</text>
          </g>}
          {loopLeaf && <rect className="scrim" x={-20000} y={-20000} width={60000} height={60000} data-scrim="1"/>}
          {loopLeaf && block(loopLeaf)}
        </>}
      </svg>
      {tfPick.length > 0 && <section className="panel tf-panel" ref={tfBox} aria-live="polite">
        <div className="pick-row">
          <h3>Transfer function <span className="tf-chip in">{nameOf(tfPick[0])}</span> → {tfPick[1] ? <span className="tf-chip out">{nameOf(tfPick[1])}</span> : <span className="muted small">ctrl-click a second flow (the output)</span>}</h3>
          <div className="segmented small-seg" role="group" aria-label="Loop">
            <button className={!tfClosed ? 'active' : ''} onClick={() => setTfClosed(false)}>open loop</button>
            <button className={tfClosed ? 'active' : ''} onClick={() => setTfClosed(true)}>closed loop (the rule's gains)</button>
          </div>
          <button className="ghost" onClick={() => setTfPick(p => p.length === 2 ? [p[1], p[0]] : p)} disabled={tfPick.length < 2}>Swap</button>
          <button className="ghost" onClick={() => setTfPick([])}>Clear</button>
        </div>
        {tfPick.length === 2 && <p className="muted note">An extra flow d is pushed into <b>{nameOf(tfPick[0])}</b>, and the response of <b>{nameOf(tfPick[1])}</b> per unit of d is computed. The model is linearised at the steady state by ngspice's AC analysis. {tfClosed ? 'Closed loop: the rule answers the inflation that d causes.' : 'Open loop: the policy rate is held fixed.'} {tf?.note}</p>}
        {tfError && <p className="notice bad">{tfError}</p>}
        {tfBusy && <p className="muted note">Linearising (the first time about 5 s)…</p>}
        {tf && !tfBusy && (tf.zero ? <p className="notice warn">The response is zero: in the linearised model no path leads from {nameOf(tf.input)} to {nameOf(tf.output)}{tf.closed ? '' : ' with the loop open'}.</p> : <>
          <div className="kpis">
            <div className="kpi"><span>Long-run gain (DC)</span><strong>{Number(tf.dc_gain.toPrecision(3))}</strong><small>response per unit of extra flow, at the slowest frequency</small></div>
            <div className="kpi"><span>Peak gain</span><strong>{Math.max(...tf.mag_db).toFixed(1)} <em>dB</em></strong><small>at a cycle of {cycTxt(tf.cycle_yr[tf.mag_db.indexOf(Math.max(...tf.mag_db))])}</small></div>
            <div className={`kpi verdict ${tf.verdict === 'unstable' ? 'bad' : 'good'}`}><span>Fitted model</span><strong>{tf.verdict === 'unstable' ? '✕ unstable poles' : '✓ ' + (tf.verdict === 'drift' ? 'stable, slow drift' : 'stable')}</strong>
              <small>{tf.fit ? `order ${tf.fit.order}, error ${tf.fit.rel_rms_pct.toFixed(2)} %` : ''}</small></div>
          </div>
          <div className="grid2">
            <Plot title="Magnitude" height={250} data={[{ type: 'scatter', mode: 'lines', name: 'gain', x: tf.w, y: tf.mag_db, customdata: tf.cycle_yr.map(cycTxt), line: { color: t.inflation, width: 2.2 }, hovertemplate: '%{y:.1f} dB<extra>cycle %{customdata}</extra>' }]}
              layout={{ xaxis: LOGX, yaxis: { title: { text: 'dB' } } }}/>
            <Plot title="Phase" height={250} data={[{ type: 'scatter', mode: 'lines', name: 'phase', x: tf.w, y: tf.phase_deg, customdata: tf.cycle_yr.map(cycTxt), line: { color: t.inflation, width: 2.2 }, hovertemplate: '%{y:.0f}°<extra>cycle %{customdata}</extra>' }]}
              layout={{ xaxis: LOGX, yaxis: { title: { text: 'degrees' } } }}/>
            {tf.step ? <Plot title="Step response (unit extra flow from t = 0)" height={250} data={[{ type: 'scatter', mode: 'lines', name: 'response', x: tf.step.years, y: tf.step.y, line: { color: t.inflation, width: 2.2 } }]}
              layout={{ xaxis: { title: { text: 'years' } }, yaxis: { title: { text: 'response' } } }} note="From the fitted rational model (small-signal)."/>
              : <p className="muted note">No step response: the fit is not accurate enough or has unstable poles.</p>}
            <Plot title="Poles and zeros of the fitted model" height={250}
              data={[{ type: 'scatter', mode: 'markers', name: 'poles', x: tf.poles.map(q => q.re), y: tf.poles.map(q => q.im), marker: { symbol: 'x', size: 10, color: t.inflation }, hovertemplate: 'Re %{x:.3f}, Im %{y:.2f} /yr<extra>pole</extra>' },
                { type: 'scatter', mode: 'markers', name: 'zeros', x: tf.zeros.map(q => q.re), y: tf.zeros.map(q => q.im), marker: { symbol: 'circle-open', size: 9, color: t.rate }, hovertemplate: 'Re %{x:.3f}, Im %{y:.2f} /yr<extra>zero</extra>' }]}
              layout={{ xaxis: { title: { text: 'Re (1/yr)' }, zeroline: true, range: [-30, 10] }, yaxis: { title: { text: 'Im (rad/yr)' }, range: [-80, 80] } }}/>
          </div>
        </>)}
      </section>}
      <p className="muted note legend-line"><b style={{ color: t.money }}>money</b> · <b style={{ color: t.goods }}>goods and labour services</b> · grey: return (ground)</p>

      {vars}
      {/* the dashboard: the current sources outside the plant boxes, which the plant imports */}
      <section className="dash">
        <h3>Imported variables <span className="muted small">· drawn outside the economy's boxes · click a tile for its chart</span></h3>
        {!vals && <p className="muted note">Values appear once a simulation has run.</p>}
        {groups.map(g => <div key={g} className="dash-group">
          <h4>{g}</h4>
          <div className="dash-grid">{imported.filter(d => d.group === g).map(d => {
            const ser = vals?.series[d.name], v = ser ? { start: at(ser, win[0]), end: at(ser, win[1]) } : undefined, isOpen = dashOpen === d.name;
            const head = <>
              <span className="dash-name">{pretty(d.ref)}</span>
              <span className="dash-val">{v ? fmt(v.end) : '–'}</span>
              <span className="dash-sub">{v ? `at ${yrTxt(win[1])} · ${yrTxt(win[0])}: ${fmt(v.start)}` : ' '}{d.readers.length ? ` · read by ${d.readers.length}` : ''}</span>
            </>;
            if (!isOpen) return <button key={d.name} className="dash-tile" onClick={() => setDashOpen(d.name)} title={d.expr} aria-expanded={false}>{head}</button>;
            const w = ser && vals ? inWin(vals.years, ser) : undefined;
            return <div key={d.name} className="dash-tile open" role="region" aria-label={pretty(d.ref)}>
              <div className="dash-open-head">
                <div className="dash-open-title">{head}</div>
                <button className="pin-close" onClick={() => setDashOpen(undefined)} aria-label={`Close ${pretty(d.ref)}`} title="Close">×</button>
              </div>
              <pre className="expr">{d.expr || '—'}</pre>
              {d.readers.length > 0 && <p className="small">Read by: {d.readers.map(r => `${r.ref}${r.sector ? ` (${blockOfDrawing(r.sector)})` : ''}`).join(', ')}</p>}
              {w ? <Chart xSuffix={ySuf} title={pretty(d.ref)} unit="value" height={200} markers={nowMark} now={nowAt} lines={[{ name: pretty(d.ref), x: w.x, y: w.y, color: t.inflation }]}/>
                : <p className="muted note">The chart appears once a simulation has run.</p>}
            </div>;
          })}</div>
        </div>)}
      </section>

      {sel && <aside className="panel elinfo floating" style={cardPos(selAt)}>
        <div className="card-tools">
          <button className="pin-btn" onClick={pinNow} aria-label="Pin this card" title="Pin: keep this card open (then click something else for another)">📌</button>
          <button className="pin-close" onClick={() => setSel(undefined)} aria-label="Hide details" title="Hide details">×</button>
        </div>
        {detail(sel, trace, traceBusy, setSel)}
      </aside>}
      {pins.map(q => <aside key={q.key} className="panel elinfo floating pinned" style={cardPos(q.at, true)}>
        <div className="card-tools drag" onPointerDown={e => { if (!(e.target as Element).closest('button')) dragPin(q.key, e); }} title="Drag to move">
          <span className="small muted">pinned</span>
          <button className="pin-close" onClick={() => setPins(ps => ps.filter(o => o.key !== q.key))} aria-label="Close pinned card" title="Close">×</button>
        </div>
        {detail(q.sel, q.trace, q.busy, x => x ? setPins(ps => ps.map(o => o.key === q.key ? { ...o, sel: x } : o)) : setPins(ps => ps.filter(o => o.key !== q.key)))}
      </aside>)}
      {shockTip && shockShape && <div className="shock-tip" style={{ left: shockTip[0] + 16, top: shockTip[1] + 16 }} role="tooltip">
        <b>{ro ? 'Shaped disturbances (fitted windows, 2006–2025)' : 'Shocks loaded'}</b>
        {shockShape.shocks.map((x, k) => { const lo = Math.min(0, ...x.values), hi = Math.max(0, ...x.values), span = hi - lo || 1, n = x.values.length;
          const pts = x.values.map((v, i) => `${(i / (n - 1)) * 200},${40 - ((v - lo) / span) * 36 - 2}`).join(' '), z = 40 - ((0 - lo) / span) * 36 - 2;
          return <div key={x.id} className="st-row"><span>{x.name}</span>
            <svg width={200} height={40} viewBox="0 0 200 40"><line x1={0} x2={200} y1={z} y2={z} className="st-zero"/><polyline points={pts} style={{ stroke: t.sectors[k % t.sectors.length] }} className="st-line"/></svg>
            <small>{(Math.abs(hi) >= Math.abs(lo) ? hi : lo).toFixed(ro ? 3 : 2)} {ro ? '' : ['rp', 'rpf', 'gz', 'pio', 'rf', 'mpr', 'md'].includes(x.id) ? 'pp' : '%'}</small></div>; })}
        <small className="muted">{ro ? 'Deterministic windows, timing and sign from the narrative; click for the shapes' : `x(t) over the run (${(shockShape.years[shockShape.years.length - 1]).toFixed(0)} yr); edit them in the Shocks tab`}</small>
      </div>}
    </div>
  </div>;
}
