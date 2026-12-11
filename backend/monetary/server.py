"""API and static front end for the monetary policy app."""
from __future__ import annotations
import json
import mimetypes
import threading
from pathlib import Path
from typing import Literal

import numpy as np
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import ngspice as ng
from .scenario import CONSTANTS, DEFAULTS, PHI_TARGET, SERIES, T_MAX, T_STOP, UNITS_PER_YEAR, Scenario, ShockWindow, run

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "monetary_frontend" / "dist"
# Python reads MIME types from the Windows registry, where .js is often text/plain; browsers then refuse the module
# script (blank page). Set the types the front end needs explicitly.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")
SLOTS = threading.BoundedSemaphore(2)  # ngspice runs one at a time anyway (shared library lock)


class AnalysisRequest(BaseModel):
    scenario: Scenario
    t_op_years: float = Field(0.0, ge=0, le=13)


class SweepRequest(BaseModel):
    scenario: Scenario
    t_op_years: float = Field(0.0, ge=0, le=13)
    ki_max: float = Field(2.0, gt=0, le=5)
    kd_max: float = Field(10.0, gt=0, le=20)
    n: int = Field(21, ge=5, le=41)


class TransferRequest(BaseModel):
    scenario: Scenario
    input: str = Field(max_length=80)
    output: str = Field(max_length=80)
    closed: bool = False
    t_op_years: float = Field(0.0, ge=0, le=13)


class RobustRequest(BaseModel):
    scenario: Scenario
    t_op_years: float = Field(0.0, ge=0, le=13)
    M: float = Field(2.0, ge=1.05, le=10)          # peak of |S| allowed
    wB: float = Field(2.0, gt=0, le=200)           # performance bandwidth, rad/yr
    delta: float = Field(0.1, ge=0, le=2)          # extra model error on top of the plant family
    ks_max: float = Field(2.0, gt=0, le=100)       # largest |K S|
    method: Literal["hinf", "mu"] = "hinf"
    free: Literal["ki_kd", "all"] = "ki_kd"


class ShapeRequest(BaseModel):
    shocks: list[ShockWindow] = Field(default_factory=list, max_length=40)
    shock_vintage: Literal["wp2200", "v1.5"] = "wp2200"
    shock_smooth: float = Field(5.0, ge=1, le=30)
    t_stop: float = Field(T_STOP, ge=240, le=T_MAX)


class TraceRequest(BaseModel):
    scenario: Scenario
    element: str = Field(max_length=80)


def create_app() -> FastAPI:
    app = FastAPI(title="Monetary policy lab")
    app.add_middleware(GZipMiddleware, minimum_size=2000)

    @app.get("/api/catalogue")
    def catalogue():
        return {"defaults": Scenario().model_dump(), "netlist": DEFAULTS, "schema": Scenario.model_json_schema(),
                "series": [{"key": k, "label": l, "unit": u} for k, l, u, _ in SERIES],
                "time": {"units_per_year": UNITS_PER_YEAR, "t_stop": T_STOP}, "phi_target": PHI_TARGET,
                "constants": list(CONSTANTS.values()), "solver": "ngspice" if ng.available() else None}

    @app.post("/api/runs")
    def create_run(scenario: Scenario):  # FastAPI runs this in its thread pool
        with SLOTS:
            try:
                return run(scenario)
            except (RuntimeError, ValueError, OSError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error

    @app.get("/api/shocks")
    def shocks_catalogue(vintage: Literal["wp2200", "v1.5"] = "wp2200", t0: float = 480.0):
        """The NAWM-II shock catalogue (persistence, size, port), the 2008/09 scenario and its data targets."""
        from . import shocks as sh
        if not 0 <= t0 <= T_MAX:
            raise HTTPException(422, "t0 outside the run")
        return {"catalogue": sh.catalogue(vintage), "gfc2008": sh.gfc2008(t0), "gfc_t0": sh.GFC_T0, "targets": sh.TARGETS}

    @app.post("/api/shocks/shape")
    def shocks_shape(request: ShapeRequest):
        """The shock states x(t) of the windows (the RC circuits alone, no model run): the shape of each shock."""
        from . import shocks as sh
        try:
            r = sh.shape(request.shocks, request.shock_vintage, request.shock_smooth, request.t_stop)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        cat = {c["id"]: c for c in sh.catalogue(request.shock_vintage) if c["id"]}
        k = slice(None, None, 4)   # every time unit (dt = 0.25)
        return {"years": (r["t"][k] / UNITS_PER_YEAR).round(5).tolist(),
                "shocks": [{"id": sid, "name": cat[sid]["name"], "kind": cat[sid]["kind"], "tau": cat[sid]["tau"],
                            "values": [round(float(v) * 100, 6) for v in x[k]]} for sid, x in r["states"].items()]}

    @app.get("/api/nawm2")
    def nawm2_summary():
        """Model E (NAWM-II as a multiport circuit): its elements with their NAWM-II reference, and what differs from the
        lab's model. Read from the netlist only; nothing is simulated."""
        from . import nawm2
        return nawm2.summary()

    @app.get("/api/nawm2/map")
    def nawm2_map():
        """Model E's own LTspice drawing with every element's expression, NAWM-II tag and what it reads."""
        from . import nawm2
        return nawm2.schematic_map()

    @app.get("/api/nawm2/model/map")
    def nawm2_model_map():
        """Model E in the lab map's format: the original page's figure (loop, agents, circuit) for E."""
        from . import nawm2
        return nawm2.model_map_e()

    @app.get("/api/nawm2/dashboard")
    def nawm2_dashboard():
        from . import nawm2
        return nawm2.dashboard_e()

    @app.post("/api/nawm2/trace")
    def nawm2_trace(request: dict):
        """One element of model E's run (the validation run with its fitted shaped disturbances, 2001-2025)."""
        from . import nawm2_run
        with SLOTS:
            try:
                return nawm2_run.element_trace(str(request.get("element", "")))
            except KeyError as error:
                raise HTTPException(404, str(error)) from error

    @app.post("/api/nawm2/wireflow")
    def nawm2_wireflow(request: dict | None = None):
        from . import nawm2_run
        with SLOTS:
            return nawm2_run.wire_currents()

    @app.post("/api/nawm2/dashboard/values")
    def nawm2_dashboard_values(request: dict | None = None):
        from . import nawm2_run
        with SLOTS:
            return nawm2_run.dashboard_values()

    @app.get("/api/nawm2/validation")
    def nawm2_validation():
        """E against euro-area data 2006-2025 (nawm2_validation.py); 404 before it has run."""
        from . import nawm2_validation as nv
        if not nv.OUT.exists():
            raise HTTPException(404, "run python -m monetary.nawm2_validation first")
        return json.loads(nv.OUT.read_text(encoding="utf-8"))

    @app.get("/api/nawm2/shocks")
    def nawm2_shocks():
        """Model E's NAWM-II shocks: where each enters, its persistence, one innovation's shape and the scheduled events."""
        from . import nawm2
        return nawm2.shocks()

    @app.get("/api/validation")
    def validation_info():
        """Euro-area data 2006-2025, the run-in, the 2006-2025 shock preset and the episodes."""
        from . import validation as va
        return {"data": va.data(), "run_in": va.RUN_IN, "t_stop": va.T_STOP, "years": va.YEARS,
                "preset": va.preset(), "presets": {k: va.preset(k) for k in va.PRESETS}, "fit_ecb": va.fit_ecb(), "episodes": [{"from": a, "to": b, "name": n} for a, b, n in va.EPISODES],
                "indicators": [{"key": k, "label": l, "data": d} for k, l, d in va.INDICATORS]}

    @app.post("/api/validation/compare")
    def validation_compare(scenario: Scenario):
        """The scenario's run (2006 = t RUN_IN) against the data: quarterly model values, scores and the gaps per episode."""
        from . import validation as va
        from .scenario import recent_traces
        if scenario.t_stop < va.T_STOP:
            raise HTTPException(422, f"validation needs a run to t = {va.T_STOP:g} (2025)")
        with SLOTS:
            try:
                tr = recent_traces(scenario)
            except (RuntimeError, ValueError, OSError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error
        t = np.asarray(tr["time"], float)
        grid = np.arange(0.0, scenario.t_stop + 1e-9, 1.0)
        g = lambda k: np.interp(grid, t, tr[k])
        mq = va.model_quarterly(grid, g("I(P)"), g("I(GDP_real)"), 100 * g("I(R)"))
        clean = lambda a: [None if not np.isfinite(v) else round(float(v), 4) for v in a]
        return {"model": {k: clean(v) for k, v in mq.items()}, "scores": va.scores(mq), "episodes": va.episode_scores(mq)}

    @app.get("/api/model/map")
    def model_map():
        from . import schematic
        return schematic.model_map()

    @app.get("/api/dashboard")
    def dashboard_list():
        from . import schematic
        return schematic.dashboard()

    @app.post("/api/dashboard/values")
    def dashboard_vals(scenario: Scenario):
        from .scenario import dashboard_values
        with SLOTS:
            try:
                return dashboard_values(scenario)
            except (RuntimeError, ValueError, OSError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error

    @app.post("/api/controller/parts")
    def controller_parts(scenario: Scenario):
        """Each part of the policy rule (r*, P, I, D, the lower bound) over the run: its share of the control effort."""
        from .scenario import controller_parts as parts
        with SLOTS:
            try:
                return parts(scenario)
            except (RuntimeError, ValueError, OSError, KeyError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error

    @app.post("/api/trace")
    def trace(request: TraceRequest):
        from .scenario import element_trace
        with SLOTS:
            try:
                return element_trace(request.scenario, request.element)
            except KeyError as error:
                raise HTTPException(404, str(error)) from error
            except (RuntimeError, ValueError, OSError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error

    @app.post("/api/analysis")
    def analysis(request: AnalysisRequest):
        from . import frequency
        with SLOTS:
            try:
                return frequency.analyze(request.scenario, request.t_op_years)
            except (RuntimeError, ValueError, OSError, np.linalg.LinAlgError) as error:
                raise HTTPException(422, f"Analysis failed: {error}") from error

    @app.post("/api/flows")
    def flows(scenario: Scenario):
        from . import flows as fl
        with SLOTS:
            try:
                return fl.sector_flows(scenario)
            except (RuntimeError, ValueError, OSError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error

    @app.post("/api/wireflow")
    def wireflow(scenario: Scenario):
        """Current along every drawn (non-ground) wire over time, for the moving dots on the circuit map."""
        from . import wireflow as wf
        with SLOTS:
            try:
                return wf.wire_currents(scenario)
            except (RuntimeError, ValueError, OSError) as error:
                raise HTTPException(422, f"Simulation failed: {error}") from error

    @app.post("/api/transfer")
    def transfer(request: TransferRequest):
        """Transfer function between two elements (an extra flow into the first, the current of the second)."""
        from . import transfer as tf
        with SLOTS:
            try:
                return tf.transfer(request.scenario, request.input, request.output, request.closed, request.t_op_years)
            except KeyError as error:
                raise HTTPException(404, str(error).strip("'")) from error
            except (RuntimeError, ValueError, OSError, np.linalg.LinAlgError) as error:
                raise HTTPException(422, f"Transfer function failed: {error}") from error

    def _weights(r: "RobustRequest"):
        from . import robust as rb
        return rb.Weights(r.M, r.wB, r.delta, r.ks_max)

    @app.post("/api/robust")
    def robust(request: RobustRequest):
        """H-infinity and mu measures of the current rule against the plant family."""
        from . import robust as rb
        with SLOTS:
            try:
                return rb.evaluate(request.scenario, request.t_op_years, _weights(request))
            except (RuntimeError, ValueError, OSError, np.linalg.LinAlgError) as error:
                raise HTTPException(422, f"Robustness analysis failed: {error}") from error

    @app.post("/api/robust/tune")
    def robust_tune(request: RobustRequest):
        """PID gains from a fixed-structure H-infinity or mu design."""
        from . import robust as rb
        with SLOTS:
            try:
                return rb.tune(request.scenario, request.t_op_years, _weights(request), request.method, request.free)
            except (RuntimeError, ValueError, OSError, np.linalg.LinAlgError) as error:
                raise HTTPException(422, f"Tuning failed: {error}") from error

    @app.post("/api/sweep")
    def sweep(request: SweepRequest):
        from . import frequency
        with SLOTS:
            try:
                return frequency.sweep(request.scenario, request.t_op_years, request.ki_max, request.kd_max, request.n)
            except (RuntimeError, ValueError, OSError, np.linalg.LinAlgError) as error:
                raise HTTPException(422, f"Sweep failed: {error}") from error

    if (DIST / "assets").exists():
        app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/")
    def index():
        if not (DIST / "index.html").exists():
            raise HTTPException(503, "Front end not built. Run npm run build in monetary_frontend/.")
        return FileResponse(DIST / "index.html", headers={"Cache-Control": "no-store"})

    return app
