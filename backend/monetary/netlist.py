"""Builds run netlists from the unchanged LTspice model (model/Model_Bank_20261209_loans_units.net).

The model file is never edited. Each option replaces exact, asserted lines, so a change in the source netlist
fails loudly instead of silently altering the run (same approach as backend/housing/netlist.py).
"""
from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
import re

MODEL = Path(__file__).resolve().parents[2] / "model" / "Model_Bank_20261209_loans_units.net"   # the cleaned-up drawing (more room for the web map)
# Start values of idt() that read a signal: in a steady-start run CPI_filtered starts at I(CPI) (set_steady_start); the
# value is the start guess, steady.steady_start replaces it by the inflation the economy starts with.
IC_SIGNALS = {"I(CPI)": 0.019}
R_PRE = 0.039   # the netlist's rate before its step (NAWM-II steady-state policy rate, WP2200 sec. 3.2)

R_OPEN = "B§R 0 0 I =if(time<400, 0.039, 0.034)"
PI_OLD = ("B_PI n_pi 0 V =max(-0.005,R_star+ Kp*(I(CPI_filtered)-I(Target_CPI))"
          "+limit(Ki*idt((I(CPI_filtered)-I(Target_CPI))*(time>t_start)), -0.03, 0.03)"
          "+limit(Kd*ddt(I(CPI_filtered)-I(Target_CPI))*(time>t_start), -0.02, 0.02))")


# Display-only sources of the drawing that ngspice cannot run: the year-on-year GDP growth uses LTspice's delay(),
# which ngspice's B sources do not have. The app computes the same quantity from the run (scenario.yoy).
LTSPICE_ONLY = ("B§GDP_nom_YoY ", "B§GDP_real_YoY ")


def read_model(path: Path = MODEL) -> list[str]:
    lines = path.read_text(encoding="utf-8").replace("\r\n", "\n").split("\n")
    return [l for l in lines if not l.startswith(LTSPICE_ONLY)]


def write_netlist(lines: list[str], path: Path) -> None:
    path.write_text("\n".join(lines), encoding="utf-8")


def _index(lines: list[str], prefix: str) -> int:
    hits = [i for i, line in enumerate(lines) if line.startswith(prefix)]
    if len(hits) != 1:
        raise ValueError(f"expected one line starting {prefix!r}, found {len(hits)}")
    return hits[0]


def _replace(lines: list[str], old: str, new: str) -> None:
    i = _index(lines, old.split(" ")[0] + " ")
    if lines[i] != old:
        raise ValueError(f"{old.split()[0]} changed in the model: {lines[i]!r}")
    lines[i] = new


def set_param(lines: list[str], name: str, value: float) -> None:
    """Change one .param value in place (name=value inside a .param line, case-insensitive)."""
    pat = re.compile(rf"(?<![\w])({re.escape(name)}\s*=\s*)(\{{[^}}]*\}}|\S+)", re.I)
    hits = [i for i, l in enumerate(lines) if l.lower().startswith(".param") and pat.search(l)]
    if len(hits) != 1:
        raise ValueError(f"expected parameter {name} once, found {len(hits)}")
    i = hits[0]
    lines[i] = pat.sub(lambda m: f"{m.group(1)}{value:.10g}", lines[i], count=1)


def set_constant(lines: list[str], ref: str, value: float) -> None:
    """Give a constant behavioural source (B§ref n1 n2 I=<number>) a new value."""
    pat = re.compile(rf"^(B§{re.escape(ref)}\s+\S+\s+\S+\s+I\s*=\s*)[-+]?[0-9.]+(?:[eE][-+]?\d+)?\s*$")
    hits = [i for i, l in enumerate(lines) if pat.match(l.strip())]
    if len(hits) != 1:
        raise ValueError(f"expected one constant source {ref}, found {len(hits)}")
    i = hits[0]
    lines[i] = pat.sub(lambda m: f"{m.group(1)}{value:.10g}", lines[i].strip())


@dataclass(frozen=True)
class Policy:
    closed: bool = False           # False: the netlist's exogenous rate path (0.039, 0.034 from t = 400)
    kp: float | None = None        # None: the netlist's value
    ki: float | None = None
    kd: float | None = None
    # "netlist": the expression as written (Kd * ddt(error), a raw derivative, from t_start).
    # "filtered": Kd * s/(1 + s*tau_d) on the error, from t_start: D = Kd*(e - x)/tau_Dfilt with x' = (e - x)/tau_Dfilt, the
    # filter state x in an extra element B§PI_D. A raw derivative (ddt, or the exact d CPI_filtered/dt) closes an
    # algebraic loop: n_pi -> dR/dt -> capacitor currents -> d ln P/dt -> CPI -> n_pi in the same instant; LTspice's
    # time step collapsed at t_start (t = 120.108, steps of 1.7e-13 s) with both.
    derivative: str = "netlist"
    tau_d: float = 1.0             # derivative filter time constant (time units), "filtered" only


def set_policy(lines: list[str], p: Policy) -> None:
    """Open loop: B§R as in the netlist. Closed loop: B§R follows the smoothed policy rate V(n_rate) from t_start on
    (before t_start the netlist's 0.039)."""
    if p.closed:
        _replace(lines, R_OPEN, f"B§R 0 0 I =if(time<t_start, {R_PRE:g}, V(n_rate))")
    for name, value in (("Kp", p.kp), ("Ki", p.ki), ("Kd", p.kd)):
        if value is not None:
            set_param(lines, name, value)
    if p.derivative == "filtered":
        _replace(lines, PI_OLD, PI_FILTERED)
        i = _index(lines, "B_PI ")
        lines.insert(i + 1, PI_D_LINE)
        j = next(k for k, l in enumerate(lines) if l.lower().startswith(".param") and "kp=" in l.lower())
        lines.insert(j + 1, f".param tau_Dfilt={p.tau_d:.10g}")
    elif p.derivative != "netlist":
        raise ValueError(f"derivative: {p.derivative!r}")


def split_rule(lines: list[str]) -> None:
    """Write the rule B_PI = max(-0.005, R_star + P + I + D) as four lines: each part its own source, so every part's
    share of the control effort is a trace (I(PI_P), I(PI_I), I(PI_Dterm)); B_PI adds them. The same rule, so the run
    is the same. Used for the app's runs (scenario.build); nl.build itself stays the netlist (and the LTspice export)."""
    i = _index(lines, "B_PI ")
    d = {PI_OLD: PI_D_NETLIST, PI_FILTERED: PI_D_FILT}.get(lines[i])
    if d is None:
        raise ValueError(f"B_PI changed in the model: {lines[i]!r}")
    lines[i] = PI_SPLIT
    lines[i + 1:i + 1] = [f"B§PI_P 0 0 I={PI_P}", f"B§PI_I 0 0 I={PI_I}", f"B§PI_Dterm 0 0 I={d}"]


PI_D_LINE = "B§PI_D 0 0 I=idt((I(CPI_filtered)-I(Target_CPI)-I(PI_D))/tau_Dfilt)"  # derivative filter state x
# the parts of the rule B_PI (PI_OLD = max(-0.005, R_star + P + I + D)); D as in the netlist or filtered
PI_P = "Kp*(I(CPI_filtered)-I(Target_CPI))"
PI_I = "limit(Ki*idt((I(CPI_filtered)-I(Target_CPI))*(time>t_start)), -0.03, 0.03)"
PI_D_NETLIST = "limit(Kd*ddt(I(CPI_filtered)-I(Target_CPI))*(time>t_start), -0.02, 0.02)"
PI_D_FILT = "limit(Kd*(I(CPI_filtered)-I(Target_CPI)-I(PI_D))/tau_Dfilt*(time>t_start), -0.02, 0.02)"
PI_SPLIT = "B_PI n_pi 0 V =max(-0.005,R_star+I(PI_P)+I(PI_I)+I(PI_Dterm))"
assert PI_OLD == f"B_PI n_pi 0 V =max(-0.005,R_star+ {PI_P}+{PI_I}+{PI_D_NETLIST})"
PI_FILTERED = PI_OLD.replace(PI_D_NETLIST, PI_D_FILT)
CPIF_OLD = "B§CPI_filtered 0 0 I = idt((I(CPI) - I(CPI_filtered)) / {tau}, 0)"


def set_steady_start(lines: list[str], closed: bool) -> None:
    """Prepare the netlist for the steady-state start (see steady.py): CPI_filtered's start value 0 becomes I(CPI), so
    steady.steady_start can start it at the economy's own inflation (with 0 it jumps to the economy's inflation in the
    first time units). The .ic lines stay: in this model they hold the stocks (capital V(n_K), loan book V(n_loans),
    log wage V(n_lnW)) and the inductor flows (investment, loans, consumption, labour) at their calibrated start;
    without them the DC operating point has negative investment and labour.
    Closed loop: B§R follows V(n_rate) from t = 0 (no hand-over jump at t_start; the integral term in B_PI still
    starts at t_start)."""
    _replace(lines, CPIF_OLD, "B§CPI_filtered 0 0 I = idt((I(CPI) - I(CPI_filtered)) / {tau}, I(CPI))")
    if closed:
        i = _index(lines, "B§R 0 0 ")
        lines[i] = "B§R 0 0 I =V(n_rate)"


def set_idt_start(lines: list[str], element: str, value: float) -> None:
    """Write `value` as the start value of the idt() in `element` (LTspice syntax: idt(x, start)), so a netlist can
    carry a solved steady state for LTspice itself."""
    from .ngspice import _split_args
    hits = [i for i, l in enumerate(lines) if l.split(" ", 1)[0].split("§")[-1].lower() == element.lower()]
    if len(hits) != 1:
        raise ValueError(f"expected element {element} once, found {len(hits)}")
    i = hits[0]
    m = list(re.finditer(r"(?<![A-Za-z0-9_])idt\s*\(", lines[i], re.I))
    if len(m) != 1:
        raise ValueError(f"{element}: expected one idt(), found {len(m)}")
    args, end = _split_args(lines[i], m[0].end() - 1)
    lines[i] = lines[i][:m[0].start()] + f"idt({args[0]},{value:.10g})" + lines[i][end:]


def with_start(lines: list[str], override: dict[str, float], ic_signals: dict[str, float]) -> list[str]:
    """LTspice netlist with the solved start values written into the idt() calls (see steady.py)."""
    out = list(lines)
    for element, value in override.items():
        set_idt_start(out, element, value)
    for signal, value in ic_signals.items():  # idt(..., I(CPI)) -> idt(..., value)
        out = [re.sub(rf"(idt\(.*,\s*){re.escape(signal)}\)", lambda m: f"{m.group(1)}{value:.10g})", l) for l in out]
    return out


def build(p: Policy, steady_start: bool = False) -> list[str]:
    lines = read_model()
    set_policy(lines, p)
    if steady_start:
        set_steady_start(lines, p.closed)
    return lines
