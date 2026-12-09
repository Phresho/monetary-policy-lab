export interface Scenario {
  name: string; closed: boolean; steady_start: boolean;
  kp: number; ki: number; kd: number; derivative: 'filtered' | 'netlist'; tau_d: number;
  r_star: number; target_pct: number; t_start: number;
  rate_pct: number; step_pct: number; step_time: number;
  // closed loop: the rate moves only at meetings (every meeting_weeks), one step of meeting_step_bp toward the rule
  meetings: boolean; meeting_weeks: number; meeting_step_bp: number; meeting_max_steps: number;
  // financial crisis (2008): a write-off of bank net worth (% of its start value) at crisis_time over crisis_width (time units)
  crisis: boolean; crisis_loss_pct: number; crisis_time: number; crisis_width: number;
  constants?: Record<string, number>;   // changeable model variables {ref: value in model units}
  // economic shocks (NAWM-II catalogue): innovation windows, persistence vintage, edge smoothing (time units)
  shocks?: ShockWindow[]; shock_vintage?: 'wp2200' | 'v1.5'; shock_smooth?: number;
}
// One innovation window: total size in the shock's unit (sigma, % or pp), from start over length (time units).
export interface ShockWindow { shock: string; size: number; start: number; length: number; note?: string }
export interface ShockInfo {
  id: string | null; number: number; name: string; group: string; rho: number | null; rho_text?: string; rho_wp2200?: number | null; rho_v15?: number | null;
  sigma?: number | null; unit?: 'sigma' | '%' | 'pp'; per_unit?: number; kind?: 'ar' | 'iid'; tau?: number | null; half_life_q?: number | null;
  assumed_rho?: boolean; port: string | null; how: string; node?: string;
}
export interface ShockTarget { key: string; label: string; value: number; unit: string; source: string }
export interface ShockCatalogue { catalogue: ShockInfo[]; gfc2008: ShockWindow[]; gfc_t0: number; targets: ShockTarget[] }
export interface Series { label: string; unit: string; values: number[] }
export interface Metrics { inflation_rmse_pts: number; inflation_max_dev_pts: number; inflation_end_pct: number; rate_min_pct: number; rate_max_pct: number; gdp_growth_pct_per_year: number }
export interface Run { scenario: Scenario; years: number[]; series: Record<string, Series>; seconds: number; metrics: Metrics }
// A run in the library: an id, a name the user can change.
export interface SavedRun extends Run { id: number; label: string }
export interface Catalogue {
  defaults: Scenario; netlist: Record<string, number>; series: { key: string; label: string; unit: string }[];
  time: { units_per_year: number; t_stop: number }; solver: string | null; phi_target: number | null;
  constants: ConstantVar[];
}
// A source with a fixed number in the netlist (flat over a run); min, max and the shown value are in display units (value x scale).
export interface ConstantVar { name: string; ref: string; label: string; info: string; unit: string; scale: number; min: number; max: number; value: number; flow: boolean; param?: boolean }

export function autoLabel(id: number, s: Scenario): string {
  const policy = s.closed ? `rule Kp ${s.kp} · Ki ${s.ki} · Kd ${s.kd}${s.meetings ? ` · meetings ${s.meeting_weeks} wk / ${s.meeting_step_bp}–${s.meeting_step_bp * s.meeting_max_steps} bp` : ''}` : s.step_pct === 0 ? `fixed rate ${s.rate_pct}%` : `rate ${s.rate_pct}% ${s.step_pct >= 0 ? '+' : ''}${s.step_pct} pt`;
  return `#${id} ` + policy + (s.crisis ? ` · 2008 crisis −${s.crisis_loss_pct}% NW` : '') + (s.shocks?.length ? ` · ${s.shocks.length} shock window${s.shocks.length > 1 ? 's' : ''}` : '');
}
