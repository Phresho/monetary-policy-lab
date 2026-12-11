"""Model E's run for the NAWM-II page's map: the validation run (nawm2_validation.py) with its fitted shaped disturbances
(model E with the natural-rate shift), shown over 2001-2025 like the lab's validation runs (2001 = t 0, 2006Q1 = t 600,
t_stop 3000), so the map's time bar, dots and charts work as on the lab page. One run, cached."""
from __future__ import annotations
import json
from functools import lru_cache

import numpy as np

from . import ngspice as ng
from . import nawm2_validation as nv

SHIFT = nv.T0 - 600          # 2001 = t 0 on the page (the run itself starts 20 years before 2006)
T_STOP = float(nv.TSTOP - SHIFT)
UPY = 120.0


def fitted_sizes(variant: str = "E_shift") -> dict[str, float]:
    v = json.loads(nv.OUT.read_text(encoding="utf-8"))["variants"][variant]
    return {w["name"]: w["size"] for w in v["windows"]}


@lru_cache(maxsize=1)
def traces() -> dict[str, np.ndarray]:
    tr = ng.run_lines(nv.lines_for(fitted_sizes()), {})
    t = np.asarray(tr["time"], float)
    keep = t >= SHIFT - 1e-9
    out = {k: np.asarray(v, float)[keep] for k, v in tr.items() if k == "time" or k.startswith(("I(", "V("))}
    out["time"] = t[keep] - SHIFT
    return out


def grid(step: float = 1.0) -> np.ndarray:
    return np.arange(0.0, T_STOP + 1e-9, step)


def element_trace(element: str) -> dict:
    tr = traces()
    want = element.lower() if element.upper().startswith("V(") else f"i({element.split('§')[-1].lower()})"
    hit = next((k for k in tr if k.lower() == want), None)
    if hit is None:
        raise KeyError(f"no trace for {element}")
    t = grid()
    return {"element": element, "trace": hit, "years": (t / UPY).round(5).tolist(),
            "values": [round(float(v), 8) for v in np.interp(t, tr["time"], tr[hit])]}


def wire_currents() -> dict:
    from . import wireflow, nawm2
    return wireflow.currents_of(wireflow.topology(str(nawm2.ASC_E), str(nawm2.MODEL_E)), traces(), T_STOP)


def dashboard_values() -> dict:
    from . import nawm2
    tr = traces()
    low = {k.lower(): k for k in tr}
    t = grid(4.0)
    series = {}
    for d in nawm2.dashboard_e():
        k = low.get(f"i({d['ref'].lower()})")
        if k is not None:
            series[d["name"]] = [round(float(v), 8) for v in np.interp(t, tr["time"], tr[k])]
    return {"years": (t / UPY).round(5).tolist(), "series": series}
