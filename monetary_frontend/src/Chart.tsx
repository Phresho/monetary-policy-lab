import { useEffect, useRef, useState } from 'react';
import { axis, baseLayout, download, toCsv, useStable, useTheme, valueAt, withAlpha, usePlotResize } from './viz';

// tag: the short text of the line's end label (defaults to the name)
export interface Line { tag?: string; name: string; x: number[]; y: number[]; color: string; dash?: string; width?: number; fill?: string; fillcolor?: string; hidden?: boolean }
export interface Marker { x: number; label: string }

const short = (s: string) => s.length > 24 ? s.slice(0, 23) + '…' : s;

// Direct labels at the right end of each line (<= 4 series), pushed apart so they do not overlap.
function endLabels(lines: Line[], height: number, yRange?: number[]) {
  const vis = lines.filter(l => !l.hidden && l.y.length);
  if (vis.length < 2 || vis.length > 4) return [];
  const ys = vis.flatMap(l => l.y.filter(Number.isFinite));
  const lo = yRange ? yRange[0] : Math.min(...ys), hi = yRange ? yRange[1] : Math.max(...ys), span = (hi - lo) || 1;
  const perPx = span * 1.1 / Math.max(height - 70, 60);
  const items = vis.map(l => ({ l, y: l.y[l.y.length - 1], x: l.x[l.x.length - 1] })).filter(i => Number.isFinite(i.y)).sort((a, b) => b.y - a.y);
  const gap = 15 * perPx;
  for (let i = 1; i < items.length; i++) if (items[i - 1].y - items[i].y < gap) items[i].y = items[i - 1].y - gap;
  return items.map(i => ({ ...i, shift: (i.y - i.l.y[i.l.y.length - 1]) / perPx }));
}

// The value of a line at x, linear between its samples (null outside it).
function interp(l: Line, x: number): number | null {
  const n = l.x.length;
  if (!n || x < l.x[0] - 1e-9 || x > l.x[n - 1] + 1e-9) return null;
  let i = l.x.findIndex(v => v >= x);
  if (i <= 0) return l.y[Math.max(0, i)];
  const f = (x - l.x[i - 1]) / ((l.x[i] - l.x[i - 1]) || 1);
  return l.y[i - 1] + f * (l.y[i] - l.y[i - 1]);
}

// Replay: the whole line in grey (the run still ahead), the part up to `now` in its colour, a dot at the moment.
// The grey line carries the hover, so values ahead of the time bar can still be read.
function replayTraces(l: Line, now: number, t: { muted: string }, hoverFormat: string, many: boolean) {
  const k = l.x.findIndex(v => v > now + 1e-9), cut = k < 0 ? l.x.length : k;
  const yNow = interp(l, now);
  const px = l.x.slice(0, cut), py = l.y.slice(0, cut);
  if (yNow != null && (!px.length || px[px.length - 1] < now - 1e-9)) { px.push(now); py.push(yNow); }
  const w = l.width ?? 2;
  return [
    { type: 'scatter', mode: 'lines', name: l.name, x: l.x, y: l.y, showlegend: false, line: { color: withAlpha(t.muted, 0.45), width: Math.max(1.2, w * 0.75), dash: l.dash ?? 'solid' },
      hovertemplate: `%{y:${hoverFormat}}<extra>${l.name}</extra>` },
    { type: 'scatter', mode: 'lines', name: l.name, x: px, y: py, showlegend: many, fill: l.fill, fillcolor: l.fillcolor, hoverinfo: 'skip',
      line: { color: l.color, dash: l.dash ?? 'solid', width: w } },
    ...(yNow == null ? [] : [{ type: 'scatter', mode: 'markers', x: [now, now], y: [yNow, yNow], showlegend: false, hoverinfo: 'skip',
      marker: { color: [withAlpha(l.color, 0.22), l.color], size: [w * 8, w * 3.2], line: { width: 0 } } }]),
  ];
}

// The value at the moment on the y axis: a dotted guide from the axis to the dot, and the value in a tag on the axis
// in the line's colour, so the moving point reads as (time, value). Only the emphasised lines (the widest) get one.
function replayValueMarks(lines: Line[], now: number, hoverFormat: string, x0: number | undefined) {
  const w = Math.max(...lines.map(l => l.width ?? 2));
  const digits = /\.(\d+)f/.exec(hoverFormat)?.[1];
  const fmt = (v: number) => digits ? v.toFixed(+digits) : v.toPrecision(4);
  const marks = lines.filter(l => (l.width ?? 2) === w).map(l => ({ l, y: interp(l, now) })).filter((m): m is { l: Line; y: number } => m.y != null);
  return {
    shapes: marks.map(m => ({ type: 'line', x0: x0 ?? now, x1: now, y0: m.y, y1: m.y, layer: 'below', line: { color: withAlpha(m.l.color, 0.7), width: 1, dash: 'dot' } })),
    annotations: marks.map(m => ({ xref: 'paper', x: 0, y: m.y, xanchor: 'right', text: fmt(m.y), showarrow: false, bgcolor: m.l.color, borderpad: 2,
      font: { size: 11, color: '#ffffff' } })),
  };
}

function xExtent(lines: Line[]) {
  const xs = lines.filter(l => !l.hidden && l.x.length).flatMap(l => [l.x[0], l.x[l.x.length - 1]]);
  return xs.length ? [Math.min(...xs), Math.max(...xs)] : undefined;
}

// now: the moment of a replay (the circuit map's time bar): the run is drawn grey and fills in colour up to it.
export function Chart({ title, unit, lines: linesIn, markers: markersIn = [], height = 280, xName = 'year', xSuffix = ' yr', note, shapes: shapesIn = [], annotations: annotationsIn = [], compact = false, hoverFormat = '.3f', yRange: yRangeIn, now }:
  { title: string; unit: string; lines: Line[]; markers?: Marker[]; height?: number; xName?: string; xSuffix?: string; note?: string;
    shapes?: object[]; annotations?: object[]; compact?: boolean; hoverFormat?: string; yRange?: number[]; now?: number }) {
  const box = useRef<HTMLDivElement>(null);
  usePlotResize(box);
  const t = useTheme();
  const [table, setTable] = useState(false);
  const lines = useStable(linesIn), markers = useStable(markersIn), shapes = useStable(shapesIn), annotations = useStable(annotationsIn), yRange = useStable(yRangeIn);
  useEffect(() => {
    let live = true;
    const node = box.current;
    void import('plotly.js-dist-min').then(({ default: Plotly }) => {
      if (!live || !node) return;
      const labels = endLabels(lines, height, yRange);
      const many = lines.filter(l => !l.hidden).length >= 2;
      const shown = lines.filter(l => !l.hidden);
      // replay only while the moment is inside the line (at the end of the run the chart is simply in colour)
      const replay = now != null && shown.some(l => l.x.length && now < l.x[l.x.length - 1] - 1e-9);
      const vm = replay ? replayValueMarks(shown, now!, hoverFormat, xExtent(lines)?.[0]) : { shapes: [], annotations: [] };
      void Plotly.react(node, replay ? shown.flatMap(l => replayTraces(l, now!, t, hoverFormat, many)) : shown.map(l => ({
        type: 'scatter', mode: 'lines', name: l.name, x: l.x, y: l.y, fill: l.fill, fillcolor: l.fillcolor,
        line: { color: l.color, dash: l.dash ?? 'solid', width: l.width ?? 2 },
        hovertemplate: `%{y:${hoverFormat}}<extra>${l.name}</extra>`,
      })), {
        ...baseLayout(t, height), showlegend: many && !compact, hovermode: 'x unified',
        margin: { l: 56, r: labels.length ? Math.min(170, 14 + 6.3 * Math.max(...labels.map(i => short(i.l.tag ?? i.l.name).length))) : 14, t: many && !compact ? 30 : 8, b: compact ? 24 : 34 },
        // fixed to the data: Plotly would otherwise widen the axis to make room for the end labels
        xaxis: axis(t, { ticksuffix: xSuffix, zeroline: false, range: xExtent(lines), showspikes: true, spikemode: 'across', spikethickness: 1, spikecolor: t.muted, spikedash: 'solid' }),
        yaxis: axis(t, { title: { text: unit, font: { color: t.ink2 } }, ...(yRange ? { range: yRange, autorange: false } : {}) }),
        shapes: [...shapes, ...vm.shapes, ...markers.map(m => ({ type: 'line', x0: m.x, x1: m.x, yref: 'paper', y0: 0, y1: 1, line: { color: t.muted, width: 1, dash: 'dot' } }))],
        annotations: [
          ...annotations,
          ...vm.annotations,
          ...markers.filter(() => !compact).map(m => ({ x: m.x, yref: 'paper', y: 1, text: m.label, showarrow: false, xanchor: 'left', yanchor: 'top', font: { size: 11, color: t.ink2 } })),
          ...labels.map(i => ({ x: i.x, y: i.l.y[i.l.y.length - 1], yshift: i.shift, text: short(i.l.tag ?? i.l.name), showarrow: false, xanchor: 'left', xshift: 6, font: { size: 11, color: t.ink2 } })),
        ],
      }, { displayModeBar: false, responsive: true });
    });
    return () => { live = false; };
  }, [lines, unit, height, markers, t, xSuffix, shapes, annotations, compact, hoverFormat, yRange, now]);
  return <figure className="chart">
    <figcaption className={compact ? 'compact' : undefined}><span>{title}</span><span className="chart-tools">
      <button className="link-btn" onClick={() => setTable(v => !v)} aria-pressed={table}>{table ? 'Chart' : 'Table'}</button>
      <button className="link-btn" onClick={() => download(`${title.replace(/[^\w]+/g, '_')}.csv`, toCsv(xName, lines.filter(l => !l.hidden)))}>CSV</button>
    </span></figcaption>
    {note && <p className="muted note">{note}</p>}
    <div ref={box} style={{ minHeight: height, display: table ? 'none' : undefined }} aria-label={title}/>
    {table && <DataTable xName={xName} lines={lines.filter(l => !l.hidden)} unit={unit}/>}
  </figure>;
}

// Table view of a chart: about 40 evenly spaced rows (the CSV has every point).
export function DataTable({ xName, lines, unit }: { xName: string; lines: { name: string; x: number[]; y: number[] }[]; unit: string }) {
  const xs = lines[0]?.x ?? [];
  const k = Math.max(1, Math.ceil(xs.length / 40));
  const idx = xs.map((_, i) => i).filter(i => i % k === 0 || i === xs.length - 1);
  const f = (v: number | null) => v == null || !isFinite(v) ? '–' : Math.abs(v) >= 100 ? v.toFixed(1) : v.toFixed(3);
  return <div className="table-wrap"><table className="data">
    <caption className="muted small">{unit}; every {k > 1 ? `${k}th` : ''} point, CSV for all</caption>
    <thead><tr><th>{xName}</th>{lines.map(l => <th key={l.name}>{l.name}</th>)}</tr></thead>
    <tbody>{idx.map(i => <tr key={i}><td>{f(xs[i])}</td>{lines.map(l => <td key={l.name}>{f(valueAt(l, xs[i], i))}</td>)}</tr>)}</tbody>
  </table></div>;
}
