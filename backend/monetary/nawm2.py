"""Model E: NAWM-II (ECB WP2200 / WP944) rewritten as a multiport circuit, read for the validation page.

Model E is an addition next to the lab's own model (netlist.MODEL), not a replacement: the lab keeps designing the rule
on its model, this page shows how NAWM-II's equations were turned into circuit elements and how E did against the data.
Nothing here is simulated; it reads the netlist only:

* every element with the NAWM-II reference the netlist gives it ("* Name: [tag] note"): [NAWM-II] an equation of
  WP2200 / WP944, [approx] the same mechanism in circuit form, [own] no NAWM-II counterpart (circuit plumbing),
  [meas] measurement only,
* the parameters that differ from the lab's model, and the ones only one of the two has,
* the elements only one of the two has.
"""
from __future__ import annotations
import math
import re
from functools import lru_cache
from pathlib import Path

from . import netlist as nl
from . import ngspice as ng

DIR = Path(__file__).resolve().parents[2] / "model" / "nawm2"
MODEL_E = DIR / "Model_Bank_20261211_E_NAWM2.net"
TAGS = ("NAWM-II", "approx", "own", "meas")
_TAG_RE = re.compile(r"^\*\s*([A-Za-z_]\w*):\s*\[(NAWM-II|approx|own|meas)\]\s*(.*)$")
_KIND = {"B": "behavioural source", "L": "inductor", "C": "capacitor", "R": "resistor", "K": "coupling", "V": "source", "I": "source"}


def _elements(lines: list[str]) -> dict[str, str]:
    """{name without the LTspice prefix: kind} of the netlist's circuit elements."""
    out = {}
    for l in lines:
        if not l or l[0] in "*.+" or not l[0].isalpha():
            continue
        tok = l.split()[0]
        out[tok.split("§")[-1]] = _KIND.get(tok[0].upper(), "element")
    return out


def _value(v: float) -> float:
    return float(f"{v:.6g}")


@lru_cache(maxsize=1)
def summary() -> dict:
    e_lines = nl.read_model(MODEL_E)
    base_lines = nl.read_model()
    elems = _elements(e_lines)
    tagged = {}
    for l in e_lines:
        m = _TAG_RE.match(l.strip())
        if m and m.group(1) not in tagged:
            tagged[m.group(1)] = (m.group(2), m.group(3).strip())
    rows = []
    for name, (tag, note) in tagged.items():
        rows.append({"name": name, "tag": tag, "note": note, "kind": elems.get(name, "parameter or signal")})
    rows.sort(key=lambda r: (TAGS.index(r["tag"]), r["name"].lower()))
    counts = {t: sum(r["tag"] == t for r in rows) for t in TAGS}

    pe, pb = ng.parse_params(e_lines), ng.parse_params(base_lines)
    changed = [{"name": k, "base": _value(pb[k]), "e": _value(pe[k])} for k in sorted(pe) if k in pb and abs(pe[k] - pb[k]) > 1e-9 * max(1.0, abs(pb[k]))]
    # the shock events (size and time of event k: mh1, tmh1, ...) are scenario inputs, listed apart
    event = re.compile(r"^t?(mh|mw|rp|mp|g|x|a)\d+$")
    only_e = [{"name": k, "e": _value(pe[k])} for k in sorted(pe) if k not in pb and not event.match(k)]
    events = [{"name": k, "e": _value(pe[k])} for k in sorted(pe) if k not in pb and event.match(k)]
    only_base = [{"name": k, "base": _value(pb[k])} for k in sorted(pb) if k not in pe]
    eb = _elements(base_lines)
    return {
        "model": MODEL_E.name, "base_model": nl.MODEL.name,
        "elements": len(elems), "tagged": rows, "counts": counts,
        "untagged": sorted(n for n in elems if n not in tagged),
        "params": {"changed": changed, "only_e": only_e, "only_base": only_base, "events": events},
        "elements_only_e": sorted(n for n in elems if n not in eb), "elements_only_base": sorted(n for n in eb if n not in elems),
        "elb_used": any("R_ELB" in l for l in e_lines if not l.startswith((".param", "*"))),
    }


# ---------------------------------------------------------------- the schematic of E, for the clickable overview
ASC_E = DIR / "Model_Bank_20261211_E_NAWM2.asc"


def _lines_by_name(lines: list[str]) -> tuple[dict[str, str], dict[str, list[str]]]:
    exprs, nodes = {}, {}
    for l in lines:
        if not l or l[0] in "*.+" or not l[0].isalpha():
            continue
        p = l.split(None, 3)
        exprs[p[0]] = p[3] if len(p) > 3 else ""
        if p[0][0] not in "Kk":
            nodes[p[0]] = p[1:3]
    return exprs, nodes


@lru_cache(maxsize=1)
def schematic_map() -> dict:
    """E's own LTspice drawing (wires, boxes, labels, elements) with each element's expression and NAWM-II tag, and
    which elements read it and which it reads (I(x) / V(node) in the expressions)."""
    from . import schematic as sch
    d = sch.parse(ASC_E)
    lines = nl.read_model(MODEL_E)
    exprs, nodes = _lines_by_name(lines)
    tags = {r["name"]: r for r in summary()["tagged"]}
    refs = {s["ref"].lower(): s["ref"] for s in d["symbols"]}
    reads = {}
    for s in d["symbols"]:
        e = exprs.get(s["name"], "")
        reads[s["ref"]] = sorted({refs[r.strip().lower()] for r in re.findall(r"(?<![A-Za-z0-9_])[Ii]\(([^()]+)\)", e)
                                  if r.strip().lower() in refs and refs[r.strip().lower()] != s["ref"]})
    read_by = {}
    for a, rs in reads.items():
        for b in rs:
            read_by.setdefault(b, []).append(a)
    xs = [v for w in d["wires"] for v in (w[0], w[2])] + [s["x"] for s in d["symbols"]]
    ys = [v for w in d["wires"] for v in (w[1], w[3])] + [s["y"] for s in d["symbols"]]
    els = []
    for s in d["symbols"]:
        t = tags.get(s["ref"])
        els.append({"name": s["name"], "ref": s["ref"], "symbol": s["symbol"], "kind": s["kind"], "rot": s["rot"],
                    "x": s["x"], "y": s["y"], "pins": s["pins"], "sector": s["sector"],
                    "expr": exprs.get(s["name"], s["value"]), "nodes": nodes.get(s["name"], []),
                    "tag": t["tag"] if t else None, "note": t["note"] if t else "",
                    "reads": reads.get(s["ref"], []), "read_by": sorted(read_by.get(s["ref"], []))})
    return {"bounds": [min(xs) - 200, min(ys) - 200, max(xs) + 200, max(ys) + 200], "wires": d["wires"],
            "flags": [f for f in d["flags"] if f["name"] != "0"], "grounds": [f for f in d["flags"] if f["name"] == "0"],
            "rects": d["rects"], "texts": [t for t in d["texts"] if not t["directive"] and t["size"] >= 2],
            "elements": els}


# ---------------------------------------------------------------- E's shocks and their shapes
# id in the netlist, parameter prefix of its events, name, NAWM-II rho and sigma (WP2200 Tables 4 and 6; None = iid or
# not in the tables), what it means
SHOCKS_E = [
    ("eps_H", "mH", "Price mark-up ε_H", 0.59, 0.13, "Firms raise the price over marginal cost: the reset price P_target × (1 + ε_H)."),
    ("eps_W", "mW", "Wage mark-up ε_W", 0.68, 0.10, "Workers ask more over the marginal rate of substitution: W_target × (1 + ε_W)."),
    ("eps_RP", "RP", "Domestic risk premium ε_RP", 0.97, 0.14, "A wedge between the policy rate and the rate households save at: R_D = R + ε_RP. NAWM-II's main driver of the 2008-09 fall."),
    ("eta_R", "MP", "Monetary policy η_R", None, 0.11, "The rate above its rule for one quarter: R = rule + η_R. In NAWM-II it has no persistence, so in the circuit it is a one-quarter block."),
    ("eps_G", "G", "Government consumption ε_G", 0.90, None, "Public spending above its trend: G_real0 × trend × (1 + ε_G). ρ 0.90 assumed (the tables give an AR model)."),
    ("eps_X", "X", "Export preference ε_X", 0.88, 7.97, "Foreigners buy more euro-area goods: exports X_g × (1 + ε_X)."),
    ("eps_A", "A", "Transitory technology ε_A", 0.92, 1.00, "More output from the same capital and labour: Y × (1 + ε_A), and fewer hours needed."),
]
RAMP = 3.0   # the netlist's onset: min(max((t - t_k)/3, 0), 1)


@lru_cache(maxsize=1)
def shocks() -> dict:
    """Each shock of E: where it enters, its NAWM-II persistence and the circuit's, one innovation's shape (circuit, on a
    fine grid, against NAWM-II's AR(1) at the quarters) and the events the netlist schedules, with the resulting path."""
    import numpy as np
    lines = nl.read_model(MODEL_E)
    p = ng.parse_params(lines)
    exprs, _ = _lines_by_name(lines)
    t_stop = 3600.0
    for l in lines:
        if l.lower().startswith(".tran"):
            t_stop = float(ng.parse_params([f".param x={l.split()[2]}"])["x"]) if len(l.split()) > 2 else t_stop
    q = np.arange(0, 20.001, 0.05)   # quarters after the innovation
    out = []
    for sid, pre, name, rho, sigma, what in SHOCKS_E:
        tau_name = {"mH": "tau_mh", "mW": "tau_mw", "RP": "tau_rp", "G": "tau_g", "X": "tau_x", "A": "tau_a"}.get(pre)
        tau = float(p[tau_name]) if tau_name and tau_name in p else None
        ramp = np.clip(q * 30 / RAMP, 0, 1)
        if tau is None:   # i.i.d.: a one-quarter plateau
            shape = ramp - np.clip((q * 30 - 30) / RAMP, 0, 1)
            nawm = [1.0] + [0.0] * 20
        else:
            shape = ramp * np.exp(-q * 30 / tau)
            nawm = [rho ** k for k in range(21)]
        enters = [{"element": n.split("§")[-1], "expr": e} for n, e in exprs.items() if re.search(rf"I\({sid}\)", e, re.I) and n.split("§")[-1] != sid]
        events = []
        for k in range(1, 20):
            size, at = p.get(f"{pre}{k}".lower()), p.get(f"t{pre}{k}".lower())
            if size is None or at is None:
                break
            events.append({"k": k, "size": float(size), "t": float(at)})
        t = np.arange(0, t_stop + 1e-9, 2.0)
        path = np.zeros_like(t)
        for ev in events:
            on = np.clip((t - ev["t"]) / RAMP, 0, 1)
            if tau is None:
                path += ev["size"] * (on - np.clip((t - ev["t"] - 30) / RAMP, 0, 1))
            else:
                path += ev["size"] * np.exp(-np.maximum(t - ev["t"], 0) / tau) * on
        half = None if tau is None else tau * math.log(2) / 30
        out.append({"id": sid, "name": name, "what": what, "rho": rho, "sigma": sigma, "tau": tau,
                    "half_life_q": half, "iid": tau is None,
                    "shape": {"q": q[::2].round(3).tolist(), "circuit": shape[::2].round(5).tolist(), "nawm": nawm},
                    "enters": enters, "events": events, "active": any(abs(e["size"]) > 0 for e in events),
                    "path": {"years": (t / 120).round(4).tolist(), "values": path.round(6).tolist()}})
    return {"t_stop": t_stop, "scenario_start": 2400.0, "shocks": out}


# ---------------------------------------------------------------- E in the lab's own map (the original page's figure)
def run_lines_e(t_stop: float) -> list[str]:
    """E's netlist for ngspice, run to t_stop: without the three year-on-year meters (delay(), which ngspice lacks;
    nothing in the economy reads them)."""
    lines = [l for l in nl.read_model(MODEL_E) if not re.match(r"B§(GDP_nom_YoY|GDP_real_YoY|HICP_YoY)\s", l)]
    return [re.sub(r"^\.tran .*", f".tran 0 {t_stop:g} 0 0.05 startup", l) for l in lines]


@lru_cache(maxsize=1)
def _start_currents() -> dict[str, float]:
    """I(element) of E at t = 0 (its initial state): the directions of the flows between the agents."""
    tr = ng.run_lines(run_lines_e(2.0), {})
    return {k: float(v[0]) for k, v in tr.items() if k.startswith("I(")}


@lru_cache(maxsize=1)
def model_map_e() -> dict:
    """Model E in the format of the lab's map (schematic.model_map): the same figure, colours and clicks."""
    from . import schematic as sch
    m = sch.model_map(ASC_E, nl.read_model(MODEL_E), _start_currents())
    tags = {r["name"]: r for r in summary()["tagged"]}
    for e in m["elements"]:
        t = tags.get(e["ref"])
        e["nawm"] = {"tag": t["tag"], "note": t["note"]} if t else None
    return m


def dashboard_e() -> list[dict]:
    from . import schematic as sch
    return sch.dashboard(model_map_e(), set())
