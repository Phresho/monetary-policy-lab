"""Steady-state start for the monetary model (Model_Bank_20261209_loans_units).

The netlist starts from calibrated .ic values (capital, loan book, log wage and the inductor flows of investment,
loans, consumption and labour) and integrator start values. The start is completed here:

1. The .ic lines are kept (in the 2026-11-11 model they were removed). Here they are the calibrated stocks and flows:
   without them the operating point shorts every inductor, and the investment loop's DC solution has negative
   investment (-0.72) and labour (-3.2).
2. The start values of the integrators in FREE are solved so that their inputs are zero: at the operating point
   each integrator is held by a voltage source whose current is exactly the integrator's input (d state / dt).
   scipy's root finder moves the start values until all those currents are zero. (In the 7 Dec netlist they are
   already solved to ~1e-6, so this mostly checks them.)
3. Integrators that accumulate a flow that is never zero (government debt, long bonds, the savings balance) keep the
   netlist's start values: they are the initial stocks, and their growth is the economy's growth path.

Inflation: CPI = 120*ddt(ln P) is 0 at an operating point by construction, and the netlist starts CPI_filtered at 0.
After the solve, the inflation the economy actually starts with is measured with a short run and used as
CPI_filtered's start value, so it does not jump.

The model is not at rest in its first year even so: investment rises from 0.278 to about 0.37 and filtered inflation
reaches about 9 % at t = 30 (7 Dec 2026, also in the netlist's own start). That is the model's own dynamics, not the
start-up.
"""
from __future__ import annotations
from dataclasses import dataclass, field
import numpy as np
from scipy.optimize import root

from . import ngspice as ng

# Integrators solved for zero input (element name, lower case) and why they may move:
FREE = {
    "r_retail": "retail rate = its target R_ret_target",
    "b_nw": "bank net worth: profit = dividends",
    "coupon_lt": "average coupon = long-term yield",
    "b_l_hh": "household long bonds = their target",
    "b_f": "foreign assets: trade balance + interest = 0",
    "lne": "exchange rate: foreign-bond flow balanced by the pull back to 0",
    "c_hab": "consumption habit = real consumption",
    "pi_d": "derivative filter state = the inflation error (only with Policy(derivative='filtered'))",
}
OPTIONAL = {"pi_d"}  # solved when the element is in the netlist


def strip_ic(lines: list[str]) -> list[str]:
    """The netlist as used for the steady start. Since the 7 Dec 2026 model the .ic lines are kept (see the module
    docstring), so this returns a copy."""
    return list(lines)


def _op(lines: list[str], ic_signals: dict[str, float], override: dict[str, float]) -> tuple[dict, list[dict]]:
    info: dict = {}
    text, names, _ = ng.translate(lines, ic_signals, override, info)
    vec, log = ng._run_text(ng.op_text(text))
    if not vec:
        raise RuntimeError("no operating point: " + " | ".join(log))
    return vec, info["integrators"]


def rates(lines: list[str], ic_signals: dict[str, float], override: dict[str, float]) -> dict[str, float]:
    """d state / dt of every integrator at the operating point with these start values."""
    vec, integ = _op(lines, ic_signals, override)
    return {i["owner"]: float(np.ravel(vec[f"v{i['node']}hold#branch"])[0]) for i in integ}


@dataclass
class Steady:
    override: dict[str, float]          # solved start values {element: value}
    ic_signals: dict[str, float]        # start value of signals read by idt() (CPI)
    residual: dict[str, float]          # d state / dt of every integrator at the solution
    start: dict[str, float] = field(default_factory=dict)   # the netlist's start values, for comparison


def solve(lines: list[str], ic_signals: dict[str, float], free: dict[str, str] = FREE, tol: float = 1e-10) -> Steady:
    """Start values of the FREE integrators with zero input, the rest at the netlist's values."""
    lines = strip_ic(lines)
    _, integ = _op(lines, ic_signals, {})
    start = {i["owner"]: i["ic"] for i in integ}
    names = [n for n in free if n in start]
    missing = set(free) - set(start) - OPTIONAL
    if missing:
        raise ValueError(f"no idt() in {sorted(missing)}")
    x0 = np.array([start[n] for n in names])
    scale = np.maximum(np.abs(x0), 1e-2)

    def f(z):
        r = rates(lines, ic_signals, dict(zip(names, z * scale)))
        return np.array([r[n] for n in names]) * 1e3

    sol = root(f, x0 / scale, method="hybr", tol=tol)
    override = dict(zip(names, sol.x * scale))
    res = rates(lines, ic_signals, override)
    worst = max(abs(res[n]) for n in names)
    if worst > 1e-8:
        raise RuntimeError(f"steady state not found ({sol.message}); largest d/dt {worst:.3g}")
    return Steady(override, dict(ic_signals), res, start)


def initial_inflation(lines: list[str], ic_signals: dict[str, float], override: dict[str, float], t_end: float = 3.0) -> float:
    """Inflation the economy starts with, 120 * d ln P / dt, from a short run (slope of ln P over 0.5 .. t_end)."""
    short = [f".tran 0 {t_end:g} 0 20ms" if l.lower().startswith(".tran") else l for l in strip_ic(lines)]
    r = ng.run_lines(short, ic_signals, override)
    t, p = r["time"], np.log(r["I(P)"])
    m = t >= 0.5
    return float(120 * np.polyfit(t[m], p[m], 1)[0])


def steady_start(lines: list[str], ic_signals: dict[str, float], rounds: int = 10) -> Steady:
    """solve(), with CPI_filtered starting at the inflation the solved economy actually has. In closed loop that
    start value moves the policy rate and so the steady state: a fixed point pi = F(pi), found with secant steps on
    F(pi) - pi (the plain iteration converges in 2-3 rounds at Kp 0.06 but slowly or not at all for a larger Kp,
    where F is steeper; 18 Nov 2026). If the root finder fails at a guess, the last solved inflation is tried."""
    ic = dict(ic_signals)
    xs: list[float] = []
    gs: list[float] = []
    last_y = None
    for _ in range(rounds):
        x = ic["I(CPI)"]
        try:
            s = solve(lines, ic)
        except RuntimeError:
            if last_y is None or abs(last_y - x) < 1e-12:
                raise
            ic["I(CPI)"] = last_y   # back to a value the economy produced itself
            xs.clear(); gs.clear()
            continue
        y = initial_inflation(lines, ic, s.override)
        g = y - x
        if abs(g) < 1e-5:
            return s
        last_y = y
        xs.append(x); gs.append(g)
        if len(xs) >= 2 and abs(gs[-1] - gs[-2]) > 1e-14:
            x_new = xs[-1] - gs[-1] * (xs[-1] - xs[-2]) / (gs[-1] - gs[-2])
        else:
            x_new = y
        ic["I(CPI)"] = x_new
    raise RuntimeError("initial inflation did not settle")
