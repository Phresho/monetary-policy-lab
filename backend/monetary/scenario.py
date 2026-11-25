"""A scenario: the inputs the app exposes, how they become a run netlist, and the series that come back."""
from __future__ import annotations
from functools import lru_cache
import json
import re
import time
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, field_validator

from . import netlist as nl, ngspice as ng, steady

UNITS_PER_YEAR = 120.0   # the interest flows divide annual rates by 120 and delta_k = 10 %/120: 120 units = 1 year
T_STOP = 1600.0
POINTS = 1601            # output grid: one point per time unit

_P = ng.parse_params(nl.read_model())
DEFAULTS = {"kp": _P["kp"], "ki": _P["ki"], "kd": _P["kd"], "r_star": _P["r_star"], "t_start": _P["t_start"]}
# The app starts from Ki = 0.04 instead of the netlist's 0.44: with 0.44 the closed loop oscillates (unstable, inflation
# std 3.6 points; also without the derivative term, then 6.2); with 0.04 and the netlist's Kp 0.06 and Kd 1.5 it is
# stable with a phase margin of about 50 degrees (tests/test_monetary.py). The netlist values stay the slider hints.
START_KI = 0.04
PHI_TARGET = _P.get("phi_target")   # target bank leverage, a reference line in the balance-sheet panel

# Changeable model variables: behavioural sources whose value is a fixed number (I=0.08), so flat over the run. The
# page shows them in their own panel; a scenario can set any of them (model units). Found in the netlist, so a new
# constant source shows up by itself; the ones below get a name, an explanation, a display unit and slider bounds
# (display units). The inflation target has its own slider (target_pct) and is left out here.
CONST_INFO = {
    "Simple_ROI": ("Return on capital (Simple ROI)", "Households compare it with the policy rate: the incentive to invest, and the capital income (ROI x capital stock).", "%", 100, (0.0, 20.0)),
    "R_for": ("Foreign interest rate R_for", "Interest earned on foreign assets, and the pull toward foreign bonds against R and the long yield.", "%", 100, (-2.0, 15.0)),
    "APP": ("Asset purchases (APP)", "Long-term bonds the central bank holds; they leave the banks' bond book (B_L_bank).", "bonds", 1, (0.0, 10.0)),
    "Goods_Imported": ("Imported goods", "Fixed import flow of the foreign sector (paid at the exchange rate).", "/time unit", 1, (0.0, 0.2)),
    "Goods_Exported": ("Exported goods", "Fixed export flow of the foreign sector (earned at the exchange rate).", "/time unit", 1, (0.0, 0.2)),
}
# Tax rates: .param values of the netlist (the households' tax bill B§Tax_Expense reads them), changeable in the same
# panel. tau_D and tau_Wf are in the netlist too but nothing reads them, so they are left out.
PARAM_INFO = {
    "tau_C": ("Consumption tax rate τ_C", "Tax on household consumption (VAT): τ_C × consumption L_cons goes to the fiscal authority.", "%", 100, (0.0, 50.0)),
    "tau_N": ("Labour income tax rate τ_N", "Tax on the households' labour income: τ_N × Income.", "%", 100, (0.0, 60.0)),
    "tau_Wh": ("Employee social contributions τ_Wh", "Social security paid by households on their labour income: τ_Wh × Income.", "%", 100, (0.0, 50.0)),
    "tau_K": ("Capital income tax rate τ_K", "Tax on the households' capital income: τ_K × Capital_Income.", "%", 100, (0.0, 60.0)),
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


class Scenario(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field("New scenario", max_length=80)
    closed: bool = False                    # False: the exogenous rate path below; True: the policy rule sets the rate
    steady_start: bool = True               # False: the netlist's own start (.ic lines and start-up guards)
    # Policy rule B_PI (closed loop)
    kp: float = Field(DEFAULTS["kp"], ge=0, le=5)
    ki: float = Field(START_KI, ge=0, le=5)
    kd: float = Field(DEFAULTS["kd"], ge=0, le=20)
    derivative: Literal["filtered", "netlist"] = "filtered"
    tau_d: float = Field(1.0, ge=0.1, le=50)          # derivative filter, time units
    r_star: float = Field(DEFAULTS["r_star"] * 100, ge=-1, le=8)     # neutral rate, %
    target_pct: float = Field(2.0, ge=0, le=6)        # inflation target, %
    t_start: float = Field(DEFAULTS["t_start"], ge=0, le=1500)       # integral and derivative terms start, time units
    # Exogenous rate path (open loop): base rate, then a step
    rate_pct: float = Field(2.0, ge=-1, le=10)
    step_pct: float = Field(0.5, ge=-5, le=5)
    step_time: float = Field(400.0, ge=0, le=1600)
    # Changeable model variables {ref: value in model units}; missing ones keep the netlist's value
    constants: dict[str, float] = Field(default_factory=dict)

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


TARGET_OLD = "B§Target_CPI 0 0 I=0.02"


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
    for ref, value in s.constants.items():
        if CONSTANTS[ref].get("param"):
            nl.set_param(lines, ref, value)
        else:
            nl.set_constant(lines, ref, value)
    return lines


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
    ("V(n_wage)", "Wage", "level", 1),
    ("I(Labour_demand)", "Employment (labour demand)", "per time unit", 1),
    ("I(Exchange_rate)", "Exchange rate", "level", 1),
    ("I(Leverage)", "Bank leverage", "ratio", 1),
    ("I(B_NW)", "Bank net worth", "level", 1),
    ("I(B_loanbal)", "Loan balance", "level", 1),
    ("I(Government_Debt)", "Government debt", "level", 1),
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
    t = np.arange(0, T_STOP + 1e-9, 4.0)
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
    t = np.linspace(0, T_STOP, POINTS)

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
    t = np.linspace(0, T_STOP, POINTS)
    y = np.interp(t, traces["time"], traces[hit])
    return {"element": element, "trace": hit, "years": (t / UNITS_PER_YEAR).round(5).tolist(), "values": [round(float(v), 8) for v in y]}


def run(s: Scenario) -> dict:
    t0 = time.time()
    lines = build(s)
    if s.steady_start:
        st = _steady(json.dumps(lines))
        traces = ng.run_lines(lines, st.ic_signals, st.override)
    else:
        traces = ng.run_lines(lines, nl.IC_SIGNALS)
    _RECENT[s.model_copy(update={"name": ""}).model_dump_json()] = {k: v for k, v in traces.items() if k == "time" or k.startswith(("I(", "V("))}
    while len(_RECENT) > 6:
        _RECENT.pop(next(iter(_RECENT)))
    t = np.linspace(0, T_STOP, POINTS)
    series = {}
    for key, label, unit, scale in SERIES:
        y = np.interp(t, traces["time"], traces[key]) * scale
        series[key] = {"label": label, "unit": unit, "values": [round(float(v), 6) for v in y]}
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
