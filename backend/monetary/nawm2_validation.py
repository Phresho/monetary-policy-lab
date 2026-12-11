"""Validation of model E against euro-area data 2006Q1-2025Q4: the method of the thesis's validate.py, run here with ngspice.

Narrative shock windows (WP2200's shock groups, timing and sign fixed by the narrative) are plateaus with 15-unit ramps:
deterministic, not stochastic. Their sizes are fitted by bounded least squares on the quarterly paths (rate in levels,
inflation and GDP growth demeaned; weights 1, 2, 2), from one unit run per window around the run without shocks; then
one full nonlinear run with the fitted sizes. 2006Q1 = t 2400 (20 years of run-in from the netlist's initial state).

    .venv/Scripts/python.exe -m monetary.nawm2_validation        (from backend/; about 19 runs, one at a time)

Writes model/nawm2/validation_E.json: the quarterly paths (data, no shocks, fitted), the scores, the fitted sizes and
the shock paths, for the NAWM-II page.
"""
from __future__ import annotations
import json
import re
import sys
import time

import numpy as np
from scipy.optimize import lsq_linear

from . import netlist as nl, ngspice as ng, validation as va
from .nawm2 import DIR, MODEL_E

OUT = DIR / "validation_E.json"
T0, NQ = 2400, 80
TSTOP = T0 + 30 * NQ
RAMP = 15
# name: (shock source, first quarter, last quarter (0 = 2006Q1), sign, unit, max), as in validate.py
W = {"X_boom": ("eps_X", 0, 7, +1, 0.1, 0.4), "X_gfc": ("eps_X", 11, 13, -1, 0.1, 0.4), "RP_gfc": ("eps_RP", 10, 15, +1, 0.01, 0.03),
     "A_gfc": ("eps_A", 11, 14, -1, 0.02, 0.08), "H_comm": ("eps_H", 19, 23, +1, 0.05, 0.2), "RP_sov": ("eps_RP", 22, 29, +1, 0.01, 0.03),
     "MP_0913": ("eta_R", 12, 31, -1, 0.01, 0.05), "MP_1421": ("eta_R", 32, 63, -1, 0.01, 0.05), "H_oil": ("eps_H", 34, 39, -1, 0.05, 0.2),
     "A_covid": ("eps_A", 57, 58, -1, 0.02, 0.08), "RP_covid": ("eps_RP", 57, 59, +1, 0.01, 0.03), "X_covid": ("eps_X", 57, 58, -1, 0.1, 0.4),
     "G_covid": ("eps_G", 57, 63, +1, 0.05, 0.15), "H_energy": ("eps_H", 62, 68, +1, 0.05, 0.2), "MP_2223": ("eta_R", 66, 73, 0, 0.01, 0.04),
     "W_2324": ("eps_W", 68, 75, +1, 0.05, 0.1)}
NOTE = {"X_boom": "world trade boom 2006-07", "X_gfc": "world trade collapse 2008-09", "RP_gfc": "risk premium surge (GFC)",
        "A_gfc": "productivity fall (GFC)", "H_comm": "commodity-price mark-up 2010-11", "RP_sov": "sovereign debt crisis 2011-13",
        "MP_0913": "policy below the rule 2009-13", "MP_1421": "negative rates and asset purchases 2014-21", "H_oil": "oil-price fall 2014-15",
        "A_covid": "COVID lockdowns", "RP_covid": "COVID precautionary saving", "X_covid": "COVID trade fall", "G_covid": "COVID fiscal support",
        "H_energy": "energy-price surge 2021-23", "MP_2223": "2022-23 tightening vs the rule", "W_2324": "wage catch-up 2023-24"}
# the natural-rate shift (validate.py with GZ=1): a persistent fall in r* in the rule and in the Euler and investment
# equations, 2009-13 and 2014-21 (WP2200 eq. 68, the trend-growth term)
GZ = {"GZ_0913": ("rstar", 12, 31, -1, 0.01, 0.04), "GZ_1421": ("rstar", 32, 63, -1, 0.01, 0.04)}
NOTE.update({"GZ_0913": "natural rate lower 2009-13", "GZ_1421": "natural rate lower 2014-21"})
SOURCES = sorted({v[0] for v in W.values()})
LABELS = ["rate", "inflation", "gdp"]


def _win(v: float, qs: int, qe: int) -> str:
    ta, tb = T0 + 30 * qs, T0 + 30 * (qe + 1)
    return f"{v:.8g}*(min(max((time-{ta})/{RAMP},0),1)-min(max((time-{tb})/{RAMP},0),1))"


def lines_for(sizes: dict[str, float]) -> list[str]:
    """E's netlist with the shock sources replaced by the windows (sizes in model units), run to TSTOP. The three
    year-on-year meters (delay(), which ngspice lacks) are dropped: nothing in the economy reads them."""
    lines = [l for l in nl.read_model(MODEL_E) if not re.match(r"B§(GDP_nom_YoY|GDP_real_YoY|HICP_YoY)\s", l)]
    lines = [re.sub(r"^\.tran .*", f".tran 0 {TSTOP} 0 1 startup", l) for l in lines]
    terms: dict[str, list[str]] = {s: [] for s in SOURCES}
    for n, (src, qs, qe, *_r) in W.items():
        v = sizes.get(n, 0.0)
        if abs(v) > 0:
            ta, tb = T0 + 30 * qs, T0 + 30 * (qe + 1)
            terms[src].append(f"{v:.8g}*(min(max((time-{ta})/{RAMP},0),1)-min(max((time-{tb})/{RAMP},0),1))")
    for src, ts in terms.items():
        i = nl._index(lines, f"B§{src} 0 0 ")
        lines[i] = f"B§{src} 0 0 I=" + ("+".join(ts) if ts else "0")
    rs = [_win(sizes[n], qs, qe) for n, (_s, qs, qe, *_r) in GZ.items() if abs(sizes.get(n, 0.0)) > 0]
    if rs:   # as validate.py: the shift enters the rule's level and the real-rate gaps of consumption and investment
        f = "(" + "+".join(rs) + ")"
        sub = {"B_PI n_pi 0 ": f"B_PI n_pi 0 V=R_star+{f}+phi_Pi*(I(pi_C)-pi_bar)+4*phi_Y*I(y_gap)",
               "B§C_star 0 0 ": f"B§C_star 0 0 I=C_tgt*(I(P)/P0)*exp(g_A*time/120)*(1-sig_C*((I(R_Savings)-I(pi_e))-(Rs_ss+{f}-pi_bar)))",
               "B§Firm_incentive_to_invest ": None}
        for head, new in sub.items():
            i = nl._index(lines, head)
            if new is None:
                n1, n2 = lines[i].split()[1:3]
                new = (f"B§Firm_incentive_to_invest {n1} {n2} V=(I(P)/P0)*exp(g_A*time/120)*(I(MPK)-(I(R_retail)-{f}-I(pi_e))"
                       "-pi_bar-120*delta_k-gam_Q*(I(Net_investment)-g_A))")
            lines[i] = new
    return lines


def qpaths(sizes: dict[str, float]) -> np.ndarray:
    """Quarterly rate (%), inflation and real GDP growth (% year on year) 2006Q1-2025Q4: [3, 80]."""
    tr = ng.run_lines(lines_for(sizes), {})
    t = np.asarray(tr["time"], float)
    g = np.arange(0, TSTOP + 1e-9, 1.0)
    r, p, y = (np.interp(g, t, tr[k]) for k in ("I(R)", "I(P)", "I(GDP_real)"))
    out = np.zeros((3, NQ))
    for q in range(NQ):
        k = np.arange(T0 + 30 * q, T0 + 30 * q + 30)
        out[0, q] = 100 * r[k].mean()
        out[1, q] = 100 * (p[k] / p[k - 120] - 1).mean()
        out[2, q] = 100 * (y[k] / y[k - 120] - 1).mean()
    return out


def score(m: np.ndarray, d: np.ndarray) -> dict:
    return {"corr": round(float(np.corrcoef(m, d)[0, 1]), 3), "rmse": round(float(np.sqrt(np.mean((m - d) ** 2))), 3),
            "bias": round(float(np.mean(m - d)), 3)}


def window_paths(sizes: dict[str, float], windows: dict = W) -> dict:
    """Each shock source over 2006-2025 (quarterly means of the plateau windows), model units."""
    t = np.arange(T0, TSTOP, 1.0)
    out = {}
    for src in sorted({v[0] for v in windows.values()}):
        x = np.zeros_like(t)
        for n, (s, qs, qe, *_r) in windows.items():
            if s == src and abs(sizes.get(n, 0)) > 0:
                ta, tb = T0 + 30 * qs, T0 + 30 * (qe + 1)
                x += sizes[n] * (np.clip((t - ta) / RAMP, 0, 1) - np.clip((t - tb) / RAMP, 0, 1))
        out[src] = [round(float(v), 6) for v in x.reshape(NQ, 30).mean(1)]
    return out


def rel_rmse(m: np.ndarray, d: np.ndarray, nq: int = 36) -> float:
    """RMSE 2006Q1-2014Q4 (the WP2200 forecast sample) relative to a flat line at the data's mean over that sample."""
    a, b = m[:nq], d[:nq]
    return round(float(np.sqrt(np.mean((a - b) ** 2)) / np.sqrt(np.mean((b - b.mean()) ** 2))), 3)


def fit_variant(D: np.ndarray, windows: dict, log=print) -> dict:
    wts = [1, 2, 2]
    names = list(windows)
    t0 = time.time()
    base = qpaths({})
    units = []
    for n in names:   # one run at a time: memory
        units.append(qpaths({n: windows[n][4]}))
    level = [True, False, False]   # rate in levels, inflation and GDP demeaned (shape)

    def stack(p):
        return np.concatenate([w * (x if lv else x - x.mean()) for w, x, lv in zip(wts, p, level)])
    J = np.column_stack([stack(u - base) for u in units])
    y = stack(D) - stack(base)
    lo = [(-windows[n][5] if windows[n][3] <= 0 else 0) / windows[n][4] for n in names]
    hi = [(windows[n][5] if windows[n][3] >= 0 else 0) / windows[n][4] for n in names]
    x = lsq_linear(J, y, bounds=(lo, hi)).x
    fit = {n: float(x[i] * windows[n][4]) for i, n in enumerate(names)}
    full = qpaths(fit)
    log(f"{len(names) + 2} runs in {time.time() - t0:.0f} s")
    return {"no_shocks": {l: base[i].round(4).tolist() for i, l in enumerate(LABELS)},
            "fitted": {l: full[i].round(4).tolist() for i, l in enumerate(LABELS)},
            "scores": {"no_shocks": {l: score(base[i], D[i]) for i, l in enumerate(LABELS)},
                       "fitted": {l: score(full[i], D[i]) for i, l in enumerate(LABELS)}},
            "rel_rmse_2006_2014": {l: rel_rmse(full[i], D[i]) for i, l in enumerate(LABELS)},
            "windows": [{"name": n, "source": windows[n][0], "from_q": windows[n][1], "to_q": windows[n][2], "sign": windows[n][3],
                         "max": windows[n][5], "size": round(fit[n], 5), "note": NOTE[n]} for n in names],
            "shock_paths": window_paths(fit, windows)}


def main(log=print) -> dict:
    d = va.data()
    D = np.array([d["series"]["euribor"]["values"], d["series"]["hicp"]["values"], d["series"]["gdp"]["values"]], float)
    res = {"what": "Model E against euro-area data 2006-2025 (method of the thesis's validate.py, run with ngspice)",
           "quarters": d["quarters"], "year": d["year"], "data": {l: D[i].round(4).tolist() for i, l in enumerate(LABELS)},
           "ramp": RAMP, "t0": T0,
           "variants": {"E": fit_variant(D, W, log), "E_shift": fit_variant(D, {**W, **GZ}, log)}}
    OUT.write_text(json.dumps(res, indent=1), encoding="utf-8")
    return res


if __name__ == "__main__":
    r = main(log=lambda s: print(s, flush=True))
    for k, v in r["variants"].items():
        print(k, {l: (x["corr"], x["rmse"]) for l, x in v["scores"]["fitted"].items()}, "rel. RMSE 2006-14", v["rel_rmse_2006_2014"])
