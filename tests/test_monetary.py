"""Monetary model: netlist edits, ngspice translation and the steady-state start (backend/monetary)."""
import sys
from pathlib import Path
import numpy as np
import pytest
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
from monetary import asc, ngspice as ng, netlist as nl, steady

pytestmark = pytest.mark.skipif(not ng.available(), reason="ngspice shared library not found")


def test_default_build_is_the_netlist():
    assert nl.build(nl.Policy()) == nl.read_model()


def test_closed_loop_changes_only_the_rate_source():
    base, closed = nl.read_model(), nl.build(nl.Policy(closed=True))
    diff = [(a, b) for a, b in zip(base, closed) if a != b]
    assert diff == [(nl.R_OPEN, "B§R 0 0 I =if(time<t_start, 0.039, V(n_rate))")]


def test_params_are_evaluated_like_ltspice():
    p = ng.parse_params(nl.read_model())
    assert p["a_n"] == pytest.approx((1 - 0.865 ** 28) / (28 * (1 - 0.865)))
    assert p["nw0"] == pytest.approx((p["b_l0"] + p["omega_l"] * 0.25 * p["b_lt0"]) / p["phi_target"])
    assert p["b_lt0"] == pytest.approx(0.9 * 108.5) and p["y_ss"] == pytest.approx(1.360382938)
    c_k = p["r_ret0"] + 120 * p["delta_k"]
    assert p["k0"] == pytest.approx((-c_k + np.sqrt(c_k ** 2 + 4 * p["r_tot"] * p["delta_k"] * 120 * p["alpha_prod"] * p["y_ss"]))
                                    / (2 * p["r_tot"] * p["delta_k"]))


@pytest.fixture(scope="module")
def open_steady():
    lines = nl.build(nl.Policy(), steady_start=True)
    return lines, steady.steady_start(lines, nl.IC_SIGNALS)


def test_steady_state_integrators_at_rest(open_steady):
    _, s = open_steady
    for name in set(steady.FREE) - steady.OPTIONAL:
        assert abs(s.residual[name]) < 1e-8, name


def test_steady_start_has_no_jumps(open_steady):
    """From the steady start nothing jumps: over the first 5 time units every key signal moves < 1 % (investment < 2 %:
    the 7 Dec 2026 model starts its first-year rise at once, 0.278 -> 0.37 in a year, also from its own start), and
    CPI_filtered changes < 0.1 point per 0.1 time unit (the netlist itself starts CPI_filtered at 0)."""
    lines, s = open_steady
    short = [".tran 0 5 0 20ms" if l.startswith(".tran") else l for l in lines]
    r = ng.run_lines(short, s.ic_signals, s.override)
    for k in ["I(P)", "I(GDP_real)", "I(L_cons)", "I(Investment)", "I(R_retail)", "I(B_NW)", "I(Exchange_rate)", "I(W_nom)"]:
        v = r[k]
        assert np.abs(v / v[0] - 1).max() < (0.02 if k == "I(Investment)" else 0.01), k
    # At the operating point P has zero slope, so measured inflation (120*ddt ln P) starts at 0 and reaches the
    # economy's rate in ~0.5 units: CPI_filtered dips 0.18 points in the first 0.1 unit, then moves < 0.08 per 0.1.
    grid = np.arange(0, 5.0001, 0.1)
    step = np.abs(np.diff(np.interp(grid, r["time"], r["I(CPI_filtered)"])))
    assert step[0] < 0.0025 and step[1:].max() < 0.001


def test_closed_loop_steady_state_exists_with_filtered_derivative():
    lines = nl.build(nl.Policy(closed=True, derivative="filtered"), steady_start=True)
    s = steady.steady_start(lines, nl.IC_SIGNALS)
    assert max(abs(s.residual[n]) for n in steady.FREE) < 1e-8  # pi_d included


def test_steady_asc_matches_the_steady_netlist(tmp_path):
    out, s = asc.write(closed=False, out=tmp_path / "m.asc")
    text = out.read_text(encoding="utf-8")
    for value in s.override.values():
        assert f"{value:.10g}" in text
    assert "!.ic" in text   # since the 7 Dec 2026 model the .ic lines are the calibrated start (steady.py)


def test_duplicate_parameter_is_rejected_like_ltspice():
    """SPICE names ignore case: TAU_N would redefine the tax rate tau_N (LTspice: 'already defined elsewhere')."""
    with pytest.raises(ValueError, match="defined twice"):
        ng.parse_params(nl.read_model() + [".param TAU_N=1"])


def test_filtered_derivative_adds_one_state():
    lines = nl.build(nl.Policy(closed=True, derivative="filtered", tau_d=2.0))
    assert nl.PI_D_LINE in lines and ".param tau_Dfilt=2" in lines
    assert ng.parse_params(lines)["tau_dfilt"] == 2.0 and ng.parse_params(lines)["tau_n"] == 0.122  # tax rates untouched


# ---------------------------------------------------------------- frequency analysis
from monetary import frequency as fr
from monetary.scenario import DEFAULTS, Scenario


def test_ac_response_matches_a_sine_in_the_simulation():
    """Rate R = r0 + a sin(w t): inflation amplitude and phase in the second cycle against the AC response at t = 0.
    Not the first cycle (it still holds the transient of switching the sine on: 5 degrees off), and not later ones
    (the gain drifts down ~10 % per cycle here because the economy grows: 112, 100, 93, ...)."""
    s = Scenario()
    p = fr.plant(s)
    lines, ic, override, r0 = fr.plant_lines(s, 0)
    w, a = 0.1, 1e-4
    T = 2 * np.pi / w

    def run(amp):
        l = [f".tran 0 {2 * T:.6g} 0 0.02" if x.startswith(".tran") else x for x in lines]
        l = [x.replace("B§R 0 0 I =V(n_rin)", f"B§R 0 0 I ={r0}+{amp}*sin({w}*time)") for x in l]
        return ng.run_lines(l, ic, override)
    base, sine = run(0), run(a)
    t = np.linspace(T, 2 * T, 800)
    d = np.interp(t, sine["time"], sine["I(CPI_filtered)"]) - np.interp(t, base["time"], base["I(CPI_filtered)"])
    c = np.linalg.lstsq(np.column_stack([np.sin(w * t), np.cos(w * t), np.ones_like(t), t]), d, rcond=None)[0]
    meas = (c[0] + 1j * c[1]) / a
    ac = np.interp(w, p["w"], p["resp"]["I(CPI_filtered)"].real) + 1j * np.interp(w, p["w"], p["resp"]["I(CPI_filtered)"].imag)
    assert abs(meas) == pytest.approx(abs(ac), rel=0.15)
    assert np.degrees(np.angle(meas / ac)) == pytest.approx(0, abs=3)


def test_netlist_gains_are_unstable_and_tuned_gains_are_not():
    """10 Dec 2026 model (sticky prices): the integral gain decides, Kp and Kd hardly matter. Ki from about 0.025 to 0.1
    is linearly unstable (Ki 0.05 here); the netlist's Ki 0.44 is linearly stable again but in time the integral
    limit (+-3 pp) holds a 4-point inflation cycle. Ki 0.01 gives a phase margin of about 44 degrees, Ms 2.2."""
    bad = fr.analyze(Scenario(closed=True, ki=0.05), 0)
    assert bad["verdict"] == "unstable"
    good = fr.analyze(Scenario(closed=True, kp=0.06, ki=0.01, kd=1.5), 0)
    assert good["verdict"] in ("stable", "drift") and good["margins"]["pm"]["pm_deg"] > 35
    for a in (bad, good):
        assert a["fit"]["rel_rms_pct"] < 1


def test_margins_on_a_known_loop():
    """L = 2/(s (s+1)) : phase margin 38.7 deg at w = 1.25, no phase crossover (gain margin infinite)."""
    w = np.logspace(-2, 2, 4000)
    L = 2 / (1j * w * (1j * w + 1))
    m = fr.margins(w, L)
    assert m["pm"]["pm_deg"] == pytest.approx(38.67, abs=0.05) and m["pm"]["w"] == pytest.approx(1.249, abs=0.002)
    assert m["gm"] is None


def test_vector_fit_recovers_poles_including_an_unstable_one():
    w = np.logspace(-3, 1, 300); s = 1j * w
    f = 1 / (s - 0.01) + (2 + 1j) / (s + 0.5 - 2j) + (2 - 1j) / (s + 0.5 + 2j) + 0.3
    fit = fr.vector_fit(w, f, 3)
    assert fit["rel_rms"] < 1e-6
    got = sorted(fit["poles"], key=lambda p: (p.real, p.imag))
    want = [-0.5 - 2j, -0.5 + 2j, 0.01]
    assert np.allclose(got, want, atol=1e-6)  # the unstable pole at +0.01 is kept, not flipped


# ---------------------------------------------------------------- model map (the drawn schematic)
from collections import defaultdict
from monetary import schematic


def test_drawn_schematic_has_exactly_the_netlist_connectivity():
    """Every netlist node is exactly one connected net of the drawing and no drawn net joins two nodes. This checks
    the pin positions, rotations and mirroring (M270), and the one diagonal wire ((416, 6304) -> (400, 1280))."""
    d = schematic.parse(); net = schematic.nets(d)
    raw = nl.MODEL.read_text(encoding="utf-8").splitlines()   # the drawing's netlist, display-only sources included
    lines = [l for l in raw if l and not l.startswith((".", "*")) and l[0] not in "Kk"]
    nodes = {l.split()[0]: l.split()[1:3] for l in lines}
    assert {s["name"] for s in d["symbols"]} == set(nodes)
    node_to_net, net_to_node = defaultdict(set), defaultdict(set)
    for s in d["symbols"]:
        for p, node in zip(s["pins"], nodes[s["name"]]):
            node_to_net[node].add(net[tuple(p)]); net_to_node[net[tuple(p)]].add(node)
    assert all(len(v) == 1 for v in node_to_net.values()), {k: v for k, v in node_to_net.items() if len(v) > 1}
    assert all(len(v) == 1 for v in net_to_node.values())


def test_sectors_and_links():
    m = schematic.model_map()
    for title in ("Central Bank", "Households", "Wholesale banks", "Retail banks", "Fiscal Authority", "Foreign Sector", "Interest Rates"):
        assert title in m["sectors"]
    sector = {e["ref"]: e["sector"] for e in m["elements"]}
    assert sector["B_PI"] == "Central Bank" and sector["Income"] == "Households" and sector["R_retail"] == "Interest Rates"
    pairs = {(l["from"], l["to"], l["kind"]) for l in m["links"]}
    assert ("Retail banks", "Wholesale banks", "flow") in pairs           # the loan chain
    assert ("Central Bank", "Interest Rates", "signal") in pairs          # R feeds the rates
    assert not any("0" in l["via"] for l in m["links"])                   # ground is not a flow


# ---------------------------------------------------------------- flows between sectors and the robustness map
from monetary import flows


def test_sector_flows_balance_at_every_shared_node():
    """Kirchhoff: what the sectors push into a shared node adds up to zero (up to the solver's tolerance)."""
    f = flows.sector_flows(Scenario())
    assert len(f["nodes"]) >= 10 and len(f["years"]) > 40
    for n in f["nodes"]:
        total = np.sum([v for v in n["push"].values()], axis=0)
        scale = max(np.abs(v).max() for v in n["push"].values())
        assert np.abs(total).max() <= 1e-3 * max(scale, 1e-6), n["node"]
    goods = next(n for n in f["nodes"] if n["node"] == "n_goods")
    assert goods["push"]["Intermediate goods producer"][20] > 0 > goods["push"]["Households"][20]  # supply in, demand out


def test_sweep_matches_the_full_analysis():
    """The netlist gains are unstable, Kp = Ki = 0.02 with Kd = 0 is stable; the map agrees with analyze()."""
    s = Scenario(closed=True, kp=0.02, ki=0.02, kd=0)
    m = fr.sweep(s, 0, ki_max=0.04, kd_max=1.0, n=5)
    assert m["ki"][2] == pytest.approx(0.02) and m["kd"][0] == 0
    assert m["verdict"][0][2] == fr.analyze(s, 0)["verdict"]
    assert m["ms"][0][2] == pytest.approx(fr.analyze(s, 0)["margins"]["ms"], rel=1e-3)
    bad = Scenario(closed=True, ki=0.05)
    mb = fr.sweep(bad, 0, ki_max=bad.ki, kd_max=bad.kd, n=5)
    assert mb["verdict"][-1][-1] == fr.analyze(bad, 0)["verdict"] == "unstable"


def test_flows_between_agents_run_the_right_way():
    """The block map's flows: hubs and directions from the netlist at the steady state."""
    flows = {(f["ref"], f["from"], f["to"]) for f in schematic.agent_flows()}
    for expected in [
        ("Deposit", "Households", "Wholesale banks"),                        # deposits
        ("Whole_sale_loan", "Wholesale banks", "Retail banks"),
        ("Retail_loan", "Retail banks", "Capital producers"),                # loans finance investment
        ("Loan_repayment", "Households", "Wholesale banks"),
        ("Tax_Expense", "Households", "Fiscal Authority"),
        ("Transfers", "Fiscal Authority", "Households"),
        ("Government_Spending", "Fiscal Authority", "Domestic goods producers"),   # revenue node: the firms take
        ("Labour_Service", "Domestic goods producers", "Households"),
        ("Imported_supply", "Foreign Sector", "Intermediate goods producer"),
    ]:
        assert expected in flows, expected
    assert all(f["from"] != f["to"] for f in schematic.agent_flows())


def test_dashboard_holds_the_imported_variables_only():
    """Signal-only sources outside the plant boxes and the loop blocks (controller, output, economic shock)."""
    d = schematic.dashboard()
    refs = {x["ref"] for x in d}
    assert {"R_retail", "B_NW", "Capital_Stock", "Exchange_rate", "APP", "GDP_real"} <= refs
    assert not refs & {"B_PI", "R15", "C8", "CPI_filtered", "Target_CPI", "Shock", "Income", "Forein_Cons", "B_coup_bank"}
    assert all(x["box"] not in schematic.PLANT_BOXES for x in d)
    assert next(x for x in d if x["ref"] == "R_retail")["readers"]   # read by the banks


def test_app_starts_with_a_stable_rule():
    """Ki 0.01 instead of the netlist's 0.44 (Kp 0.06, Kd 1.5 kept): the closed loop is stable, phase margin about
    44 degrees, Ms about 2.2 in the 10 Dec 2026 model (sticky prices)."""
    a = fr.analyze(Scenario(closed=True), 0)
    assert DEFAULTS["ki"] == pytest.approx(0.44) and Scenario().ki == pytest.approx(0.01)
    assert a["verdict"] in ("stable", "drift") and a["margins"]["pm"]["pm_deg"] > 35 and a["margins"]["ms"] < 2.5


def test_steady_closed_asc_with_a_new_ki(tmp_path):
    """The gain directive is replaced in place (one Ki in the drawing), the new parts sit next to B_PI."""
    out, _ = asc.write(closed=True, ki=0.04, out=tmp_path / "c.asc")
    text = out.read_text(encoding="utf-8")
    assert text.count("Ki=0.04") == 1 and "Ki=0.44" not in text
    assert text.count("tau_Dfilt=") == 1 and "/tau_Dfilt" in text and "SYMATTR InstName PI_D" in text


# ---------------------------------------------------------------- current along the drawn wires (moving dots)
from monetary import wireflow


def test_wire_currents_follow_the_elements_and_balance():
    """Every non-ground wire gets a current; where a wire ends at a single pin, the current away from the pin is what
    the element pushes into the node; in every node the currents entering through the pins add up to zero."""
    s = Scenario()
    r = wireflow.wire_currents(s)
    m = schematic.model_map()
    assert {sg["w"] for sg in r["segments"]} == {i for i, n in enumerate(m["wire_nodes"]) if n and n != "0"}
    topo = wireflow.topology()
    traces = wireflow.recent_traces(s); low = {k.lower(): k for k in traces}
    t = np.array(r["years"]) * 120
    inj = lambda el: np.interp(t, traces["time"], traces[low[f"i({el.split('§')[-1].lower()})"]])
    ends = defaultdict(list)
    for k, sg in enumerate(r["segments"]):
        ends[tuple(sg["p"][:2])].append((k, +1)); ends[tuple(sg["p"][2:])].append((k, -1))
    checked = 0
    for p, pins in topo["pins"].items():
        if len(ends.get(p, [])) == 1:
            k, sgn = ends[p][0]
            pushed = sum(sign * inj(el) for el, sign in pins)
            assert np.allclose(sgn * np.array(r["segments"][k]["i"]), pushed, rtol=2e-3, atol=1e-7 + 2e-3 * np.abs(pushed).max())
            checked += 1
    assert checked > 50


# ---------------------------------------------------------------- transfer function between two flows
from monetary import transfer as tf


def test_transfer_from_the_rate_is_the_plant_and_closes_with_the_loop():
    """Open loop, R -> inflation is the frequency analysis' plant P; closed loop it is P S; the target reaches
    inflation with gain 1 at the slowest frequency (integral action)."""
    s = Scenario(closed=True)
    p = fr.plant(s, 0.0)
    P = p["resp"][fr.OUTPUT]
    o = tf.transfer(s, "B§R", "B§CPI_filtered", closed=False)
    assert np.allclose(o["mag_db"], 20 * np.log10(np.abs(P)), atol=1e-3)
    c = tf.transfer(s, "B§R", "B§CPI_filtered", closed=True)
    L = -P * fr.controller(s, p["w"]) * fr.smoothing(p["w"])
    assert np.allclose(c["mag_db"], 20 * np.log10(np.abs(P / (1 + L))), atol=1e-3)
    # integral action: the gain rises toward 1 at the slowest frequency (0.87 at 1e-4 rad per time unit with Ki 0.02 in
    # the 7 Dec model; 0.67 with Ki 0.01 in the 10 Dec model, whose integral action is slower: the plant's slow growth
    # mode sits near that frequency)
    assert 0.5 < tf.transfer(s, "B§Target_CPI", "B§CPI_filtered", closed=True)["dc_gain"] < 1.15


def test_transfer_with_zero_gains_is_the_open_loop_and_controller_parts_are_refused():
    s = Scenario(closed=True, kp=0.06, ki=0.0, kd=0.0)
    flow = [e["name"] for e in schematic.model_map()["elements"] if e["ref"] == "Investment"][0]
    o = tf.transfer(s.model_copy(update={"kp": 0.0}), flow, "B§GDP_real", closed=False)
    c = tf.transfer(s.model_copy(update={"kp": 0.0}), flow, "B§GDP_real", closed=True)
    assert np.allclose(o["mag_db"], c["mag_db"], atol=1e-6)
    with pytest.raises(ValueError):
        tf.transfer(s, "B_PI", "B§CPI_filtered", closed=True)


# ---------------------------------------------------------------- robust control: H-infinity and mu
from monetary import robust as rb


def test_mu_tuning_lowers_mu_and_keeps_the_plant_set_stable():
    s = Scenario(closed=True)
    W = rb.Weights(M=2.0, wB=2.0, delta=0.1, ks_max=2.0)
    e = rb.evaluate(s, 0.0, W)
    assert len(e["family"]) == 7 and min(e["WT"]) >= 0.1
    assert e["peaks"]["rp"] == pytest.approx(max(a + b for a, b in zip(e["mu"]["np"], e["mu"]["rs"])), rel=1e-4)
    # 10 Dec 2026 model: the plants linearised at years 8-12 of the open-loop path are unstable whatever the gains,
    # so the tuning must not lose a stable member (4 of 7 before and after)
    for method, key in (("mu", "rp"), ("hinf", "gamma")):
        r = rb.tune(s, 0.0, W, method)
        assert r["gains"]["kp"] == s.kp and r["after"][key] < r["before"][key] - 0.05
        after = rb.evaluate(s.model_copy(update=r["gains"]), 0.0, W)
        assert after["family_stable"] >= e["family_stable"]


def test_steady_start_with_a_larger_kp():
    """The secant steps find the start inflation where the plain iteration ran out of rounds (Kp 0.15)."""
    from monetary.scenario import run
    r = run(Scenario(closed=True, kp=0.15, ki=0.03, kd=1.0))
    assert abs(r["metrics"]["inflation_end_pct"] - 2.0) < 0.1


def test_changeable_model_variables():
    """Fixed-number sources (R_for, APP) and the listed .param values (tax rates, transfers share, trade volume) can be
    set per scenario; the netlist's own value is dropped from the scenario, an unknown name or an out-of-range value is
    refused, and a changed foreign rate changes the run."""
    import pytest
    from pydantic import ValidationError
    from monetary.scenario import CONSTANTS, Scenario, build, run
    assert {"R_for", "APP", "tau_C", "theta_T", "X_g"} <= set(CONSTANTS)
    assert "Target_CPI" not in CONSTANTS
    s = Scenario(constants={"R_for": 0.03, "APP": 0.0})
    assert s.constants == {"R_for": 0.03}
    assert any(l.strip() == "B§R_for 0 0 I=0.03" for l in build(s))
    with pytest.raises(ValidationError):
        Scenario(constants={"Kp": 0.1})
    with pytest.raises(ValidationError):
        Scenario(constants={"R_for": 5.0})
    # 10 Dec 2026 model: P follows L_cons / HH_goods_supply, so the foreign rate moves the exchange rate (and the
    # foreign assets) but no longer the domestic economy
    base, low = run(Scenario()), run(s)
    assert base["series"]["I(Exchange_rate)"]["values"][-1] != pytest.approx(low["series"]["I(Exchange_rate)"]["values"][-1], rel=1e-3)


def test_rule_split_into_parts():
    """B_PI is written as r* + P + I + D with each part its own source (netlist.PI_SPLIT): the parts add up to the
    rule's output (no lower bound reached in the default runs) and P = Kp e."""
    import numpy as np
    from monetary import netlist as nl
    from monetary.scenario import Scenario, build, controller_parts
    for closed in (False, True):
        lines = build(Scenario(closed=closed))
        assert nl.PI_SPLIT in lines and any(l.startswith("B§PI_I 0 0 I=") for l in lines)
    s = Scenario(closed=True)
    r = controller_parts(s)["series"]
    total = np.array(r["r_star"]) + np.array(r["P"]) + np.array(r["I"]) + np.array(r["D"]) + np.array(r["elb"])
    assert np.allclose(total, r["rule"], atol=1e-6)
    assert np.allclose(r["P"], s.kp * np.array(r["e"]), atol=1e-4)


def test_2008_crisis_write_off_cuts_investment_and_the_rule_cushions_it():
    """The crisis writes off crisis_loss x NW0 of bank net worth at crisis_time (outside the idt, so the run is the
    baseline before it). After it, leverage and the retail rate rise and investment falls; at a fixed 3 % rate the
    capital stock ends lower and inflation swings more than with the policy rule, which cuts the rate. (In the 7 Dec 2026
    model the hit to investment is milder, -13 %, and the rule barely damps the inflation swing: 27 vs 28 points.
    10 Dec 2026, sticky prices: the rule's own run has a cycle, so each crisis run is compared with its own baseline;
    the crisis moves inflation 1.34 points with the rule, 1.43 at the fixed rate.)"""
    import numpy as np
    from monetary.scenario import Scenario, build, run
    assert not any(l.startswith("B§Crisis") for l in build(Scenario()))
    lines = build(Scenario(crisis=True, crisis_loss_pct=40))
    assert any(l.startswith("B§Crisis 0 0 I=") for l in lines)
    assert any(l.startswith("B_NW ") and l.endswith("-crisis_loss*NW0*I(Crisis)") for l in lines)
    fixed = dict(closed=False, rate_pct=3.9, step_pct=0)
    base, hit, rule = run(Scenario(**fixed)), run(Scenario(**fixed, crisis=True)), run(Scenario(closed=True, crisis=True))
    rule_base = run(Scenario(closed=True))
    y = np.array(base["years"])
    S = lambda r, k: np.array(r["series"][k]["values"])
    before, after = y < 2.5, (y > 3.3) & (y < 6)
    assert np.allclose(S(base, "I(Investment)")[before], S(hit, "I(Investment)")[before], rtol=1e-3)
    assert S(hit, "I(B_NW)")[after].min() < 0.85 * S(base, "I(B_NW)")[after].min()
    assert S(hit, "I(Leverage)")[after].max() > S(base, "I(Leverage)")[after].max() + 0.5
    assert S(hit, "I(R_retail)")[after].max() > S(base, "I(R_retail)")[after].max() + 1.0
    assert S(hit, "I(Investment)")[after].min() < 0.9 * S(base, "I(Investment)")[after].min()
    assert S(hit, "I(Capital_Stock)")[-1] < 0.99 * S(base, "I(Capital_Stock)")[-1]
    effect = lambda r, b: np.abs(S(r, "I(CPI_filtered)") - S(b, "I(CPI_filtered)"))[after].max()
    assert effect(rule, rule_base) < effect(hit, base)
    assert S(rule, "I(R)")[after].min() < 2.8   # the rule cuts the rate in the crisis


def test_rate_decisions_at_meetings_are_steps_on_a_grid():
    """Closed loop with meetings: the rate starts at the continuous rule's rate at rest rounded to 25 bp, stays on the
    25 bp grid, changes only in the last time unit before a meeting (every 6 weeks = 13.85 units) and by at most the
    largest move (3 steps by default, 1 when set so) per meeting; it follows the smoothed rule."""
    import numpy as np
    from monetary.scenario import Scenario, build, recent_traces, rest_rate, run
    assert not any(l.startswith("B§Meet_") for l in build(Scenario(closed=True)))
    assert not any(l.startswith("B§Meet_") for l in build(Scenario(closed=False, meetings=True)))   # open loop: no rule
    s = Scenario(closed=True, meetings=True)
    r0 = rest_rate(s)
    assert abs(r0 / 0.0025 - round(r0 / 0.0025)) < 1e-9
    run(s)
    tr = recent_traces(s)
    t, R = np.asarray(tr["time"]), np.asarray(tr["I(R)"])
    assert R[0] == pytest.approx(r0)
    assert np.allclose((R - r0) / 0.0025, np.round((R - r0) / 0.0025), atol=1e-6)
    T = 6 / 52 * 120
    moved = np.nonzero(np.abs(np.diff(R)) > 1e-6)[0]
    assert len(moved) > 3
    phase = t[moved + 1] % T
    assert np.all((phase > T - 1.0 - 1e-6) | (phase < 1e-6))
    meeting = np.floor(t[moved + 1] / T + 1e-9)
    per = {m: R[moved[meeting == m][-1] + 1] - R[moved[meeting == m][0]] for m in set(meeting)}
    assert all(abs(v) <= 3 * 0.0025 + 1e-9 for v in per.values())
    assert any(l.startswith(".param T_meet=") and "n_meet=3 " in l for l in build(s))
    assert any("n_meet=1 " in l for l in build(s.model_copy(update={"meeting_max_steps": 1})))
    rule = np.asarray(tr["V(n_rate)"])
    late = t > 600
    assert np.abs(R[late] - rule[late]).max() < 0.0025 * 3


# ---------------------------------------------------------------- economic shocks (NAWM-II catalogue)
def test_shock_catalogue_persistence_follows_rho():
    """tau = -30/ln(rho) time units (30 = one quarter), half-life ln 0.5/ln rho quarters; v1.5 changes 4, 8, 14."""
    from monetary import shocks as sh
    c = {x["number"]: x for x in sh.catalogue()}
    assert c[1]["tau"] == pytest.approx(985, abs=1) and c[1]["half_life_q"] == pytest.approx(22.8, abs=0.1)
    assert c[16]["kind"] == "iid" and c[16]["tau"] is None
    assert all(c[n]["port"] is None for n in (6, 11, 13, 18, 22, 23))
    v = {x["number"]: x for x in sh.catalogue("v1.5")}
    assert v[8]["rho"] == 0.62 and v[4]["rho"] == 0.90 and v[14]["rho"] == 0.58 and v[1]["rho"] == 0.97


def test_every_shock_port_applies_to_the_netlist():
    """Each shock with a port adds its state (C = 1, R = tau or an iid source) and edits exactly its port lines."""
    from monetary import shocks as sh
    from monetary.scenario import Scenario, ShockWindow, build
    base = build(Scenario())
    for sid, c in sh.SHOCKS.items():
        lines = build(Scenario(shocks=[ShockWindow(shock=sid, size=1.0, start=480, length=60)]))
        node = c["node"]
        assert any(l.startswith(f"C_sh_{sid} ") for l in lines) == (c["kind"] == "ar"), sid
        readers = [l for l in lines if f"V({node})" in l]
        assert readers and not any(f"V({node})" in l for l in base), sid
    with pytest.raises(Exception):
        Scenario(shocks=[{"shock": "nope", "size": 1, "start": 0}])


def test_shock_state_is_the_ar1_filter_and_the_run_is_baseline_before_it():
    """One 1-sigma risk-premium innovation over a quarter: the state rises to about sigma x 0.04 (annual fraction) and
    decays with tau = 985; before the window the run is the baseline."""
    from monetary import shocks as sh
    from monetary.scenario import Scenario, ShockWindow, run
    base = run(Scenario())
    hit = run(Scenario(shocks=[ShockWindow(shock="rp", size=1.0, start=480, length=30)]))
    y = np.array(hit["years"]) * 120
    x = np.array(hit["series"]["V(n_sh_rp)"]["values"])
    peak = 0.14 * 0.04
    assert x.max() == pytest.approx(peak * 985 / 30 * (1 - np.exp(-30 / 985)), rel=0.03)
    t1 = y[np.argmax(x)] + 985
    assert np.interp(t1, y, x) == pytest.approx(x.max() * np.exp(-1), rel=0.05)
    before = y < 470   # the same up to the solver's time steps (CPI is 120 d ln P/dt, so it shows them most)
    assert np.allclose(np.array(hit["series"]["I(GDP_real)"]["values"])[before], np.array(base["series"]["I(GDP_real)"]["values"])[before], rtol=1e-4)
    assert np.allclose(np.array(hit["series"]["I(CPI_filtered)"]["values"])[before], np.array(base["series"]["I(CPI_filtered)"]["values"])[before], atol=0.02)
    assert np.array(hit["series"]["I(R_wholesale)"]["values"])[y > 520].max() > np.array(base["series"]["I(R_wholesale)"]["values"])[y > 520].max()


def test_gfc_preset_hits_the_export_target_and_the_rule_cuts():
    """The 2008/09 scenario: exports fall 12 % in 2009 (set exactly); GDP growth 2009 is below the baseline's and the
    rule cuts the policy rate after Lehman."""
    from monetary import shocks as sh
    from monetary.scenario import Scenario, ShockWindow, run
    t0 = sh.GFC_T0
    base = run(Scenario(closed=True))
    hit = run(Scenario(closed=True, shocks=[ShockWindow(**{k: v for k, v in w.items() if k != "note"}) for w in sh.gfc2008(t0)]))
    t = np.array(hit["years"]) * 120
    S = lambda r: {k: v["values"] for k, v in r["series"].items()}
    m, mb = sh.gfc_measures(t, S(hit), t0), sh.gfc_measures(t, S(base), t0)
    assert m["exports_2009"] == pytest.approx(-12.0, abs=0.3)
    assert m["gdp_2009"] < mb["gdp_2009"] - 0.3
    assert m["rate_cut"] < mb["rate_cut"] - 50


# ---------------------------------------------------------------- 9 Dec 2026 model, shock shapes, validation 2006-2025
def test_ltspice_only_yoy_sources_are_left_out_of_the_run():
    """The drawing's YoY GDP sources use LTspice's delay(), which ngspice does not have; the run netlist leaves them out."""
    raw = nl.MODEL.read_text(encoding="utf-8")
    assert "B§GDP_real_YoY" in raw and "delay(" in raw
    assert not any("delay(" in l for l in nl.read_model())


def test_yoy_is_growth_over_one_year():
    from monetary import validation as va
    t = np.arange(0.0, 600.0, 1.0)
    g = va.yoy(t, np.exp(0.03 * t / 120))
    assert np.isnan(g[:120]).all() and np.allclose(g[120:], np.exp(0.03) - 1)


def test_validation_data_cover_2006_2025():
    from monetary import validation as va
    d = va.data()
    assert len(d["quarters"]) == 80 and d["quarters"][0] == "2006Q1" and d["quarters"][-1] == "2025Q4"
    s = {k: np.array(v["values"]) for k, v in d["series"].items()}
    assert s["gdp"].min() < -10 and s["hicp"].max() > 9.5 and s["euribor"].min() < 0   # 2020Q2, 2022Q4, 2021
    assert va.t_of(2006.0) == va.RUN_IN and va.T_STOP == va.RUN_IN + 2400


def test_shock_shape_is_the_simulated_shock_state():
    """shocks.shape (the RC states without a model run, for the Shocks tab) equals the state the run simulates."""
    from monetary import shocks as sh
    from monetary.scenario import Scenario, ShockWindow, run
    ws = [ShockWindow(shock="rp", size=2.0, start=300, length=60), ShockWindow(shock="rp", size=-1.0, start=600, length=30),
          ShockWindow(shock="mpr", size=1.0, start=400, length=45)]
    r = run(Scenario(closed=True, shocks=ws))
    t = np.array(r["years"]) * 120
    shp = sh.shape(ws, t_stop=1600)
    for sid in ("rp", "mpr"):
        sim = np.array(r["series"][f"V(n_sh_{sid})"]["values"])
        mine = np.interp(t, shp["t"], shp["states"][sid])
        assert np.abs(sim - mine).max() < 0.01 * np.abs(sim).max()


def test_data_rate_follows_euribor_after_the_run_in():
    from monetary import validation as va
    from monetary.scenario import Scenario, run
    r = run(Scenario(closed=True, t_stop=va.T_STOP, rate_source="data"))
    t = np.array(r["years"]) * 120
    R = np.array(r["series"]["I(R)"]["values"])
    q = va.quarterly(t, R)
    eur = np.array(va.data()["series"]["euribor"]["values"])
    assert np.abs(q[1:] - eur[1:]).max() < 0.15     # 2006Q1 holds the hand-over from the rule
    assert len(r["series"]["yoy(P)"]["values"]) == len(t)
    with pytest.raises(ValueError):
        from monetary.scenario import build
        build(Scenario(closed=False, rate_source="data"))
