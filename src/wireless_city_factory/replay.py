"""Experiment trajectory loading, 3D kinematics reconstruction, and volumetric SINR extraction."""

from __future__ import annotations

import hashlib
import json
import math
import os
from pathlib import Path
from typing import Any

import numpy as np

from .base_stations import load_base_station_manifest
from .runtime import RadioMapLookup
from .schema import Scene, load_scene

CITY_LABELS_ZH = {
    "dense_highrise_grid": "密集高层网格",
    "irregular_midrise": "不规则中层城区",
    "compact_radial_midrise": "紧凑放射中层",
    "compact_radial_lowrise": "紧凑放射低层",
    "sparse_suburban": "稀疏低层郊区",
}

DEFAULT_TEST_SEEDS = {
    "dense_highrise_grid": 202691,
    "irregular_midrise": 202692,
    "compact_radial_midrise": 202693,
    "compact_radial_lowrise": 202693,
    "sparse_suburban": 202694,
}

METHOD_COLORS = {
    "Proposed CommDreamer": "#b22222",
    "Geometry-Only WM": "#1f77b4",
    "Model-Free PPO": "#7f7f7f",
    "Reactive LiDAR APF": "#2ca02c",
    "Reactive APF": "#2ca02c",
}


def _finite_or_none(value: Any, ndigits: int | None = None) -> float | None:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return round(num, ndigits) if ndigits is not None else num


def _stable_id(prefix: str, path: Path) -> str:
    digest = hashlib.sha1(str(path.resolve()).encode("utf-8")).hexdigest()[:12]
    return f"{prefix}-{digest}"


def load_local_paths_config(project_root: Path) -> dict[str, Any]:
    """Load optional gitignored `.wcf_local.json` local workspace path overrides."""
    cfg_path = project_root / ".wcf_local.json"
    if not cfg_path.is_file():
        return {}
    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def candidate_search_roots(project_root: Path, output_root: Path) -> list[Path]:
    """Return existing local directories where experiment outputs and precomputed datasets may live."""
    candidates: list[Path] = []
    env_paths = os.environ.get("WCF_EXPERIMENT_PATHS", "")
    if env_paths:
        for item in env_paths.split(os.pathsep):
            if item.strip():
                candidates.append(Path(item.strip()).expanduser())

    local_cfg = load_local_paths_config(project_root)
    for item in local_cfg.get("experiment_paths", []):
        if isinstance(item, str) and item.strip():
            candidates.append(Path(item.strip()).expanduser())

    candidates.extend(
        [
            output_root,
            project_root / "outputs",
            project_root / "examples" / "outputs",
        ]
    )
    seen: set[str] = set()
    existing: list[Path] = []
    for root in candidates:
        try:
            if root.is_dir():
                resolved = str(root.resolve())
                if resolved not in seen:
                    seen.add(resolved)
                    existing.append(root.resolve())
        except OSError:
            continue
    return existing


def infer_benchmark_timing(bench: dict[str, Any]) -> dict[str, float | int]:
    """Infer outer control step dt, inner substeps, and episode horizon from a benchmark JSON."""
    cfg = bench.get("config", {}) if isinstance(bench.get("config"), dict) else {}
    if "dt" in cfg and _finite_or_none(cfg["dt"]) is not None:
        dt = float(cfg["dt"])
    else:
        max_disp = 0.0
        methods = bench.get("methods", {})
        if isinstance(methods, dict):
            for m_data in methods.values():
                if not isinstance(m_data, dict):
                    continue
                trajs = m_data.get("trajectories", {})
                if not isinstance(trajs, dict):
                    continue
                for city_map in trajs.values():
                    if not isinstance(city_map, dict):
                        continue
                    for tr in city_map.values():
                        pts = np.asarray(tr.get("path_xy", []), dtype=float)
                        if pts.ndim == 2 and len(pts) >= 2:
                            step_d = float(np.max(np.linalg.norm(pts[1:] - pts[:-1], axis=1)))
                            max_disp = max(max_disp, step_d)
        dt = 0.5 if max_disp > 3.6 else 0.2

    if abs(dt - 0.5) < 1e-3:
        n_substeps = int(cfg.get("n_substeps", 5))
        max_steps = int(cfg.get("max_steps", 240))
    else:
        n_substeps = int(cfg.get("n_substeps", 4))
        max_steps = int(cfg.get("max_steps", 750))
    outer_hz = round(1.0 / max(dt, 1e-4), 2)
    inner_hz = round(outer_hz * n_substeps, 2)
    return {
        "dt": round(dt, 4),
        "n_substeps": n_substeps,
        "max_steps": max_steps,
        "outer_hz": outer_hz,
        "inner_hz": inner_hz,
    }


def extract_radio_volume_3d(
    run_dir: Path,
    *,
    scene: Scene | None = None,
    target_heights_m: tuple[float, ...] = (35.0, 50.0, 65.0),
    max_xy_cells: int = 50,
    interf_load_rho: float = 0.75,
    outage_threshold_db: float = 0.0,
) -> dict[str, Any] | None:
    """Extract compact multi-altitude 3D SINR & RSS slices with solid-building interior masking."""
    vol_path = run_dir / "radio_volume.npz"
    manifest_path = run_dir / "radio_manifest.json"
    scene_path = run_dir / "scene.json"
    if not (vol_path.is_file() and manifest_path.is_file() and scene_path.is_file()):
        return None

    if scene is None:
        scene = load_scene(scene_path)
    radio_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    cfg = radio_manifest.get("metadata", {}).get("config", {})

    with np.load(vol_path, allow_pickle=False) as volume:
        x_full = np.asarray(volume["x_m"], dtype=float)
        y_full = np.asarray(volume["y_m"], dtype=float)
        z_src = np.asarray(volume["z_m"], dtype=float)
        has_pg = "path_gain_linear" in volume.files
        pg_all = np.asarray(volume["path_gain_linear"], dtype=float) if has_pg else None
        power_key = "rss_dbm" if "rss_dbm" in volume.files else "rsrp_dbm"
        rss_all = np.asarray(volume[power_key], dtype=float) if power_key in volume.files else None
        sinr_all = np.asarray(volume["sinr_db"], dtype=float) if "sinr_db" in volume.files else None

    if x_full.size == 0 or y_full.size == 0 or z_src.size == 0:
        return None

    stride_x = max(1, math.ceil(len(x_full) / max_xy_cells))
    stride_y = max(1, math.ceil(len(y_full) / max_xy_cells))
    xs = x_full[::stride_x]
    ys = y_full[::stride_y]
    dx = float(abs(xs[1] - xs[0])) if len(xs) > 1 else float(cfg.get("cell_size_m", 20.0))
    dy = float(abs(ys[1] - ys[0])) if len(ys) > 1 else float(cfg.get("cell_size_m", 20.0))

    if len(z_src) == 1:
        h0 = float(z_src[0])
        heights = [round(max(20.0, h0 - 20.0), 1), round(max(28.0, h0 - 10.0), 1), round(h0, 1)]
        heights = sorted(set(heights))
    else:
        z_lo, z_hi = float(z_src[0]), float(z_src[-1])
        heights = [float(np.clip(z, z_lo, z_hi)) for z in target_heights_m]

    xx, yy = np.meshgrid(xs, ys)
    roof_h = np.zeros_like(xx, dtype=float)
    for bldg in scene.buildings:
        cx, cy, _ = (float(v) for v in bldg["center_m"])
        sx, sy, sz = (float(v) for v in bldg["size_m"])
        hx, hy = sx * 0.5 + 1.5, sy * 0.5 + 1.5
        mask = (xx >= cx - hx) & (xx <= cx + hx) & (yy >= cy - hy) & (yy <= cy + hy)
        if np.any(mask):
            roof_h[mask] = np.maximum(roof_h[mask], sz)

    tx_powers_dbm = radio_manifest.get("metadata", {}).get("transmitter_power_dbm")
    tx_dbm = float(tx_powers_dbm[0]) if tx_powers_dbm else float(cfg.get("tx_power_dbm", 49.0))
    tx_w = 10.0 ** ((tx_dbm - 30.0) / 10.0)
    bw_hz = float(cfg.get("bandwidth_hz", 100e6))
    temp_k = float(cfg.get("temperature_k", 290.0))
    nf_db = float(cfg.get("noise_figure_db", 9.0))
    noise_w = 1.380649e-23 * temp_k * bw_hz * (10.0 ** (nf_db / 10.0))

    layers_sinr: list[list[float | None]] = []
    layers_rss: list[list[float | None]] = []
    finite_sinrs: list[float] = []

    for z_val in heights:
        if pg_all is not None:
            if len(z_src) == 1 or z_val <= z_src[0]:
                pg_z = pg_all[:, 0, ::stride_y, ::stride_x]
            elif z_val >= z_src[-1]:
                pg_z = pg_all[:, -1, ::stride_y, ::stride_x]
            else:
                hi = int(np.searchsorted(z_src, z_val, side="right"))
                lo = max(0, hi - 1)
                hi = min(len(z_src) - 1, hi)
                w = 0.0 if hi == lo else float((z_val - z_src[lo]) / (z_src[hi] - z_src[lo]))
                pg_z = (1.0 - w) * pg_all[:, lo, ::stride_y, ::stride_x] + w * pg_all[:, hi, ::stride_y, ::stride_x]

            rx_w = np.maximum(pg_z * tx_w, 1e-20)
            sig_w = np.max(rx_w, axis=0)
            tot_w = np.sum(rx_w, axis=0)
            interf_w = interf_load_rho * np.maximum(0.0, tot_w - sig_w) + noise_w
            sinr_grid = np.clip(10.0 * np.log10(sig_w / np.maximum(interf_w, 1e-20)), -15.0, 32.0)
            rss_grid = np.clip(10.0 * np.log10(sig_w * 1e3), -135.0, -30.0)
        elif rss_all is not None and sinr_all is not None:
            zi = int(np.argmin(np.abs(z_src - z_val)))
            rss_slice = rss_all[:, zi, ::stride_y, ::stride_x]
            srv = np.argmax(rss_slice, axis=0)
            rss_grid = np.take_along_axis(rss_slice, srv[None, :, :], axis=0)[0]
            sinr_grid = np.take_along_axis(sinr_all[:, zi, ::stride_y, ::stride_x], srv[None, :, :], axis=0)[0]
            sinr_grid = np.clip(sinr_grid, -15.0, 32.0)
        else:
            return None

        air_mask = (roof_h < (z_val - 1.5)) & np.isfinite(sinr_grid) & (rss_grid >= -125.0)
        row_sinr: list[float | None] = []
        row_rss: list[float | None] = []
        for valid, s_val, r_val in zip(air_mask.ravel(), sinr_grid.ravel(), rss_grid.ravel()):
            if bool(valid):
                sv = round(float(s_val), 2)
                rv = round(float(r_val), 2)
                row_sinr.append(sv)
                row_rss.append(rv)
                finite_sinrs.append(sv)
            else:
                row_sinr.append(None)
                row_rss.append(None)
        layers_sinr.append(row_sinr)
        layers_rss.append(row_rss)

    if finite_sinrs:
        arr = np.asarray(finite_sinrs, dtype=float)
        sinr_stats = {
            "minimum": round(float(np.min(arr)), 2),
            "p05": round(float(np.percentile(arr, 5)), 2),
            "median": round(float(np.median(arr)), 2),
            "p95": round(float(np.percentile(arr, 95)), 2),
            "maximum": round(float(np.max(arr)), 2),
        }
    else:
        sinr_stats = {key: None for key in ("minimum", "p05", "median", "p95", "maximum")}

    return {
        "x_m": [round(float(v), 2) for v in xs],
        "y_m": [round(float(v), 2) for v in ys],
        "z_m": [round(float(v), 2) for v in heights],
        "cell_size_m": [round(dx, 2), round(dy, 2)],
        "interf_load_rho": interf_load_rho,
        "outage_threshold_db": outage_threshold_db,
        "layers_sinr_db": layers_sinr,
        "layers_rss_dbm": layers_rss,
        "summary_sinr": sinr_stats,
    }


class ExperimentRegistry:
    """Thread-safe local catalog of discovered benchmarks and precomputed Sionna RT city bundles."""

    def __init__(self, project_root: Path, output_root: Path) -> None:
        self.project_root = project_root
        self.output_root = output_root
        self.benchmarks_by_id: dict[str, Path] = {}
        self.bundles_by_id: dict[str, Path] = {}
        self.city_seed_bundles: dict[tuple[str, int], Path] = {}
        self.city_name_bundles: dict[str, Path] = {}
        self.city_seed_bundles_50m: dict[tuple[str, int], Path] = {}
        self.city_name_bundles_50m: dict[str, Path] = {}

    def refresh(self) -> dict[str, Any]:
        self.benchmarks_by_id.clear()
        self.bundles_by_id.clear()
        self.city_seed_bundles.clear()
        self.city_name_bundles.clear()
        self.city_seed_bundles_50m.clear()
        self.city_name_bundles_50m.clear()

        benchmarks_meta: list[dict[str, Any]] = []
        bundles_meta: list[dict[str, Any]] = []
        roots = candidate_search_roots(self.project_root, self.output_root)

        for root in roots:
            # 1. Discover scene bundles (up to depth 3)
            for scene_file in self._iter_named_files(root, "scene.json", max_depth=3):
                run_dir = scene_file.parent
                if not (run_dir / "base_station_manifest.json").is_file():
                    continue
                bundle_id = _stable_id("bundle", run_dir)
                if bundle_id in self.bundles_by_id:
                    continue
                try:
                    info = self._inspect_bundle(bundle_id, run_dir)
                except (OSError, ValueError, KeyError, json.JSONDecodeError):
                    continue
                self.bundles_by_id[bundle_id] = run_dir
                bundles_meta.append(info)

            # 2. Discover benchmark_results.json files (up to depth 3)
            for bench_file in self._iter_named_files(root, "benchmark_results.json", max_depth=3):
                bench_id = _stable_id("bench", bench_file)
                if bench_id in self.benchmarks_by_id:
                    continue
                try:
                    info = self._inspect_benchmark(bench_id, bench_file)
                except (OSError, ValueError, KeyError, json.JSONDecodeError):
                    continue
                if info["cities"]:
                    self.benchmarks_by_id[bench_id] = bench_file
                    benchmarks_meta.append(info)

        benchmarks_meta.sort(key=lambda item: item.get("mtime", 0.0), reverse=True)
        bundles_meta.sort(key=lambda item: (not item.get("is_test_split", False), item.get("label", "")))
        return {
            "benchmarks": benchmarks_meta,
            "scene_bundles": bundles_meta,
        }

    @staticmethod
    def _iter_named_files(root: Path, filename: str, max_depth: int = 3) -> list[Path]:
        found: list[Path] = []
        root_parts = len(root.parts)
        for current_root, dirs, files in os.walk(root):
            depth = len(Path(current_root).parts) - root_parts
            if depth >= max_depth:
                dirs[:] = []
            else:
                dirs[:] = [d for d in dirs if not d.startswith(".") and d != "__pycache__"]
            if filename in files:
                found.append(Path(current_root) / filename)
        return found

    def _inspect_bundle(self, bundle_id: str, run_dir: Path) -> dict[str, Any]:
        cfg_data = {}
        if (run_dir / "config.json").is_file():
            cfg_data = json.loads((run_dir / "config.json").read_text(encoding="utf-8"))
        profile = (
            cfg_data.get("city", {}).get("building", {}).get("profile")
            or self._guess_profile_from_name(run_dir.name)
            or "custom"
        )
        seed = cfg_data.get("global", {}).get("seed")
        if seed is None:
            seed = self._guess_seed_from_name(run_dir.name)
        has_radio = (run_dir / "radio_volume.npz").is_file() and (run_dir / "radio_manifest.json").is_file()
        is_test = run_dir.parent.name.lower() == "test" or (
            isinstance(seed, int) and seed in DEFAULT_TEST_SEEDS.values()
        )
        is_50m = "_50m" in str(run_dir).lower()
        seed_map = self.city_seed_bundles_50m if is_50m else self.city_seed_bundles
        name_map = self.city_name_bundles_50m if is_50m else self.city_name_bundles
        if profile in CITY_LABELS_ZH and isinstance(seed, int):
            seed_map[(profile, int(seed))] = run_dir
            if is_test or profile not in name_map:
                name_map[profile] = run_dir

        split_tag = "测试集" if is_test else ("训练集" if run_dir.parent.name.lower() == "train" else "本地场景")
        zh = CITY_LABELS_ZH.get(profile, profile)
        alt_tag = " · 50m" if is_50m else ""
        label = (
            f"[{split_tag}] {zh}{alt_tag} (seed={seed})"
            if seed is not None
            else f"[{split_tag}] {run_dir.name}{alt_tag}"
        )
        return {
            "bundle_id": bundle_id,
            "name": run_dir.name,
            "label": label,
            "profile": profile,
            "seed": int(seed) if isinstance(seed, int) else None,
            "has_radio": has_radio,
            "is_test_split": is_test,
        }

    def _inspect_benchmark(self, bench_id: str, bench_file: Path) -> dict[str, Any]:
        raw = json.loads(bench_file.read_text(encoding="utf-8"))
        timing = infer_benchmark_timing(raw)
        methods_obj = raw.get("methods", {})
        methods = list(methods_obj.keys()) if isinstance(methods_obj, dict) else []
        cities: list[str] = []
        missions_by_city: dict[str, list[str]] = {}
        for m_data in methods_obj.values() if isinstance(methods_obj, dict) else []:
            if not isinstance(m_data, dict):
                continue
            trajs = m_data.get("trajectories", {})
            if not isinstance(trajs, dict):
                continue
            for city_name, city_missions in trajs.items():
                if city_name not in cities:
                    cities.append(city_name)
                if isinstance(city_missions, dict):
                    existing = missions_by_city.setdefault(city_name, [])
                    for m_key in city_missions.keys():
                        if m_key not in existing:
                            existing.append(m_key)

        folder = bench_file.parent.name
        parent_tag = bench_file.parent.parent.name
        hz_tag = f"{timing['outer_hz']:.0f}Hz+{timing['inner_hz']:.0f}Hz"
        prefix = f"{parent_tag}/{folder}" if parent_tag and parent_tag != "outputs" else folder
        label = f"{prefix} ({hz_tag} · dt={timing['dt']}s)"
        return {
            "benchmark_id": bench_id,
            "folder": folder,
            "label": label,
            "timing": timing,
            "methods": methods,
            "cities": [
                {"key": c, "label": f"{CITY_LABELS_ZH.get(c, c)} ({c})", "missions": missions_by_city.get(c, [])}
                for c in cities
            ],
            "mtime": round(bench_file.stat().st_mtime, 2),
        }

    @staticmethod
    def _guess_profile_from_name(name: str) -> str | None:
        for key in CITY_LABELS_ZH:
            if name.startswith(key):
                return key
        return None

    @staticmethod
    def _guess_seed_from_name(name: str) -> int | None:
        if "_seed_" in name:
            tail = name.rsplit("_seed_", 1)[1]
            digits = "".join(ch for ch in tail if ch.isdigit())
            if digits:
                return int(digits)
        return None

    def resolve_city_bundle(
        self,
        city_name: str,
        bench_config: dict[str, Any] | None = None,
        *,
        bench_path: Path | None = None,
    ) -> Path | None:
        if not self.bundles_by_id:
            self.refresh()
        is_50m = (bench_path is not None and "_50m" in str(bench_path).lower()) or (
            isinstance(bench_config, dict) and abs(float(bench_config.get("h_uav_m", 65.0)) - 50.0) < 1.0
        )
        pairs = (
            (self.city_seed_bundles_50m, self.city_name_bundles_50m),
            (self.city_seed_bundles, self.city_name_bundles),
        )
        ordered = pairs if is_50m else (pairs[1], pairs[0])
        test_cities = bench_config.get("test_cities", []) if isinstance(bench_config, dict) else []
        default_seed = DEFAULT_TEST_SEEDS.get(city_name)
        for seed_map, name_map in ordered:
            for pair in test_cities:
                if isinstance(pair, list) and len(pair) == 2 and str(pair[0]) == city_name:
                    candidate = seed_map.get((city_name, int(pair[1])))
                    if candidate is not None:
                        return candidate
            if default_seed is not None and (city_name, default_seed) in seed_map:
                return seed_map[(city_name, default_seed)]
            if city_name in name_map:
                return name_map[city_name]
        return None


def reconstruct_city_trajectories(
    bench: dict[str, Any],
    city_name: str,
    *,
    scene: Scene,
    radio_lookup: RadioMapLookup | None = None,
    cruise_altitude_m: float = 65.0,
    interf_load_rho: float = 0.75,
    v_damp: float = 0.65,
) -> dict[str, Any]:
    """Reconstruct smooth 3D UAV kinematics, SO(3) attitude, clearance, and serving BS along saved paths."""
    timing = infer_benchmark_timing(bench)
    dt = float(timing["dt"])
    bench_cfg = bench.get("config", {}) if isinstance(bench.get("config"), dict) else {}
    interf_load_rho = float(bench_cfg.get("interf_load_rho", interf_load_rho))
    outage_threshold_db = float(bench_cfg.get("gamma_th_db", 0.0))
    methods_raw = bench.get("methods", {})
    if not isinstance(methods_raw, dict):
        raise ValueError("Benchmark JSON does not contain a valid 'methods' dictionary.")

    # Pre-extract building AABBs for fast clearance lookup if clearances_m is missing
    if scene.buildings:
        centers = np.asarray([b["center_m"] for b in scene.buildings], dtype=float)
        sizes = np.asarray([b["size_m"] for b in scene.buildings], dtype=float)
        b_min = centers - 0.5 * sizes
        b_max = centers + 0.5 * sizes
    else:
        b_min = np.zeros((0, 3), dtype=float)
        b_max = np.zeros((0, 3), dtype=float)

    stations_by_id = {str(s["base_station_id"]): [float(v) for v in s["position_m"]] for s in scene.base_stations}

    missions_index: dict[str, dict[str, Any]] = {}
    methods_out: dict[str, Any] = {}

    for method_name, m_data in methods_raw.items():
        if not isinstance(m_data, dict):
            continue
        city_trajs = m_data.get("trajectories", {}).get(city_name, {})
        if not isinstance(city_trajs, dict) or not city_trajs:
            continue

        reconstructed_missions: dict[str, Any] = {}
        for mission_key, tr in city_trajs.items():
            pts_xy = np.asarray(tr.get("path_xy", []), dtype=float)
            if pts_xy.ndim != 2 or len(pts_xy) == 0:
                continue
            n_pts = len(pts_xy)
            start_xy = [round(float(v), 2) for v in tr.get("start_xy", pts_xy[0])]
            goal_xy = [round(float(v), 2) for v in tr.get("goal_xy", pts_xy[-1])]
            missions_index.setdefault(
                mission_key,
                {
                    "mission_id": mission_key,
                    "start_m": [start_xy[0], start_xy[1], round(cruise_altitude_m, 2)],
                    "goal_m": [goal_xy[0], goal_xy[1], round(cruise_altitude_m, 2)],
                    "straight_distance_m": round(float(math.hypot(goal_xy[0] - start_xy[0], goal_xy[1] - start_xy[1])), 1),
                },
            )

            vel = np.zeros((n_pts, 2), dtype=float)
            if n_pts >= 2:
                vel[:-1] = (pts_xy[1:] - pts_xy[:-1]) / max(dt, 1e-3)
                vel[-1] = vel[-2]
            acc = np.zeros((n_pts, 2), dtype=float)
            if n_pts >= 3:
                acc[1:-1] = (vel[2:] - vel[:-2]) / max(2.0 * dt, 1e-3)
                acc[0] = (vel[1] - vel[0]) / max(dt, 1e-3)
                acc[-1] = acc[-2]

            dx0, dy0 = goal_xy[0] - pts_xy[0, 0], goal_xy[1] - pts_xy[0, 1]
            cur_yaw = math.atan2(dy0, dx0) if math.hypot(dx0, dy0) > 1e-6 else 0.0
            cur_cam_yaw = cur_yaw
            alpha_yaw = min(1.0, dt / 0.28)
            alpha_cam = min(1.0, dt / 0.85)
            max_tilt = math.radians(32.0)
            g_acc = 9.81

            saved_sinrs = list(tr.get("sinrs_db", []))
            saved_clrs = list(tr.get("clearances_m", []))

            positions_m: list[list[float]] = []
            rpy_rad: list[list[float]] = []
            cam_yaw_rad: list[float] = []
            speeds_mps: list[float] = []
            sinrs_db: list[float | None] = []
            rss_dbm_list: list[float | None] = []
            clearances_m: list[float] = []
            serving_cells: list[str | None] = []
            serving_sites: list[str | None] = []
            serving_positions_m: list[list[float] | None] = []

            for idx in range(n_pts):
                vx, vy = float(vel[idx, 0]), float(vel[idx, 1])
                spd = math.hypot(vx, vy)
                des_yaw = math.atan2(vy, vx) if spd > 0.35 else cur_yaw
                dyaw = math.atan2(math.sin(des_yaw - cur_yaw), math.cos(des_yaw - cur_yaw))
                cur_yaw = math.atan2(math.sin(cur_yaw + alpha_yaw * dyaw), math.cos(cur_yaw + alpha_yaw * dyaw))

                dcam = math.atan2(math.sin(cur_yaw - cur_cam_yaw), math.cos(cur_yaw - cur_cam_yaw))
                cur_cam_yaw = math.atan2(math.sin(cur_cam_yaw + alpha_cam * dcam), math.cos(cur_cam_yaw + alpha_cam * dcam))

                cy, sy = math.cos(cur_yaw), math.sin(cur_yaw)
                fx = float(acc[idx, 0]) + v_damp * vx
                fy = float(acc[idx, 1]) + v_damp * vy
                f_fwd = cy * fx + sy * fy
                f_lat = -sy * fx + cy * fy
                pitch = float(np.clip(math.atan2(f_fwd, g_acc), -max_tilt, max_tilt))
                roll = float(np.clip(math.atan2(-f_lat * math.cos(pitch), g_acc), -max_tilt, max_tilt))

                px, py, pz = float(pts_xy[idx, 0]), float(pts_xy[idx, 1]), float(cruise_altitude_m)
                positions_m.append([round(px, 2), round(py, 2), round(pz, 2)])
                rpy_rad.append([round(roll, 4), round(pitch, 4), round(cur_yaw, 4)])
                cam_yaw_rad.append(round(cur_cam_yaw, 4))
                speeds_mps.append(round(spd, 2))

                # Clearance
                if idx == 0 and len(saved_clrs) >= 1:
                    clr = _finite_or_none(saved_clrs[0], 2)
                elif idx - 1 < len(saved_clrs) and idx >= 1:
                    clr = _finite_or_none(saved_clrs[idx - 1], 2)
                else:
                    clr = None
                if clr is None:
                    clr = _compute_point_clearance(px, py, pz, b_min, b_max)
                clearances_m.append(clr)

                # Radio observation (serving cell + RSS + SINR)
                srv_cell: str | None = None
                srv_site: str | None = None
                srv_pos: list[float] | None = None
                rss_val: float | None = None
                sinr_val: float | None = None
                if radio_lookup is not None:
                    try:
                        gains = radio_lookup._interpolate((px, py, pz))
                        rx_w = gains * (10.0 ** ((radio_lookup.tx_power_dbm - 30.0) / 10.0))
                        best_i = int(np.argmax(rx_w))
                        sig_w = float(rx_w[best_i])
                        rss_candidate = 10.0 * math.log10(max(sig_w * 1e3, 1e-20))
                        if rss_candidate >= -125.0:
                            srv_cell = radio_lookup.transmitter_ids[best_i]
                            meta = radio_lookup._transmitter_metadata.get(srv_cell, {})
                            srv_site = meta.get("site_id")
                            srv_pos = stations_by_id.get(str(srv_site)) if srv_site else None
                            rss_val = round(rss_candidate, 2)
                            noise_w = (
                                1.380649e-23
                                * radio_lookup.temperature_k
                                * radio_lookup.bandwidth_hz
                                * (10.0 ** (radio_lookup.noise_figure_db / 10.0))
                            )
                            interf_w = interf_load_rho * max(0.0, float(np.sum(rx_w)) - sig_w) + noise_w
                            sinr_val = round(10.0 * math.log10(max(sig_w / max(interf_w, 1e-20), 1e-20)), 2)
                    except Exception:
                        pass

                if idx >= 1 and idx - 1 < len(saved_sinrs):
                    saved_s = _finite_or_none(saved_sinrs[idx - 1], 2)
                    if saved_s is not None:
                        sinr_val = saved_s
                elif idx == 0 and len(saved_sinrs) >= 1 and sinr_val is None:
                    sinr_val = _finite_or_none(saved_sinrs[0], 2)

                sinrs_db.append(sinr_val)
                rss_dbm_list.append(rss_val)
                serving_cells.append(srv_cell)
                serving_sites.append(srv_site)
                serving_positions_m.append(srv_pos)

            valid_sinrs = [v for v in sinrs_db if v is not None]
            outage_frac = (
                sum(1 for v in valid_sinrs if v < outage_threshold_db) / len(valid_sinrs) if valid_sinrs else 0.0
            )
            reconstructed_missions[mission_key] = {
                "mission_id": mission_key,
                "goal_reached": bool(tr.get("goal_reached", False)),
                "collision": bool(tr.get("collision", False)),
                "steps": max(0, n_pts - 1),
                "duration_s": round(max(0, n_pts - 1) * dt, 2),
                "mean_sinr_db": round(float(np.mean(valid_sinrs)), 2) if valid_sinrs else None,
                "outage_pct": round(100.0 * outage_frac, 1),
                "min_clearance_m": round(float(min(clearances_m)), 2) if clearances_m else None,
                "positions_m": positions_m,
                "rpy_rad": rpy_rad,
                "cam_yaw_rad": cam_yaw_rad,
                "speeds_mps": speeds_mps,
                "sinrs_db": sinrs_db,
                "rss_dbm": rss_dbm_list,
                "clearances_m": clearances_m,
                "serving_cells": serving_cells,
                "serving_sites": serving_sites,
                "serving_positions_m": serving_positions_m,
            }

        methods_out[method_name] = {
            "color": METHOD_COLORS.get(method_name, "#0f766e"),
            "summary": {
                "success_pct": _finite_or_none(m_data.get("success_pct"), 1),
                "collision_pct": _finite_or_none(m_data.get("collision_pct"), 1),
                "mean_sinr_db": _finite_or_none(m_data.get("mean_sinr_db"), 2),
                "effective_outage_pct": _finite_or_none(m_data.get("effective_outage_pct"), 2),
            },
            "missions": reconstructed_missions,
        }

    return {
        "city": city_name,
        "city_label": CITY_LABELS_ZH.get(city_name, city_name),
        "cruise_altitude_m": cruise_altitude_m,
        "outage_threshold_db": outage_threshold_db,
        "timing": timing,
        "missions": list(missions_index.values()),
        "methods": methods_out,
    }


def _compute_point_clearance(px: float, py: float, pz: float, b_min: np.ndarray, b_max: np.ndarray) -> float:
    if len(b_min) == 0:
        return 100.0
    dx = np.maximum(0.0, np.maximum(b_min[:, 0] - px, px - b_max[:, 0]))
    dy = np.maximum(0.0, np.maximum(b_min[:, 1] - py, py - b_max[:, 1]))
    dz = np.maximum(0.0, np.maximum(b_min[:, 2] - pz, pz - b_max[:, 2]))
    dist = float(np.min(np.sqrt(dx * dx + dy * dy + dz * dz)))
    return round(min(dist, 100.0), 2)
