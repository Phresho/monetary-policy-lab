"""Economic shocks: the NAWM-II structural shocks as shaped, deterministic disturbances at named ports of the model.

Source: Documents/Thesis/Shocks_NAWM-II_2008_GFC.md (shock catalogue, part 1: the 2008/09 crisis). Each shock has
a state x (the voltage of node n_sh_<id>) that enters the circuit at its port. Persistent shocks follow the AR(1)
process of NAWM-II (WP2200 sec. 3.1.2) as its circuit equivalent, a current source charging C = 1 that leaks through
R = tau_rho:

    dx/dt = u(t) - x / tau_rho,   tau_rho = -30 / ln(rho) time units   (30 time units = one NAWM-II quarter)

The innovation u is a smooth plateau (no Gaussian draws): total charge A over a window of Tw time units, edges
smoothed over w time units,

    u(t) = A/Tw * [0.5(1 + tanh((t - t_on)/w)) - 0.5(1 + tanh((t - t_on - Tw)/w))]

so one innovation of A = 1 sigma in one quarter is one NAWM-II innovation. Serially uncorrelated (iid) shocks have no
capacitor: x itself is the plateau, A during the window. A reversal is a second window with the opposite sign.

Units (my assumption, see the catalogue's note that the sizes must be calibrated): NAWM-II sigmas are in percent of
quarterly rates or levels. A rate wedge of 1 sigma is sigma x 0.04 as an annual fraction (quarterly % -> annual), a
level shock sigma x 0.01 (a fraction). Shocks without a sigma (foreign variables) are entered in % (or pp).

The ports are those of Model_Bank_20261210_Changes (the catalogue's table refers to the 3 Dec drawing). Shocks
6, 11, 13, 18, 22 and 23 have no port yet (CATALOGUE[...]["port"] is None): they need a transitory/permanent
technology split, export prices, government consumption as a series source, trend-growth perception and split foreign
rates.
"""
from __future__ import annotations
import math
import re

# id, number in the catalogue, name, group, rho (WP2200 posterior mode, Tables 4 and 6), rho v1.5 (Annex 3 Table 2;
# None: same), sigma (%), unit of the size entered ("sigma", "%", "pp"), model units per entered unit, kind
# ("ar" or "iid"), the port (text) and what it does. rho None for iid; for the foreign shocks rho is assumed.
_ROWS = [
    ("rp", 1, "Domestic risk premium", "Financial", 0.97, None, 0.14, "sigma", 0.04, "ar",
     "R_D, R_Savings, Short_term_govBonds_Incentive, R_wholesale",
     "Wedge between the policy rate and the deposit, savings, short-bond and wholesale rates: I(R) -> I(R) + x."),
    ("rpf", 2, "External risk premium", "Financial", 0.99, None, 0.13, "sigma", 0.04, "ar",
     "Incentive_foreign_bonds", "Less pull toward foreign bonds (UIP wedge): incentive - x."),
    ("theta", 3, "Survival rate of wholesale banks", "Financial", 0.81, None, 5.12, "sigma", 0.01, "ar",
     "B_NW, Dividends", "Bankers exit less: payout out of net worth div_leak -> div_leak (1 - x)."),
    ("md", 4, "Retail bank mark-down", "Financial", 0.72, 0.90, 1.22, "sigma", 0.01, "ar",
     "R_ret_target", "Wider lending spread: retail rate target + x (1 sigma read as 1.22 pp, annual)."),
    ("gz", 5, "Permanent technology (trend growth)", "Technology", 0.94, None, 0.07, "sigma", 0.04, "ar",
     "Domestic_Production", "Growth of labour-augmenting technology: exp(g_A t/120) -> exp(g_A t/120 + Z), Z = integral of x/120."),
    ("tfp", 7, "Transitory technology (TFP)", "Technology", 0.92, None, 1.00, "sigma", 0.01, "ar",
     "Domestic_Production", "Production x (1 + x)."),
    ("inv", 8, "Investment-specific technology", "Technology", 0.91, 0.62, 0.25, "sigma", 0.01, "ar",
     "Investment_goods", "Capital goods per euro of investment x (1 + x) (K' = (1 - delta) K + eps_I I)."),
    ("mw", 9, "Wage mark-up", "Mark-up", 0.68, None, 0.10, "sigma", 0.01, "ar",
     "W_target", "Wage mark-up phi_W -> phi_W (1 + x)."),
    ("mph", 10, "Domestic price mark-up", "Mark-up", 0.59, None, 0.13, "sigma", 0.01, "ar",
     "P_target", "The price firms aim at: P_target x (1 + x) (the price-setting block of the 10 Dec 2026 model)."),
    ("mpim", 12, "Import price mark-up", "Mark-up", 0.50, None, 1.10, "sigma", 0.01, "ar",
     "B_imp_pay, P_target", "Import payments x (1 + x); the households' price target by the import share of their goods."),
    ("im", 14, "Import demand", "Demand", 0.85, 0.58, 6.49, "sigma", 0.01, "ar",
     "Goods_Imported", "Imported goods x (1 + x)."),
    ("ex", 15, "Export preference", "Demand", 0.88, None, 7.97, "sigma", 0.01, "ar",
     "Goods_Exported", "Exported goods x (1 + x)."),
    ("mpr", 16, "Monetary policy (rate) shock", "Policy", None, None, 0.11, "sigma", 0.04, "iid",
     "B§R", "The policy rate deviates from the rule (or the given path) by x: a controller disturbance, not a plant one. "
     "Added after the rate smoothing R15 C8, which would otherwise filter it out."),
    ("pio", 17, "Perceived inflation objective", "Perception", None, None, 0.03, "sigma", 0.04, "iid",
     "B_index, B_P_index", "Wage and price indexation to (1 - chi)(pi_bar + x)."),
    ("fd", 19, "Foreign demand (world trade)", "Foreign", 0.88, None, None, "%", 0.01, "ar",
     "Goods_Exported", "Exported goods x (1 + x); rho of shock 15 until the SVAR is looked up."),
    ("pf", 20, "Foreign prices", "Foreign", 0.90, None, None, "%", 0.01, "ar",
     "B_imp_pay, P_target", "Import payments x (1 + x); the households' price target by the import share of their goods. rho = 0.9 assumed (SVAR not looked up)."),
    ("rf", 21, "Foreign short-term interest rate", "Foreign", 0.90, None, None, "pp", 0.01, "ar",
     "R_for", "R_for + x. rho = 0.9 assumed (SVAR not looked up)."),
    ("oil", 24, "Oil price", "Foreign", 0.90, None, None, "%", 0.01, "ar",
     "B_imp_pay, P_target", "Import payments x (1 + 0.157 x) (oil share in import costs 0.157); the price target by the import share times 0.157. rho = 0.9 assumed."),
]
_MISSING = [
    (6, "Permanent technology, transitory component", "Technology", "iid", "needs the level/growth split of trend technology"),
    (11, "Export price mark-up", "Mark-up", "0.41", "export volume has no price yet"),
    (13, "Government consumption", "Demand", "AR (rho not in the tables)", "needs a series source in the Government_Spending loop"),
    (18, "Perceived trend growth", "Perception", "iid", "no perceived trend growth in the model"),
    (22, "Foreign long-term interest rate", "Foreign", "SVAR", "same port as 21 until short and long foreign rates are split"),
    (23, "Competitors' export prices", "Foreign", "SVAR", "export prices are not modelled"),
]


def tau_of(rho: float | None) -> float | None:
    return None if rho is None else -30.0 / math.log(rho)


def catalogue(vintage: str = "wp2200") -> list[dict]:
    out = []
    for sid, num, name, group, rho, rho15, sigma, unit, per, kind, port, how in _ROWS:
        r = rho15 if (vintage == "v1.5" and rho15 is not None) else rho
        tau = tau_of(r)
        out.append({"id": sid, "number": num, "name": name, "group": group, "rho": r, "rho_wp2200": rho, "rho_v15": rho15,
                    "sigma": sigma, "unit": unit, "per_unit": per * (sigma if unit == "sigma" else 1.0), "kind": kind,
                    "tau": None if tau is None else round(tau, 3),
                    "half_life_q": None if r is None else round(math.log(0.5) / math.log(r), 2),
                    "assumed_rho": group == "Foreign", "port": port, "how": how, "node": f"n_sh_{sid}"})
    for num, name, group, rho, why in _MISSING:
        out.append({"id": None, "number": num, "name": name, "group": group, "rho": None, "rho_text": rho, "port": None, "how": why})
    return sorted(out, key=lambda c: c["number"])


SHOCKS = {c["id"]: c for c in catalogue() if c["id"]}


def _plateau(t_on: float, tw: float) -> str:
    return (f"(0.5*(1+tanh((time-{t_on:.10g})/w_sh))-0.5*(1+tanh((time-{t_on + tw:.10g})/w_sh)))")


def _line(lines: list[str], name: str) -> int:
    hits = [i for i, l in enumerate(lines) if l.split(" ", 1)[0] == name]
    if len(hits) != 1:
        raise ValueError(f"shock port {name}: expected one line, found {len(hits)}")
    return hits[0]


def _sub(lines: list[str], name: str, old: str, new: str) -> None:
    i = _line(lines, name)
    if lines[i].count(old) != 1:
        raise ValueError(f"shock port {name}: expected {old!r} once in {lines[i]!r}")
    lines[i] = lines[i].replace(old, new)


def _append(lines: list[str], name: str, text: str) -> None:
    i = _line(lines, name)
    lines[i] = lines[i].rstrip() + text


# Import prices reach the households' price level through the share of imports in the goods left for them (10 Dec 2026
# model: P_target = L_cons / HH_goods_supply has no import price of its own; about 0.24 at the start)
IMPORT_SHARE = "I(Goods_Imported)/max(I(HH_goods_supply),1m)"


def _port(lines: list[str], sid: str) -> None:
    x = f"V(n_sh_{sid})"
    if sid == "rp":
        _sub(lines, "B§R_D", "I = I(R)", f"I = I(R)+{x}")
        _sub(lines, "B§R_Savings", "max(I(R)-R_mkup", f"max(I(R)+{x}-R_mkup")
        _sub(lines, "B§Short_term_govBonds_Incentive", "V = I(R)", f"V = I(R)+{x}")
        _sub(lines, "B§R_wholesale", "I=I(R)+s0", f"I=I(R)+{x}+s0")
    elif sid == "rpf":
        _append(lines, "B§Incentive_foreign_bonds", f"-{x}")
    elif sid == "theta":
        _sub(lines, "B_NW", "-div_leak*I(B_NW)", f"-div_leak*(1-{x})*I(B_NW)")
        _sub(lines, "B§Dividends", "div_leak*I(B_NW)", f"div_leak*(1-{x})*I(B_NW)")
    elif sid == "md":
        _append(lines, "B§R_ret_target", f"+{x}")
    elif sid == "gz":
        _sub(lines, "B§Domestic_Production", "exp(g_A*time/120)", "exp(g_A*time/120+I(Z_perm))")
        lines.insert(_line(lines, "B§Domestic_Production") + 1, f"B§Z_perm 0 0 I=idt({x}/120,0)")
    elif sid == "tfp":
        _sub(lines, "B§Domestic_Production", "I=Y_ss*", f"I=(1+{x})*Y_ss*")
    elif sid == "inv":
        _sub(lines, "B§Investment_goods", "I=I(Investment)", f"I=(1+{x})*I(Investment)")
    elif sid == "mw":
        _sub(lines, "B§W_target", "I=phi_W*", f"I=phi_W*(1+{x})*")
    elif sid == "mph":
        _append(lines, "B§P_target", f"*(1+{x})")
    elif sid in ("mpim", "pf"):
        _append(lines, "B_imp_pay", f"*(1+{x})")
        _append(lines, "B§P_target", f"*(1+{IMPORT_SHARE}*{x})")
    elif sid == "oil":
        _append(lines, "B_imp_pay", f"*(1+0.157*{x})")
        _append(lines, "B§P_target", f"*(1+{IMPORT_SHARE}*0.157*{x})")
    elif sid == "im":
        _append(lines, "B§Goods_Imported", f"*(1+{x})")
    elif sid in ("ex", "fd"):
        _append(lines, "B§Goods_Exported", f"*(1+{x})")
    elif sid == "mpr":
        _append(lines, "B§R", f"+{x}")
    elif sid == "pio":
        _sub(lines, "B_index", "(1-chi_W)*pi_bar", f"(1-chi_W)*(pi_bar+{x})")
        _sub(lines, "B_P_index", "(1-chi_H)*pi_bar", f"(1-chi_H)*(pi_bar+{x})")
    elif sid == "rf":
        _append(lines, "B§R_for", f"+{x}")
    else:
        raise ValueError(f"unknown shock {sid}")


def catalogue_with(vintage: str = "wp2200", tau_factor: dict | None = None) -> dict:
    """The catalogue by id, with the persistence of some shocks scaled: tau -> tau x factor (rho -> rho^(1/factor)).
    NAWM-II's AR(1) coefficients are posterior modes, not exact; the 2006-2025 fit may move them a little (fit.py)."""
    cat = {c["id"]: dict(c) for c in catalogue(vintage) if c["id"]}
    for sid, f in (tau_factor or {}).items():
        if sid in cat and cat[sid]["tau"] is not None:
            cat[sid]["tau"] = cat[sid]["tau"] * float(f)
            cat[sid]["rho"] = math.exp(-30.0 / cat[sid]["tau"])
    return cat


def apply(lines: list[str], windows: list, vintage: str = "wp2200", smooth: float = 5.0, tau_factor: dict | None = None) -> list[str]:
    """Add the shock states and their ports for the windows (objects with shock, size, start, length; start and length
    in time units, size in the shock's unit). Returns the ids of the shocks used. Without windows nothing changes."""
    if not windows:
        return []
    cat = catalogue_with(vintage, tau_factor)
    by: dict[str, list] = {}
    for w in windows:
        if w.shock not in cat:
            raise ValueError(f"unknown shock {w.shock}")
        by.setdefault(w.shock, []).append(w)
    new: list[str] = []
    for sid, ws in by.items():
        c = cat[sid]
        terms = "+".join(f"({w.size * c['per_unit']:.10g})*{_plateau(w.start, w.length)}" for w in ws)
        node = c["node"]
        if c["kind"] == "iid":
            new.append(f"B§sh_{sid} {node} 0 V={terms}")
        else:
            rate = "+".join(f"({w.size * c['per_unit'] / w.length:.10g})*{_plateau(w.start, w.length)}" for w in ws)
            new += [f"B§u_{sid} 0 {node} I={rate}", f"C_sh_{sid} {node} 0 1", f"R_sh_{sid} {node} 0 {c['tau']:.10g}"]
        _port(lines, sid)
    i = next(k for k, l in enumerate(lines) if l.startswith(".tran"))
    lines[i:i] = new + [f".param w_sh={smooth:.10g}"]
    return list(by)


# ---------------------------------------------------------------- the 2008/09 scenario (catalogue section 4.3)
GFC_T0 = 480.0   # Lehman (mid-September 2008) at model year 4: the model's own first-year swing has settled by then


def gfc2008(t0: float = GFC_T0) -> list[dict]:
    """The deterministic 2008/09 scenario of the catalogue (section 4.3): signs and timing from the WP2200 narrative,
    sizes are the catalogue's starting values (placeholders to be tuned to the data targets), except foreign demand,
    whose fall is set so export volumes fall 12 % in 2009 (yearly average over 2008; exports are X_g (1 + x), so this
    is exact: -23 % then +15 %, 2/3 of the fall)."""
    q = 30.0
    return [
        {"shock": "fd", "size": -23.0, "start": t0, "length": 2 * q, "note": "world trade collapse (2008Q4-2009Q1): exports -12 % in 2009, -20 % at the trough"},
        {"shock": "fd", "size": 15.0, "start": t0 + 3 * q, "length": 2 * q, "note": "recovery (2009Q3-Q4), about 2/3 of the fall"},
        {"shock": "rp", "size": 3.0, "start": t0, "length": 2 * q, "note": "risk premium surge (3 sigma)"},
        {"shock": "rp", "size": -3.0, "start": t0 + 3 * q, "length": 2 * q, "note": "turnaround"},
        {"shock": "md", "size": 1.0, "start": t0 - 3 * q, "length": 5 * q, "note": "lending spread widens (2008Q1-2009Q1)"},
        {"shock": "md", "size": -1.0, "start": t0 + 3 * q, "length": 2 * q, "note": "spread narrows"},
        {"shock": "inv", "size": -1.5, "start": t0, "length": 5 * q, "note": "weak investment (lasting)"},
        {"shock": "gz", "size": -1.0, "start": t0, "length": 5 * q, "note": "slower trend growth (lasting)"},
        {"shock": "mpr", "size": 1.0, "start": t0, "length": 2 * q, "note": "policy tighter than the rule right after the crisis"},
        {"shock": "mw", "size": 1.0, "start": t0 + 3 * q, "length": 4 * q, "note": "wages adjust too little in the recovery"},
    ]


TARGETS = [   # catalogue section 4.2: validation targets, not inputs
    {"key": "gdp_2009", "label": "Real GDP growth 2009", "value": -4.1, "unit": "%", "source": "Banco de España, Annual Report 2009"},
    {"key": "exports_2009", "label": "Export volumes 2009 (world merchandise trade)", "value": -12.0, "unit": "%", "source": "WTO, International Trade Statistics 2010"},
    {"key": "rate_cut", "label": "Policy rate cut Oct 2008 - May 2009", "value": -325.0, "unit": "bp", "source": "ECB Monthly Bulletin, June 2009"},
]


def year_growth(t, y, t0: float, year: int) -> float:
    """Growth (%) of the yearly average of y in calendar year 2008 + year over the year before, with t0 = Lehman
    (end of 2008Q3): 2009 is t0 + 30 .. t0 + 150."""
    import numpy as np
    t = np.asarray(t, float); y = np.asarray(y, float)
    a = t0 + 30 + 120 * (year - 1)
    cur = y[(t >= a) & (t < a + 120)].mean(); prev = y[(t >= a - 120) & (t < a)].mean()
    return float(100 * (cur / prev - 1))


def gfc_measures(t, run_series: dict, t0: float) -> dict:
    """The model's values for the TARGETS (t in time units; series by trace name, in the run's display units)."""
    import numpy as np
    t = np.asarray(t, float)
    r = np.asarray(run_series["I(R)"], float)
    before = r[(t >= t0 - 30) & (t <= t0)].max()
    after = r[(t >= t0) & (t <= t0 + 240)].min()
    return {"gdp_2009": year_growth(t, run_series["I(GDP_real)"], t0, 1),
            "exports_2009": year_growth(t, run_series["I(Goods_Exported)"], t0, 1),
            "rate_cut": float(100 * (after - before))}


def shape(windows: list, vintage: str = "wp2200", smooth: float = 5.0, t_stop: float = 1600.0, dt: float = 0.25,
          tau_factor: dict | None = None) -> dict:
    """The shock states x(t) of the windows without running the model: the same plateau innovation and RC (AR(1))
    circuit as apply(), integrated exactly per step (x' = u - x/tau: x <- x e^(-dt/tau) + u tau (1 - e^(-dt/tau)), u at the
    step's middle). iid shocks are the plateau itself. Returns {id: x on the grid t (model units)} and the
    innovation rate u of each shock (model units per time unit)."""
    import numpy as np
    cat = catalogue_with(vintage, tau_factor)
    t = np.arange(0.0, t_stop + 1e-9, dt)
    tm = t + dt / 2

    def plateau(tt, t_on, tw):
        return 0.5 * (1 + np.tanh((tt - t_on) / smooth)) - 0.5 * (1 + np.tanh((tt - t_on - tw) / smooth))
    states, rates = {}, {}
    for w in windows:
        sid = w["shock"] if isinstance(w, dict) else w.shock
        if sid not in cat:
            raise ValueError(f"unknown shock {sid}")
    for sid in dict.fromkeys(w["shock"] if isinstance(w, dict) else w.shock for w in windows):
        c = cat[sid]
        ws = [w if isinstance(w, dict) else w.model_dump() for w in windows]
        ws = [w for w in ws if w["shock"] == sid]
        if c["kind"] == "iid":
            x = sum(w["size"] * c["per_unit"] * plateau(t, w["start"], w["length"]) for w in ws)
            u = np.zeros_like(t)
        else:
            u_mid = sum(w["size"] * c["per_unit"] / w["length"] * plateau(tm, w["start"], w["length"]) for w in ws)
            a = math.exp(-dt / c["tau"])
            x = np.zeros_like(t)
            for k in range(1, len(t)):
                x[k] = x[k - 1] * a + u_mid[k - 1] * c["tau"] * (1 - a)
            u = sum(w["size"] * c["per_unit"] / w["length"] * plateau(t, w["start"], w["length"]) for w in ws)
        states[sid], rates[sid] = np.asarray(x, float), np.asarray(u, float)
    return {"t": t, "states": states, "rates": rates}
