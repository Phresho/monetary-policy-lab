"""A scenario: the inputs the app exposes, how they become a run netlist, and the series that come back."""
from __future__ import annotations
from functools import lru_cache
import json
import re
import time
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import netlist as nl, ngspice as ng, shocks as sh, steady

UNITS_PER_YEAR = 120.0   # 120 time units = 1 year (30 = one NAWM-II quarter); money 1 = EUR 100 bn, P_d(0) = 1 (model notes, 7 Dec 2026)
T_STOP = 1600.0          # default run length (13.3 years); a scenario can run longer (t_stop, up to 30 years)
T_MAX = 3600.0
POINTS = 1601            # output grid of a default run: one point per time unit

_P = ng.parse_params(nl.read_model())
DEFAULTS = {"kp": _P["kp"], "ki": _P["ki"], "kd": _P["kd"], "r_star": _P["r_star"], "t_start": _P["t_start"]}
# The app starts from Ki = 0.01 instead of the netlist's 0.44. In the 10 Dec 2026 model (sticky prices) Ki 0.01 gives a
# phase margin of about 44 degrees, Ms 2.2; Ki 0.02 only 8 degrees, Ms 8; Ki 0.025-0.1 is unstable; the netlist's 0.44
# holds a 4-point inflation cycle at the integral limit. Kp and Kd hardly matter. Earlier: in the 7 Dec 2026 model
# (steady state, Kp 0.06, Kd 1.5) Ki 0.02 gives a phase margin of about 25 degrees and Ms 2.6; Ki 0.04 (the start value
# for the 11 Nov model) only 18 degrees, Ms 3.3, from Ki 0.05 the margins are gone. Kp 0.3, Ki 0.017 reaches 35 degrees,
# Ms 1.85. All of these stay bounded in time-domain runs. The netlist values stay the slider hints.
START_KI = 0.01
PHI_TARGET = _P.get("phi_target")   # target bank leverage, a reference line in the balance-sheet panel

# Changeable model variables: behavioural sources whose value is a fixed number (I=0.08), so flat over the run. The
# page shows them in their own panel; a scenario can set any of them (model units). Found in the netlist, so a new
# constant source shows up by itself; the ones below get a name, an explanation, a display unit and slider bounds
# (display units). The inflation target has its own slider (target_pct) and is left out here.
CONST_INFO = {
    "R_for": ("Foreign interest rate R_for", "Interest earned on foreign assets, and the pull toward foreign bonds against R and the long yield.", "%", 100, (-2.0, 15.0)),
    "APP": ("Asset purchases (APP)", "Long-term bonds the central bank holds (money units, 1 = EUR 100 bn); they leave the banks' bond book (B_L_bank).", "x EUR 100 bn", 1, (0.0, 40.0)),
}
# Tax rates and other .param values of the netlist, changeable in the same panel.
PARAM_INFO = {
    "tau_C": ("Consumption tax rate τ_C", "Tax on household consumption (VAT): τ_C × consumption L_cons goes to the fiscal authority.", "%", 100, (0.0, 50.0)),
    "tau_N": ("Labour income tax rate τ_N", "Tax on the households' labour income: τ_N × Income.", "%", 100, (0.0, 60.0)),
    "tau_Wh": ("Employee social contributions τ_Wh", "Social security paid by households on their labour income: τ_Wh × Income.", "%", 100, (0.0, 50.0)),
    "tau_K": ("Capital income tax rate τ_K", "Tax on the households' capital income: τ_K × R_Capital_Income.", "%", 100, (0.0, 60.0)),
    "tau_Wf": ("Employer social contributions τ_Wf", "Paid by firms on the wage bill (Social_contributions); it also lowers the labour demand B_mpl.", "%", 100, (0.0, 50.0)),
    "theta_T": ("Transfers share θ_T", "Share of taxes and social contributions paid back to households as transfers (B§Transfers).", "%", 100, (0.0, 100.0)),
    "sig_C": ("Consumption rate sensitivity σ_C", "C_star = C_tgt × trend × (1 − σ_C (R_Savings − Rs_ss)): how far planned consumption spending moves per point of the savings rate. With prices set by spending over goods, this is also how hard the price level reacts to a rate change.", "", 1, (0.0, 5.0)),
    "k_C": ("Consumption adjustment k_C", "Consumption_decision = k_C (L_cons − C_star): how fast consumption spending follows its plan (k_C ≥ 10 was unstable).", "", 1, (0.01, 2.0)),
    "tau_W": ("Wage adjustment time τ_W", "Time constant of the nominal wage toward its target W_target (time units; 120 = 1 year).", "time units", 1, (30.0, 1200.0)),
    "xi_H": ("Price stickiness ξ_H", "Calvo probability that a price is not reset in a quarter (NAWM-II 0.82): the price level moves toward P_target with time constant τ_P = −30 / ln ξ_H.", "", 1, (0.3, 0.97)),
    "chi_H": ("Price indexation χ_H", "Share of price changes indexed to past (filtered) inflation; the rest to the objective π̄ (NAWM-II 0.23).", "", 1, (0.0, 1.0)),
    "chi_W": ("Wage indexation χ_W", "Share of wage changes indexed to past inflation; the rest to the objective π̄.", "", 1, (0.0, 1.0)),
    "tau_ret": ("Retail rate adjustment time τ_ret", "Time constant of the retail lending rate toward its target (time units; 120 = 1 year).", "time units", 1, (10.0, 600.0)),
    "tau_I": ("Investment adjustment time τ_I", "Sets the investment inertia L_I and its damping gam_Q (time units).", "time units", 1, (60.0, 1200.0)),
    "X_g": ("Trade volume X_g", "Goods exported and goods imported per time unit (both read X_g; 16 % of GDP at the start).", "goods/time unit", 1, (0.0, 0.5)),
}
_CONST_RE = re.compile(r"^B§(\w+)\s+(\S+)\s+(\S+)\s+I\s*=\s*([-+]?[0-9.]+(?:[eE][-+]?\d+)?)\s*$")


def _constants() -> dict[str, dict]:
    out = {}
    for line in nl.read_model():
        m = _CONST_RE.match(line.strip())
        if not m or m.group(1) == "Target_CPI":
            continue
        ref, value = m.group(1), float(m.group(4))
        label, info, unit, scale, bounds = CONST_INFO.get(ref, (ref, "A fixed value in the netlist.", "", 1,
                                                             (min(0.0, 2 * value), max(1.0, 2 * abs(value)))))
        out[ref] = {"name": f"B§{ref}", "ref": ref, "label": label, "info": info, "unit": unit, "scale": scale,
                    "min": bounds[0], "max": bounds[1], "value": value, "flow": m.group(2) != "0" or m.group(3) != "0"}
    params = ng.parse_params(nl.read_model())
    for ref, (label, info, unit, scale, bounds) in PARAM_INFO.items():
        if ref.lower() in params:
            out[ref] = {"name": ref, "ref": ref, "label": label, "info": info, "unit": unit, "scale": scale,
                        "min": bounds[0], "max": bounds[1], "value": float(params[ref.lower()]), "flow": False, "param": True}
    return out


CONSTANTS = _constants()


class ShockWindow(BaseModel):
    """One innovation window of an economic shock (shocks.py): total size in the shock's unit (NAWM-II sigmas, or % /
    pp for the foreign shocks), spread over `length` time units from `start`. A negative size reverses the shock."""
    model_config = ConfigDict(extra="ignore")
    shock: str = Field(max_length=10)
    size: float = Field(ge=-200, le=200)   # % for oil and foreign prices (oil doubled in 2021-22)
    start: float = Field(ge=0, le=T_MAX)
    length: float = Field(30.0, ge=1, le=1200)

    @field_validator("shock")
    @classmethod
    def _known(cls, v: str) -> str:
        if v not in sh.SHOCKS:
            raise ValueError(f"{v} is not a shock with a port (see /api/shocks)")
        return v


class Scenario(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field("New scenario", max_length=80)
    closed: bool = False                    # False: the exogenous rate path below; True: the policy rule sets the rate
    steady_start: bool = True               # False: the netlist's own start (.ic lines and start-up guards)
    t_stop: float = Field(T_STOP, ge=240, le=T_MAX)   # run length, time units (120 = 1 year)
    # Policy rule B_PI (closed loop)
    kp: float = Field(DEFAULTS["kp"], ge=0, le=5)
    ki: float = Field(START_KI, ge=0, le=5)
    kd: float = Field(DEFAULTS["kd"], ge=0, le=20)
    derivative: Literal["filtered", "netlist"] = "filtered"
    tau_d: float = Field(1.0, ge=0.1, le=50)          # derivative filter, time units
    r_star: float = Field(DEFAULTS["r_star"] * 100, ge=-1, le=8)     # neutral rate, %
    target_pct: float = Field(round(_P["pi_bar"] * 100, 6), ge=0, le=6)   # inflation target, % (netlist: pi_bar)
    t_start: float = Field(DEFAULTS["t_start"], ge=0, le=1500)       # integral and derivative terms start, time units
    # Exogenous rate path (open loop): base rate, then a step
    rate_pct: float = Field(nl.R_PRE * 100, ge=-1, le=10)
    step_pct: float = Field(-0.5, ge=-5, le=5)
    step_time: float = Field(400.0, ge=0, le=T_MAX)
    # Rate decisions at meetings (closed loop): the policy rate moves only at a meeting, every meeting_weeks, and then by
    # a whole number of steps of meeting_step_bp toward the smoothed rule V(n_rate): the gap rounded to steps (no move
    # when it is under half a step), at most meeting_max_steps (25 bp x 3 = 75 bp, as the ECB's largest moves in 2022).
    # Without meetings the rate follows V(n_rate) continuously.
    meetings: bool = False
    meeting_weeks: float = Field(6.0, ge=1, le=26)
    meeting_step_bp: float = Field(25.0, ge=5, le=100)
    meeting_max_steps: int = Field(3, ge=1, le=8)
    # Financial crisis (2008): a write-off of bank capital. Bank net worth B_NW loses crisis_loss_pct % of its start
    # value NW0 over about crisis_width time units around crisis_time (a smooth step); banks then rebuild it from
    # retained profit. Lower net worth raises leverage, so the wholesale spread rises and the incentive to borrow
    # falls (Phi_target / Leverage)^n_lev: fewer loans, less investment, a smaller capital stock and less output.
    crisis: bool = False
    crisis_loss_pct: float = Field(40.0, ge=0, le=80)
    crisis_time: float = Field(400.0, ge=0, le=T_MAX)
    crisis_width: float = Field(30.0, ge=1, le=240)
    # Changeable model variables {ref: value in model units}; missing ones keep the netlist's value
    constants: dict[str, float] = Field(default_factory=dict)
    # Economic shocks (NAWM-II catalogue, shocks.py): innovation windows, the persistence vintage, edge smoothing
    shocks: list[ShockWindow] = Field(default_factory=list, max_length=40)
    shock_vintage: Literal["wp2200", "v1.5"] = "wp2200"
    shock_smooth: float = Field(5.0, ge=1, le=30)    # w of the tanh edges, time units
    # persistence per shock: tau -> tau x factor (fit.py moves NAWM-II's rho a little); missing ids keep the catalogue's
    shock_tau: dict[str, float] = Field(default_factory=dict)
    # Validation (validation.py): "data" makes the rate follow the 3-month Euribor from 2006Q1 (t = validation.RUN_IN) on,
    # after the rule in the run-in; needs the closed loop. "ecb": open loop, the rate is the ECB's steering rate over the
    # whole run (2001-2005 in the run-in, 2006-2025 after it); needs the open loop. "rule": the rule (or the open-loop
    # path) as above.
    rate_source: Literal["rule", "data", "ecb"] = "rule"

    @field_validator("constants")
    @classmethod
    def _known_constants(cls, v: dict[str, float]) -> dict[str, float]:
        for k, x in v.items():
            if k not in CONSTANTS:
                raise ValueError(f"{k} is not a changeable model variable")
            c = CONSTANTS[k]
            if not (np.isfinite(x) and c["min"] / c["scale"] - 1e-12 <= x <= c["max"] / c["scale"] + 1e-12):
                raise ValueError(f"{k}: {x} is outside {c['min']}..{c['max']} {c['unit']}")
        # sorted and without the netlist's own values, so equal scenarios share one cache key
        return {k: float(v[k]) for k in sorted(v) if abs(v[k] - CONSTANTS[k]["value"]) > 1e-15}


TARGET_OLD = "B§Target_CPI 0 0 I=pi_bar"
NW_OLD = "B_NW 0 0 I=NW0+idt("   # the start of the line; the idt() start value is solved (steady.py)


MEET_W, MEET_TAU = 1.0, 0.1   # decision window (time units) and the settling time of the sample-and-holds in it


def add_meetings(lines: list[str], weeks: float, step_bp: float, r_start: float, max_steps: int = 1) -> None:
    """Closed loop: the policy rate as a staircase decided at meetings, every `weeks` weeks (120 time units = 1 year).
    In the last 3 time units before a meeting the gap between the smoothed rule V(n_rate) and the rate is sampled and
    held (Meet_gap), and so is the current level on the step grid (Meet_lvl); in the last unit the cumulative change
    R_cum moves to that level plus the gap in whole steps (Meet_dir: the gap rounded to steps, so no move when it is
    under half a step, limited to +-max_steps). B§R is the start rate plus R_cum snapped to the grid, so it jumps by
    whole steps at the meeting
    and small integration errors cannot add up. Before the first meeting the rate is r_start (see rest_rate).
    The decision reads the smoothed rule, not its raw output V(n_pi): each step gives a short spike in inflation
    (120 d ln P/dt), and the raw rule answers it at the next meeting with a step back, a limit cycle (inflation
    -28 .. +33 % in a test run, 26 Nov 2026). Smoothing over R15 C8 (207 time units) filters those spikes."""
    i = nl._index(lines, "B§R 0 0 ")
    steady_start = "time<t_start" not in lines[i]
    on = "1" if steady_start else "(time>t_start)"
    snap = "dR_meet*floor(I(R_cum)/dR_meet+0.5)"
    lines[i] = f"B§R 0 0 I=R_m0+{snap}"
    lines[i + 1:i + 1] = [
        "B§Meet_phase 0 0 I=time-T_meet*floor(time/T_meet)",
        f"B§Meet_sample 0 0 I=(I(Meet_phase)>T_meet-3*w_meet)*(I(Meet_phase)<T_meet-w_meet)*{on}",
        f"B§Meet_move 0 0 I=(I(Meet_phase)>T_meet-w_meet)*{on}",
        "B§Meet_gap 0 0 I=idt(I(Meet_sample)*(V(n_rate)-I(R)-I(Meet_gap))/tau_meet)",
        f"B§Meet_lvl 0 0 I=idt(I(Meet_sample)*({snap}-I(Meet_lvl))/tau_meet)",
        "B§Meet_dir 0 0 I=limit(floor(I(Meet_gap)/dR_meet+0.5),-n_meet,n_meet)",
        "B§R_cum 0 0 I=idt(I(Meet_move)*(I(Meet_lvl)+dR_meet*I(Meet_dir)-I(R_cum))/tau_meet)",
    ]
    j = next(k for k, l in enumerate(lines) if l.lower().startswith(".param") and "kp=" in l.lower())
    lines.insert(j + 1, f".param T_meet={weeks / 52 * UNITS_PER_YEAR:.10g} w_meet={MEET_W:g} tau_meet={MEET_TAU:g} "
                        f"dR_meet={step_bp / 1e4:.10g} n_meet={max_steps:d} R_m0={r_start:.10g}")


def rest_rate(s: Scenario) -> float:
    """The start rate of a meeting run: the continuous rule's rate at the start (V(n_rate) at the steady state; the
    netlist's 0.039 without a steady start), rounded to the step grid, so the staircase starts where the continuous
    rule does and stays on a grid of whole steps (25 bp: 2.50, 2.75, ...)."""
    step = s.meeting_step_bp / 1e4
    if not s.steady_start:
        return round(nl.R_PRE / step) * step
    lines = build(s.model_copy(update={"meetings": False, "crisis": False, "name": ""}))
    st = _steady(json.dumps(lines))
    vec, _ = steady._op(lines, st.ic_signals, st.override)
    return round(float(np.ravel(vec["n_rate"])[0]) / step) * step


def add_crisis(lines: list[str], loss: float, t_c: float, width: float) -> None:
    """The 2008 scenario: B§Crisis, a smooth step 0 -> 1 at t_c (tanh over width / 2 each side), and in B_NW a write-off
    of `loss` x NW0 that follows it. The loss sits outside the idt(), so the integrator (and the steady-state start
    value solved for it) is unchanged: before the crisis the run is the baseline. After it, profit minus dividends
    rebuilds the net worth from the lower level."""
    i = nl._index(lines, "B_NW ")
    if not lines[i].startswith(NW_OLD):
        raise ValueError(f"B_NW changed in the model: {lines[i]!r}")
    lines[i] += "-crisis_loss*NW0*I(Crisis)"
    lines.insert(i + 1, "B§Crisis 0 0 I=0.5*(1+tanh((time-t_crisis)/(w_crisis/2)))")
    j = next(k for k, l in enumerate(lines) if l.lower().startswith(".param") and "nw0=" in l.lower())
    lines.insert(j + 1, f".param crisis_loss={loss:.10g} t_crisis={t_c:.10g} w_crisis={width:.10g}")


def build(s: Scenario) -> list[str]:
    policy = nl.Policy(closed=s.closed, kp=s.kp, ki=s.ki, kd=s.kd,
                       derivative=s.derivative if s.closed else "netlist", tau_d=s.tau_d)
    lines = nl.build(policy, steady_start=s.steady_start)
    nl.split_rule(lines)   # P, I and D as their own sources: each part's share of the control effort is a trace
    nl.set_param(lines, "R_star", s.r_star / 100)
    nl.set_param(lines, "t_start", s.t_start)
    nl._replace(lines, TARGET_OLD, f"B§Target_CPI 0 0 I={s.target_pct / 100:.8g}")
    if not s.closed:
        i = nl._index(lines, "B§R 0 0 ")
        lines[i] = f"B§R 0 0 I =if(time<{s.step_time:g}, {s.rate_pct / 100:.8g}, {(s.rate_pct + s.step_pct) / 100:.8g})"
    if s.closed and s.meetings:
        add_meetings(lines, s.meeting_weeks, s.meeting_step_bp, rest_rate(s), s.meeting_max_steps)
    if s.crisis:
        add_crisis(lines, s.crisis_loss_pct / 100, s.crisis_time, s.crisis_width)
    for ref, value in s.constants.items():
        if CONSTANTS[ref].get("param"):
            nl.set_param(lines, ref, value)
        else:
            nl.set_constant(lines, ref, value)
    if s.rate_source == "data":
        if not s.closed or s.meetings:
            raise ValueError("rate_source 'data' needs the closed loop without meetings")
        from . import validation
        validation.set_data_rate(lines)
    if s.rate_source == "ecb":
        if s.closed:
            raise ValueError("rate_source 'ecb' is the open loop: set closed to false")
        from . import validation
        validation.set_ecb_rate(lines)
    sh.apply(lines, s.shocks, s.shock_vintage, s.shock_smooth, s.shock_tau)   # last: the ports read the final lines (B§R, R_for)
    if s.t_stop != T_STOP:
        set_tstop(lines, s.t_stop)
    return lines


def set_tstop(lines: list[str], t_stop: float) -> None:
    """The run length: tstop of the netlist's '.tran 0 1600 0 20ms startup'."""
    i = nl._index(lines, ".tran ")
    parts = lines[i].split()
    parts[2] = f"{t_stop:g}"
    lines[i] = " ".join(parts)


def grid(s: Scenario) -> np.ndarray:
    """The output grid of a run: one point per time unit."""
    return np.linspace(0, s.t_stop, int(round(s.t_stop)) + 1)


# key: (trace, label, unit, scale)
SERIES = [
    ("I(CPI_filtered)", "Inflation (filtered CPI)", "%", 100),
    ("I(CPI)", "Inflation, instantaneous (120·d ln P/dt)", "%", 100),
    ("I(Target_CPI)", "Inflation target", "%", 100),
    ("I(R)", "Policy rate R", "%", 100),
    ("V(n_pi)", "Policy rule output (before smoothing)", "%", 100),
    ("I(R_retail)", "Retail loan rate", "%", 100),
    ("I(R_wholesale)", "Wholesale rate", "%", 100),
    ("I(y_LT)", "Long-term bond yield", "%", 100),
    ("I(P)", "Price level P", "index", 1),
    ("I(GDP_real)", "Real GDP", "per time unit", 1),
    ("I(L_cons)", "Consumption", "per time unit", 1),
    ("I(Investment)", "Investment", "per time unit", 1),
    ("I(Capital_Stock)", "Capital stock", "level", 1),
    ("I(W_nom)", "Nominal wage", "EUR 100k per FTE-year", 1),
    ("I(Labour_Service)", "Employment (labour services)", "m FTE-years / time unit", 1),
    ("I(Exchange_rate)", "Exchange rate", "level", 1),
    ("I(Leverage)", "Bank leverage", "ratio", 1),
    ("I(B_NW)", "Bank net worth", "level", 1),
    ("I(B_loanbal)", "Loan balance", "level", 1),
    ("I(Government_Debt)", "Government debt", "level", 1),
    ("I(Domestic_Production)", "Domestic production", "per time unit", 1),
    ("I(P_d)", "Domestic goods price P_d", "index", 1),
    ("I(Goods_Exported)", "Exported goods", "per time unit", 1),
    ("I(Goods_Imported)", "Imported goods", "per time unit", 1),
    ("I(GDP_nom)", "Nominal GDP", "EUR 100 bn / time unit", 1),
]


@lru_cache(maxsize=64)
def _steady(key: str) -> steady.Steady:
    lines = json.loads(key)
    return steady.steady_start(lines, nl.IC_SIGNALS)


_RECENT: dict[str, dict] = {}   # scenario json -> all traces of the run (last few), for element plots on the map


def recent_traces(s: Scenario) -> dict:
    """All I() traces of the scenario's run (runs the scenario if it is not among the recent ones)."""
    key = s.model_copy(update={"name": ""}).model_dump_json()
    if key not in _RECENT:
        run(s)
    return _RECENT[key]


def dashboard_values(s: Scenario) -> dict:
    """Every dashboard variable over the scenario's run on a grid of 4 time units (the page applies the time window)."""
    from .schematic import dashboard
    traces = recent_traces(s)
    low = {k.lower(): k for k in traces}
    t = np.arange(0, s.t_stop + 1e-9, 4.0)
    series = {}
    for d in dashboard():
        k = low.get(f"i({d['ref'].lower()})")
        if k is not None:
            series[d["name"]] = [round(float(v), 8) for v in np.interp(t, traces["time"], traces[k])]
    return {"years": (t / UNITS_PER_YEAR).round(5).tolist(), "series": series}


def controller_parts(s: Scenario) -> dict:
    """Each part's share of the control effort over the scenario's run, in %: the error e = pi_f - pi*, the neutral rate r*, P = Kp e, I (the
    limited integral), D (the limited derivative), their sum, what the lower bound adds (max(-0.5 %, sum) - sum), the
    rule's output V(n_pi) and the policy rate r after the smoothing R15 C8. The parts are their own sources in the run
    netlist (netlist.PI_SPLIT), so these are the simulated values, not a reconstruction."""
    traces = recent_traces(s)
    low = {k.lower(): k for k in traces}
    t = grid(s)

    def get(name: str) -> np.ndarray:
        return np.interp(t, traces["time"], traces[low[name.lower()]]) * 100
    p, i, d, rule, r = get("I(PI_P)"), get("I(PI_I)"), get("I(PI_Dterm)"), get("V(n_pi)"), get("I(R)")
    e = get("I(CPI_filtered)") - get("I(Target_CPI)")
    rstar = np.full_like(t, s.r_star)
    total = rstar + p + i + d
    rnd = lambda a: [round(float(v), 6) for v in a]
    return {"years": [round(float(v / UNITS_PER_YEAR), 5) for v in t], "closed": s.closed,
            "series": {"e": rnd(e), "r_star": rnd(rstar), "P": rnd(p), "I": rnd(i), "D": rnd(d), "sum": rnd(total),
                       "elb": rnd(rule - total), "rule": rnd(rule), "r": rnd(r)}}


def element_trace(s: Scenario, element: str) -> dict:
    """I(element) of the scenario's run on the output grid; "V(node)" gives a node voltage (the effort of a port)."""
    traces = recent_traces(s)
    want = element.lower() if element.upper().startswith("V(") else f"i({element.split('§')[-1].lower()})"
    hit = next((k for k in traces if k.lower() == want), None)
    if hit is None:
        raise KeyError(f"no trace for {element}")
    t = grid(s)
    y = np.interp(t, traces["time"], traces[hit])
    return {"element": element, "trace": hit, "years": (t / UNITS_PER_YEAR).round(5).tolist(), "values": [round(float(v), 8) for v in y]}


def run(s: Scenario) -> dict:
    t0 = time.time()
    lines = build(s)
    if s.steady_start:
        # the shock windows start after t = 0 (their states are 0 at the start), so the steady start is that of the
        # run without them: one solve serves every shock scenario on the same model and parameters
        st = _steady(json.dumps(build(s.model_copy(update={"shocks": []})) if s.shocks else lines))
        traces = ng.run_lines(lines, st.ic_signals, st.override)
    else:
        traces = ng.run_lines(lines, nl.IC_SIGNALS)
    _RECENT[s.model_copy(update={"name": ""}).model_dump_json()] = {k: v for k, v in traces.items() if k == "time" or k.startswith(("I(", "V("))}
    while len(_RECENT) > 6:
        _RECENT.pop(next(iter(_RECENT)))
    t = grid(s)
    series = {}
    for key, label, unit, scale in SERIES:
        y = np.interp(t, traces["time"], traces[key]) * scale
        series[key] = {"label": label, "unit": unit, "values": [round(float(v), 6) for v in y]}
    from .validation import yoy   # year on year, as the data (the drawing's B§GDP_real_YoY needs LTspice's delay())
    for key, label in (("I(P)", "Inflation, year on year (price level P)"), ("I(GDP_real)", "Real GDP growth, year on year")):
        y = 100 * yoy(t, np.interp(t, traces["time"], traces[key]))
        series[f"yoy({key[2:-1]})"] = {"label": label, "unit": "%", "values": [None if not np.isfinite(v) else round(float(v), 6) for v in y]}
    for sid in dict.fromkeys(w.shock for w in s.shocks):   # each shock's state x, in model units
        c = sh.SHOCKS[sid]
        y = np.interp(t, traces["time"], traces[f"V({c['node']})"])
        series[f"V({c['node']})"] = {"label": f"Shock: {c['name']}", "unit": "model units", "values": [round(float(v), 8) for v in y]}
    return {"scenario": s.model_dump(), "years": [round(float(v / UNITS_PER_YEAR), 5) for v in t],
            "series": series, "metrics": metrics(s, t, series), "seconds": round(time.time() - t0, 2)}


def metrics(s: Scenario, t: np.ndarray, series: dict) -> dict:
    """Inflation-targeting scores after the rule is fully active (t_start in closed loop, 0 in open loop)."""
    pi = np.array(series["I(CPI_filtered)"]["values"])
    r = np.array(series["I(R)"]["values"])
    gdp = np.array(series["I(GDP_real)"]["values"])
    m = t >= (s.t_start if s.closed else 0)
    gap = pi[m] - s.target_pct
    return {
        "inflation_rmse_pts": round(float(np.sqrt(np.mean(gap ** 2))), 3),
        "inflation_max_dev_pts": round(float(np.abs(gap).max()), 3),
        "inflation_end_pct": round(float(pi[-1]), 3),
        "rate_min_pct": round(float(r[m].min()), 3),
        "rate_max_pct": round(float(r[m].max()), 3),
        "gdp_growth_pct_per_year": round(float(100 * np.log(gdp[-1] / gdp[0]) / (t[-1] / UNITS_PER_YEAR)), 3),
    }
