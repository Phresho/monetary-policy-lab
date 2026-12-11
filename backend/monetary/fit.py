"""Fit of the open loop on the ECB's steering rate (rate_source "ecb") to euro-area GDP growth and inflation, 2006-2025.

The rate is given (the ECB's own steering rate, validation.ecb_path), so there is no rule and no monetary policy shock:
what is left to explain GDP and inflation is the economy (its behavioural parameters) and the non-policy structural
shocks of NAWM-II. Unknowns:

* the sizes of candidate shock windows (CANDIDATES): NAWM-II structural shocks with the narrative's timing (WP2200's
  historical decompositions for 2008-2014, the ECB's accounts for later years) and, mostly, its sign; sizes in the
  catalogue's units (sigmas, or % for the foreign shocks),
* the persistence of the main shocks (TAU): tau = -30 / ln rho times a factor within TAU's bounds (rho stays near
  NAWM-II's posterior mode),
* behavioural parameters (PARAMS) that do not change the steady state, so the start stays balanced.

Objective: the quarterly year-on-year GDP growth and inflation (2006Q1-2025Q4) minus the data, each divided by the data's
standard deviation, plus priors: a shock window of total size A (in sigmas) over L quarters costs (A^2 / L) / SIGMA_PRIOR^2
(L innovations of A / L each, NAWM-II's innovations are N(0, 1)); a parameter costs ((log value - log prior) / spread)^2;
a persistence factor (log factor / 0.5)^2.

Method: Levenberg-Marquardt with bounds. The Jacobian comes from full model runs (one per unknown, forward differences,
run in parallel processes); each step solves the damped, linearised problem with bounds (scipy lsq_linear) and is kept
only if a full run lowers the cost. The result is written to model/data/fit_ecb_open_loop.json.

    .venv/Scripts/python.exe -m monetary.fit            (from backend/; about 5-10 minutes per iteration)
"""
from __future__ import annotations
import json
import math
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
from scipy.optimize import lsq_linear

from . import validation as va

OUT = Path(__file__).resolve().parents[2] / "model" / "data" / "fit_ecb_open_loop.json"
SIGMA_PRIOR = 2.0   # prior spread of one quarter's innovation, in NAWM-II sigmas (a little wider than N(0, 1))
PCT_PRIOR = {"fd": 8.0, "oil": 30.0, "pf": 6.0}   # the same for shocks entered in %: one quarter's typical move

# shock, start (calendar year), quarters, lower and upper bound of the size, the narrative
CANDIDATES = [
    ("fd", 2006.0, 8, 0, 30, "2006-07: world trade boom"),
    ("rp", 2006.0, 8, -12, 0, "2006-07: compressed risk premia before the crisis"),
    ("md", 2007.75, 4, 0, 8, "2007-08: money-market tensions, lending spreads widen"),
    ("rp", 2008.6, 3, 0, 15, "GFC: risk premium surge after Lehman"),
    ("fd", 2008.75, 3, -40, 0, "GFC: world trade collapse"),
    ("theta", 2008.75, 2, -8, 0, "GFC: bank losses (survival rate down)"),
    ("tfp", 2008.75, 3, -10, 0, "GFC: productivity falls (labour hoarding, utilisation)"),
    ("inv", 2008.75, 4, -10, 0, "GFC: investment-specific technology (capital goods per euro fall)"),
    ("fd", 2009.5, 6, 0, 30, "2009-11: world trade recovers"),
    ("oil", 2009.5, 8, 0, 150, "2009-11: oil price recovers (Brent 40 -> 110 USD)"),
    ("rp", 2011.5, 8, 0, 15, "2011-13: sovereign debt crisis, risk premium up"),
    ("md", 2011.75, 6, 0, 8, "2011-13: fragmentation, lending spreads widen"),
    ("mph", 2013.5, 8, -10, 0, "2013-15: weak pricing power, low price mark-ups"),
    ("pio", 2014.0, 8, -10, 0, "2014-16: perceived inflation objective slips (low inflation expectations)"),
    ("oil", 2014.5, 6, -150, 0, "2014-15: oil price falls (Brent 110 -> 50 USD)"),
    ("rp", 2015.0, 16, -15, 0, "2015-18: risk and term premia compressed (APP, forward guidance through the premia)"),
    ("md", 2016.0, 8, -8, 0, "2016-17: lending spreads narrow (TLTROs)"),
    ("tfp", 2020.15, 1, -20, 0, "COVID: lockdowns cut production"),
    ("rp", 2020.15, 2, 0, 15, "COVID: precautionary saving (risk premium / preference)"),
    ("fd", 2020.15, 1, -40, 0, "COVID: world trade falls"),
    ("tfp", 2020.4, 2, 0, 20, "COVID: reopening"),
    ("fd", 2020.4, 2, 0, 40, "COVID: world trade recovers"),
    ("oil", 2021.0, 8, 0, 150, "2021-22: energy prices surge (gas, oil)"),
    ("pf", 2021.25, 6, 0, 40, "2021-22: import prices up (supply chains)"),
    ("mph", 2021.75, 6, 0, 10, "2022-23: price mark-ups up (profits)"),
    ("oil", 2022.75, 6, -150, 0, "2022-23: energy prices fall back"),
    ("mw", 2023.0, 8, 0, 10, "2023-24: wage catch-up (wage mark-up)"),
]
# behavioural parameters: prior (the netlist's value, NAWM-II where it has one), bounds, prior spread in log units
PARAMS = {
    "xi_H": (0.82, 0.5, 0.95, 0.15),
    "chi_H": (0.23, 0.02, 0.8, 0.8),
    "sig_C": (2.0, 0.2, 4.0, 0.7),
    "k_C": (0.2, 0.05, 1.0, 0.7),
    "tau_W": (360.0, 90.0, 1000.0, 0.7),
    "tau_ret": (100.0, 30.0, 400.0, 0.7),
}
TAU = {"rp": (0.4, 2.5), "fd": (0.4, 2.5), "tfp": (0.4, 2.5), "oil": (0.4, 2.5), "md": (0.4, 2.5)}

N_W = len(CANDIDATES)
NAMES = [f"{c[0]}@{c[1]:g}" for c in CANDIDATES] + list(PARAMS) + [f"tau_{k}" for k in TAU]


def _sigma_of(sid: str) -> float:
    return PCT_PRIOR.get(sid, SIGMA_PRIOR)


def start_vector() -> np.ndarray:
    return np.array([0.0] * N_W + [PARAMS[k][0] for k in PARAMS] + [1.0] * len(TAU))


def bounds() -> tuple[np.ndarray, np.ndarray]:
    lo = [c[3] for c in CANDIDATES] + [PARAMS[k][1] for k in PARAMS] + [TAU[k][0] for k in TAU]
    hi = [c[4] for c in CANDIDATES] + [PARAMS[k][2] for k in PARAMS] + [TAU[k][1] for k in TAU]
    return np.array(lo, float), np.array(hi, float)


def steps(x: np.ndarray) -> np.ndarray:
    """Finite-difference steps: half a prior sigma for the sizes, 5 % for parameters and factors (toward the inside)."""
    lo, hi = bounds()
    h = np.array([0.5 * _sigma_of(c[0]) for c in CANDIDATES] + [0.05 * abs(v) for v in x[N_W:]])
    room_up = hi - x
    return np.where(room_up >= h, h, -h)


def scenario_dict(x: np.ndarray) -> dict:
    windows = [{"shock": c[0], "size": float(x[k]), "start": va.t_of(c[1]), "length": c[2] * va.Q}
               for k, c in enumerate(CANDIDATES) if abs(x[k]) > 1e-9]
    p = {k: float(x[N_W + i]) for i, k in enumerate(PARAMS)}
    tau = {k: float(x[N_W + len(PARAMS) + i]) for i, k in enumerate(TAU)}
    return {"closed": False, "rate_source": "ecb", "t_stop": va.T_STOP, "shocks": windows, "constants": p, "shock_tau": tau}


def simulate(x: np.ndarray) -> dict:
    """Quarterly GDP growth, inflation and rate (%) of the open loop with these unknowns."""
    from .scenario import Scenario, run, recent_traces
    s = Scenario(**scenario_dict(x))
    run(s)
    tr = recent_traces(s)
    t = np.asarray(tr["time"], float)
    g = np.arange(0.0, s.t_stop + 1e-9, 1.0)
    G = lambda k: np.interp(g, t, tr[k])
    return {k: v.tolist() for k, v in va.model_quarterly(g, G("I(P)"), G("I(GDP_real)"), 100 * G("I(R)")).items()}


def _data() -> tuple[np.ndarray, np.ndarray, float, float]:
    d = va.data()["series"]
    gdp, inf = np.asarray(d["gdp"]["values"], float), np.asarray(d["hicp"]["values"], float)
    return gdp, inf, float(gdp.std()), float(inf.std())


def residuals(x: np.ndarray, m: dict) -> np.ndarray:
    """Data misfit (GDP and inflation, each over its standard deviation) and the prior terms."""
    gdp, inf, sg, si = _data()
    r = [(np.asarray(m["gdp"]) - gdp) / sg, (np.asarray(m["inflation"]) - inf) / si]
    prior = [x[k] / (_sigma_of(c[0]) * math.sqrt(c[2])) for k, c in enumerate(CANDIDATES)]
    prior += [(math.log(x[N_W + i]) - math.log(v[0])) / v[3] for i, v in enumerate(PARAMS.values())]
    prior += [math.log(x[N_W + len(PARAMS) + i]) / 0.5 for i in range(len(TAU))]
    out = np.concatenate(r + [np.array(prior)])
    return np.nan_to_num(out, nan=0.0)


def _job(x):
    try:
        return simulate(np.asarray(x, float))
    except Exception as e:   # a run that fails counts as a bad direction
        return {"error": str(e)}


def _ok(m: dict) -> bool:
    return "error" not in m and all(np.all(np.isfinite(m[k])) for k in ("gdp", "inflation"))


def fit(iterations: int = 6, workers: int = 3, x0: np.ndarray | None = None, log=print) -> dict:
    lo, hi = bounds()
    x = start_vector() if x0 is None else np.clip(np.asarray(x0, float), lo, hi)
    m = simulate(x)
    r = residuals(x, m)
    cost = float(r @ r)
    history = [{"iteration": 0, "cost": cost}]
    log(f"start: cost {cost:.2f}")
    lam = 1.0
    with ProcessPoolExecutor(max_workers=workers) as pool:
        for it in range(1, iterations + 1):
            t0 = time.time()
            h = steps(x)
            cols = list(pool.map(_job, [x + np.eye(len(x))[j] * h[j] for j in range(len(x))]))
            J = np.zeros((len(r), len(x)))
            for j, mj in enumerate(cols):
                if _ok(mj):
                    xj = x.copy(); xj[j] += h[j]
                    J[:, j] = (residuals(xj, mj) - r) / h[j]
            log(f"iteration {it}: Jacobian in {time.time() - t0:.0f} s")
            improved = False
            for _ in range(5):
                # damped Gauss-Newton step within the bounds: min |J d + r|^2 + lam |D d|^2, lo <= x + d <= hi
                D = np.sqrt(np.maximum((J * J).sum(0), 1e-12))
                A = np.vstack([J, math.sqrt(lam) * np.diag(D)])
                b = -np.concatenate([r, np.zeros(len(x))])
                d = lsq_linear(A, b, bounds=(lo - x, hi - x), method="bvls").x
                xn = np.clip(x + d, lo, hi)
                mn = _job(xn)
                if not _ok(mn):
                    lam *= 4; continue
                rn = residuals(xn, mn); cn = float(rn @ rn)
                log(f"  lambda {lam:.3g}: cost {cn:.2f} (was {cost:.2f})")
                if cn < cost:
                    x, m, r, cost = xn, mn, rn, cn
                    lam = max(lam / 3, 1e-3)
                    improved = True
                    break
                lam *= 4
            history.append({"iteration": it, "cost": cost, "lambda": lam})
            _save(x, m, history)
            if not improved:
                log("no step lowered the cost: stopped")
                break
    return _save(x, m, history)


def _save(x: np.ndarray, m: dict, history: list) -> dict:
    sc = va.scores({k: np.asarray(v) for k, v in m.items()})
    out = {"what": "Open loop on the ECB steering rate, fitted to euro-area GDP growth and inflation 2006-2025 (fit.py)",
           "scenario": scenario_dict(x),
           "windows": [{"shock": c[0], "year": c[1], "quarters": c[2], "size": round(float(x[k]), 4), "note": c[5]}
                       for k, c in enumerate(CANDIDATES)],
           "params": {k: round(float(x[N_W + i]), 5) for i, k in enumerate(PARAMS)},
           "params_prior": {k: v[0] for k, v in PARAMS.items()},
           "tau_factor": {k: round(float(x[N_W + len(PARAMS) + i]), 4) for i, k in enumerate(TAU)},
           "scores": sc, "episodes": va.episode_scores({k: np.asarray(v) for k, v in m.items()}),
           "model": m, "history": history}
    OUT.write_text(json.dumps(out, indent=1), encoding="utf-8")
    return out


if __name__ == "__main__":
    it = int(sys.argv[1]) if len(sys.argv) > 1 else 6
    res = fit(iterations=it, log=lambda s: print(s, flush=True))
    print(json.dumps({"scores": res["scores"], "params": res["params"], "tau_factor": res["tau_factor"]}, indent=1))
