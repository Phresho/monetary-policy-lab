"""Validation against the euro area, 2006-2025: the model's policy rate, year-on-year real GDP growth and year-on-year
inflation next to the data, with the shocks of the period (shocks.py) as innovation windows.

Data: model/data/euro_area_2006_2025.json, quarterly means from the ECB Data Portal (3-month Euribor, deposit facility
rate, HICP inflation, real GDP growth; downloaded 9 Dec 2026). The rate in the model is the short rate R, compared
with the 3-month Euribor (the deposit rate is shown for the years of excess liquidity, when Euribor followed it).

Time. The run starts at the model's steady state, which is not at rest: in its first years investment and inflation
swing (inflation 7 % in year 0, settled after about 5 years, the model's own dynamics). So the run has a run-in of
RUN_IN time units (5 years, labelled 2001-2005, not compared) and 2006Q1 starts at t = RUN_IN. After the run-in the
model is at R 3.3-3.5 %, inflation 1.9-2.0 % and real growth 1.4-1.6 %, close to 2006 (Euribor 3.1 %, HICP 2.2 %,
GDP 3.4 %, a boom year). Calendar year = 2006 + (t - RUN_IN) / 120.

Model measures. Inflation is P(t) / P(t - 120) - 1 of the price level I(P), and GDP growth GDP_real(t) / GDP_real(t - 120)
- 1: the same year-on-year definitions as the data (the drawing's B§GDP_real_YoY, which uses LTspice's delay()).
Quarterly values are the means over each quarter (30 time units).

Rate. "rule": the policy rule sets the rate (closed loop), so the comparison tests the rule and the economy together.
"data": the rate follows the 3-month Euribor from 2006 on (the rule during the run-in, then a smooth hand-over), so
GDP and inflation are the economy's answer to the actual rates: a test of the economy (plant) alone.
"""
from __future__ import annotations
import json
from functools import lru_cache
from pathlib import Path

import numpy as np

from . import shocks as sh

DATA = Path(__file__).resolve().parents[2] / "model" / "data" / "euro_area_2006_2025.json"
UPY = 120.0
RUN_IN = 600.0                 # 5 years before 2006Q1
YEARS = 20                     # 2006-2025
T_STOP = RUN_IN + YEARS * UPY  # 3000
Q = 30.0
HANDOVER_W = 15.0              # rate "data": the rule hands over to the data path over about 2 x 15 time units
STEP_W = 4.0                   # rate "data": quarter-to-quarter steps of the path smoothed over about 2 x 4 time units


@lru_cache(maxsize=1)
def data() -> dict:
    return json.loads(DATA.read_text(encoding="utf-8"))


def t_of(year: float) -> float:
    """Model time of a calendar year (decimal)."""
    return RUN_IN + (year - 2006.0) * UPY


def year_of(t):
    return 2006.0 + (np.asarray(t, float) - RUN_IN) / UPY


def rate_path_expr(series: str = "euribor") -> str:
    """The quarterly rate path as a B-source expression in annual fractions: the 2006Q1 value plus a smooth step at the
    start of each later quarter (tanh over about 2 x STEP_W), so it works in LTspice and ngspice alike."""
    return _steps([x / 100 for x in data()["series"][series]["values"]], RUN_IN)


def _steps(v: list[float], t0: float, start: float | None = None, t_first: float = 0.0) -> str:
    """v[0] (or `start`, then a smooth step to v[0] at t_first), then a smooth step at the start of each later quarter."""
    terms = [f"{(v[0] if start is None else start):.6g}"]
    if start is not None and abs(v[0] - start) > 1e-9:
        terms.append(f"{v[0] - start:.6g}*0.5*(1+tanh((time-{t_first:g})/{STEP_W:g}))")
    for k in range(1, len(v)):
        d = v[k] - v[k - 1]
        if abs(d) > 1e-7:
            terms.append(f"{d:.6g}*0.5*(1+tanh((time-{t0 + k * Q:g})/{STEP_W:g}))")
    return "+".join(terms)


ECB_FIRST = 20.0   # rate "ecb": from the steady-state rate to the 2001Q1 rate around t = 20 (R(0) stays the steady 3.9 %)


def ecb_path() -> list[float]:
    """The ECB steering rate per quarter, 2001Q1-2025Q4 (run-in and data), annual fractions."""
    d = data()
    return [x / 100 for x in d["runin"]["ecb"] + d["series"]["ecb"]["values"]]


def set_ecb_rate(lines: list[str]) -> None:
    """Rate "ecb", the open loop: B§R is the ECB's steering rate over the whole run, the run-in (2001-2005) included,
    with no rule anywhere. It starts at the netlist's open-loop rate (the steady state, 3.9 %) and moves to the 2001Q1
    rate around t = ECB_FIRST; each later quarter starts at t = k x 30. Needs the open-loop netlist."""
    from . import netlist as nl
    i = nl._index(lines, "B§R 0 0 ")
    if "V(n_rate)" in lines[i]:
        raise ValueError(f"rate 'ecb' needs the open loop: {lines[i]!r}")
    lines[i] = f"B§R 0 0 I ={_steps(ecb_path(), 0.0, start=nl.R_PRE, t_first=ECB_FIRST)}"


def set_data_rate(lines: list[str], series: str = "euribor") -> None:
    """Rate "data": B§R follows the rule (V(n_rate)) in the run-in and the data path from 2006 on, with a smooth
    hand-over at t = RUN_IN. Needs a closed-loop netlist (B§R reads V(n_rate)). Shock ports that add to B§R
    (the monetary policy shock) still add to it."""
    from . import netlist as nl
    i = nl._index(lines, "B§R 0 0 ")
    head, expr = lines[i].split("=", 1)
    if "V(n_rate)" not in expr:
        raise ValueError(f"rate 'data' needs the closed loop: {lines[i]!r}")
    h = f"0.5*(1+tanh((time-{RUN_IN:g})/{HANDOVER_W:g}))"
    lines[i] = f"{head}=(1-{h})*({expr.strip()})+{h}*({rate_path_expr(series)})"


def yoy(t, y) -> np.ndarray:
    """y(t) / y(t - 120) - 1 on an even grid (nan for the first year)."""
    t = np.asarray(t, float); y = np.asarray(y, float)
    prev = np.interp(t - UPY, t, y, left=np.nan)
    with np.errstate(invalid="ignore", divide="ignore"):
        return y / prev - 1


def quarterly(t, y) -> np.ndarray:
    """Means of y over the 80 data quarters (2006Q1-2025Q4)."""
    t = np.asarray(t, float); y = np.asarray(y, float)
    out = []
    for k in range(YEARS * 4):
        a = RUN_IN + k * Q
        m = (t >= a) & (t < a + Q)
        out.append(float(np.nanmean(y[m])) if m.any() else float("nan"))
    return np.array(out)


INDICATORS = [   # key, label, data series, model series key in model_quarterly
    ("rate", "Short rate: model R vs 3-month Euribor", "euribor"),
    ("gdp", "Real GDP growth, year on year", "gdp"),
    ("inflation", "Inflation, year on year: model P vs HICP", "hicp"),
]


def model_quarterly(t, P, Y, R) -> dict[str, np.ndarray]:
    """The three indicators of a run on the data quarters, in %. P, Y in levels, R as an annual fraction or in % (pass
    R in %)."""
    return {"rate": quarterly(t, R), "gdp": 100 * quarterly(t, yoy(t, Y)), "inflation": 100 * quarterly(t, yoy(t, P))}


def scores(model: dict[str, np.ndarray]) -> dict[str, dict]:
    """Per indicator: the correlation of the quarterly paths (the shape), the correlation of the quarter-to-quarter
    changes, the RMSE and the mean bias (model - data), in % points."""
    d = data()["series"]
    out = {}
    for key, label, ds in INDICATORS:
        m = np.asarray(model[key], float); x = np.asarray(d[ds]["values"], float)
        ok = np.isfinite(m) & np.isfinite(x)
        m, x = m[ok], x[ok]
        corr = float(np.corrcoef(m, x)[0, 1]) if m.std() > 1e-9 else float("nan")
        dm, dx = np.diff(m), np.diff(x)
        dcorr = float(np.corrcoef(dm, dx)[0, 1]) if dm.std() > 1e-9 else float("nan")
        out[key] = {"label": label, "corr": round(corr, 3), "corr_changes": round(dcorr, 3),
                    "rmse": round(float(np.sqrt(np.mean((m - x) ** 2))), 3), "bias": round(float(np.mean(m - x)), 3)}
    return out


EPISODES = [   # calendar years, for the charts and the miss report
    (2006.0, 2008.5, "Boom"),
    (2008.7, 2009.9, "Global financial crisis"),
    (2010.0, 2011.5, "Recovery, commodity prices"),
    (2011.5, 2013.5, "Sovereign debt crisis"),
    (2014.5, 2016.5, "Oil price fall, low inflation"),
    (2017.0, 2019.9, "Expansion at the lower bound"),
    (2020.2, 2020.9, "COVID-19"),
    (2021.0, 2023.0, "Energy and supply shock"),
    (2023.0, 2025.9, "Disinflation"),
]


def episode_scores(model: dict[str, np.ndarray]) -> list[dict]:
    """Mean model - data gap per episode and indicator (% points): where the misses are."""
    d = data()["series"]
    yr = np.asarray(data()["year"], float)
    out = []
    for a, b, name in EPISODES:
        m = (yr >= a) & (yr < b)
        row = {"episode": name, "from": a, "to": b}
        for key, _, ds in INDICATORS:
            mm = np.asarray(model[key], float)[m]; xx = np.asarray(d[ds]["values"], float)[m]
            row[key] = {"model": round(float(np.nanmean(mm)), 2), "data": round(float(np.nanmean(xx)), 2),
                        "gap": round(float(np.nanmean(mm - xx)), 2)}
        out.append(row)
    return out


def _w(shock: str, size: float, y0: float, quarters: float, note: str) -> dict:
    return {"shock": shock, "size": size, "start": round(t_of(y0), 3), "length": quarters * Q, "note": note}


# The shocks of 2006-2025 as innovation windows (calendar years -> model time). Candidate windows follow the narrative
# (WP2200 for 2008-2014, the ECB's accounts for later years): timing and expected sign fixed, sizes fitted. The fit:
# the model's response of the three indicators to each candidate window at a unit size (one run each), then bounded
# least squares on the demeaned quarterly paths (shape, not level; weights rate 1, GDP 2, inflation 2; a small ridge),
# sizes within the narrative's sign and a plausible bound; then checked in a full run (9 Dec 2026). Candidates the fit
# set to zero are left out: the 2010-11 and 2021-22 energy and import-price windows, the 2014-15 oil fall and the
# perceived objective, the sovereign-crisis risk premium and spreads, investment-specific and trend technology. The
# model gives them too little (or the wrong) effect on GDP and inflation; see the README for what that says.
PRESETS = {
    "rule": [   # rate from the policy rule; mpr windows are the policy's deviations from the rule (forward guidance, APP)
        ("fd", 1.35, 2006.0, 6, "2006-07: world trade boom"),
        ("md", 0.38, 2008.0, 5, "GFC: lending spreads widen"),
        ("fd", -40.0, 2008.75, 2, "GFC: world trade collapse (at the fit's bound)"),
        ("rp", 2.23, 2008.75, 2, "GFC: risk premium surge"),
        ("theta", -5.0, 2008.75, 2, "GFC: bank losses (survival rate down: more payout out of net worth)"),
        ("mpr", -4.49, 2008.75, 4, "GFC: ECB cuts faster than the rule"),
        ("mpr", -0.93, 2011.5, 4, "2011-12: policy looser than the rule"),
        ("md", -0.73, 2013.0, 4, "2013-14: lending spreads narrow"),
        ("mpr", -2.45, 2013.0, 8, "2013-14: rates near zero, below the rule"),
        ("mpr", -4.3, 2015.0, 24, "2015-20: negative rates and asset purchases (the rule cannot go there)"),
        ("md", -1.56, 2016.0, 8, "2016-17: credit easing (TLTROs)"),
        ("tfp", -2.75, 2020.15, 1, "COVID: lockdowns cut production"),
        ("fd", -40.0, 2020.15, 1, "COVID: world trade falls (at the fit's bound)"),
        ("md", 4.0, 2020.15, 2, "COVID: demand and credit conditions (at the fit's bound)"),
        ("tfp", 2.14, 2020.4, 1, "COVID: reopening"),
        ("fd", 11.45, 2020.4, 2, "COVID: world trade recovers"),
        ("mpr", -0.51, 2022.5, 6, "2022-23: tightening a little behind the rule"),
    ],
    "data": [   # rate = 3-month Euribor (fit on GDP and inflation only); no policy shocks, the rate is given
        ("fd", -40.0, 2008.75, 2, "GFC: world trade collapse (at the fit's bound)"),
        ("rp", 2.84, 2008.75, 2, "GFC: risk premium surge"),
        ("theta", -5.0, 2008.75, 2, "GFC: bank losses (survival rate down: more payout out of net worth)"),
        ("rp", 1.77, 2011.5, 4, "2011-12: sovereign debt crisis, risk premium up"),
        ("md", -0.16, 2013.0, 4, "2013-14: lending spreads narrow"),
        ("oil", -120.0, 2014.5, 3, "2014-15: oil price falls (at the fit's bound)"),
        ("pio", -3.0, 2014.5, 8, "2014-16: perceived inflation objective slips (at the fit's bound)"),
        ("tfp", -4.16, 2020.15, 1, "COVID: lockdowns cut production"),
        ("fd", -40.0, 2020.15, 1, "COVID: world trade falls (at the fit's bound)"),
        ("md", 4.0, 2020.15, 2, "COVID: demand and credit conditions (at the fit's bound)"),
        ("tfp", 1.51, 2020.4, 1, "COVID: reopening"),
        ("pf", 40.0, 2021.5, 6, "2021-22: import prices up (gas, supply chains; at the fit's bound)"),
    ],
}


def fit_ecb() -> dict | None:
    """The open-loop fit on the ECB steering rate (fit.py, model/data/fit_ecb_open_loop.json): shocks, parameters and
    persistence factors, as scenario fields; None before the fit has run."""
    p = DATA.parent / "fit_ecb_open_loop.json"
    if not p.exists():
        return None
    sc = json.loads(p.read_text(encoding="utf-8"))["scenario"]
    return {"shocks": [dict(w, note="") for w in sc["shocks"]], "constants": sc["constants"], "shock_tau": sc["shock_tau"]}


def preset(rate_source: str = "rule") -> list[dict]:
    return [_w(*row) for row in PRESETS[rate_source]]
