"""Local browser application for interactive city and base-station generation."""

from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.util
import io
import json
import math
import os
import re
import socket
import threading
import uuid
import webbrowser
from dataclasses import asdict
from functools import lru_cache, partial
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

from .config import BaseStationConfig, config_from_mapping, load_config
from .pipeline import generate
from .profiles import CITY_PROFILES
from .replay import (
    DEFAULT_TEST_SEEDS,
    ExperimentRegistry,
    extract_radio_volume_3d,
    load_local_paths_config,
    reconstruct_city_trajectories,
)
from .runtime import RadioMapLookup
from .schema import load_scene

PROJECT_ROOT = Path(__file__).resolve().parents[2]
WEB_ROOT = Path(__file__).resolve().parent / "web"
MAX_REQUEST_BYTES = 25_000_000
_EXTERNAL_RUNS: dict[str, Path] = {}
_REGISTRY_LOCK = threading.Lock()
DOWNLOAD_FILES = {
    "scene.json",
    "base_station_manifest.json",
    "scene.obj",
    "preview.svg",
    "config.json",
    "manifest.json",
    "radio_manifest.json",
    "radio_volume.npz",
}

RADIO_QUALITY_PRESETS = {
    "quick": {"cell_size_m": 40.0, "samples_per_logical_sector": 4096, "max_depth": 4},
    "balanced": {"cell_size_m": 20.0, "samples_per_logical_sector": 65536, "max_depth": 8},
    "detailed": {"cell_size_m": 10.0, "samples_per_logical_sector": 1048576, "max_depth": 12},
}


def default_visualizer_output_root() -> Path:
    """Return a user-writable output directory for the local application."""
    override = os.environ.get("WCF_VISUALIZER_OUTPUT")
    if override:
        return Path(override).expanduser()
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "WirelessCityFactory" / "outputs"
    return Path.home() / ".wireless_city_factory" / "outputs"


def _jsonable(value: Any) -> Any:
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, tuple):
        return [_jsonable(item) for item in value]
    if isinstance(value, list):
        return [_jsonable(item) for item in value]
    return value


def preset_catalog(project_root: Path = PROJECT_ROOT) -> dict[str, Any]:
    city_presets = {
        name: {
            "label": {
                "dense_highrise_grid": "密集高层网格",
                "irregular_midrise": "不规则中层城区",
                "compact_radial_lowrise": "紧凑放射低层",
                "sparse_suburban": "稀疏低层郊区",
            }[name],
            **_jsonable(profile),
        }
        for name, profile in CITY_PROFILES.items()
    }
    base_station_presets: dict[str, Any] = {}
    for key, label, filename, description in (
        (
            "low_band_wide_area",
            "低频广域通信站",
            "low_band_wide_area_1km.yaml",
            "700 MHz 广域通信工程参考；频段类别有政策与产业依据，具体射频和部署数值是仿真代理。",
        ),
        (
            "sub6_low_altitude_macro",
            "Sub-6 GHz 低空宏站",
            "sub6_low_altitude_macro_1km.yaml",
            "3.5 GHz 公网低空增强参考；采用 3GPP 宏站几何，功率、站高和密度是可配置仿真代理。",
        ),
        (
            "isac_49_experimental",
            "4.9 GHz 通感一体实验站",
            "isac_49_experimental_1km.yaml",
            "国内公开试点支持的实验类型；4.9 GHz 有案例依据，功率、阵列、站高和密度仍需标定。",
        ),
        (
            "mmwave_isac_experimental",
            "毫米波通感实验站",
            "mmwave_isac_experimental_1km.yaml",
            "面向重点区域的探索性通感预设；遮挡敏感，所有数值均按仿真代理处理。",
        ),
        (
            "uma_reference",
            "3GPP UMa 校准参考",
            "uma_reference_1km.yaml",
            "用于传播模型校准的 UMa 几何参考，不是国内低空基站产品标准。",
        ),
        (
            "umi_reference",
            "3GPP UMi 街谷校准参考",
            "umi_reference_1km.yaml",
            "用于传播模型校准的 UMi 街谷几何参考，不是国内低空基站产品标准。",
        ),
    ):
        config = load_config(project_root / "configs" / "base_station_profiles" / filename)
        base_station_presets[key] = {
            "label": label,
            "description": description,
            "values": _jsonable(asdict(config.city.base_stations)),
        }
    return {
        "city": city_presets,
        "base_station": base_station_presets,
        "custom_base_station_defaults": _jsonable(asdict(BaseStationConfig())),
        "capabilities": {
            "sionna_rt_installed": importlib.util.find_spec("sionna") is not None
            and importlib.util.find_spec("mitsuba") is not None,
            "radio_quality": RADIO_QUALITY_PRESETS,
        },
    }


def config_from_visualizer_payload(
    payload: dict[str, Any],
    *,
    output: Path | str = "examples/outputs/visualizer",
):
    if not isinstance(payload, dict) or not isinstance(payload.get("city"), dict):
        raise TypeError("Request must contain a city object.")
    seed = payload.get("seed", 20260821)
    city = payload["city"]
    size = city.get("size_m", [])
    if not isinstance(size, list) or len(size) != 2:
        raise ValueError("city.size_m must contain X and Y dimensions.")
    if any(float(value) > 2_000.0 for value in size):
        raise ValueError("The visualizer limits each city dimension to 2,000 m.")
    building = city.get("building", {})
    stations = city.get("base_stations", {})
    if float(building.get("density_per_km2", 0.0)) > 1_000.0:
        raise ValueError("Building density exceeds the visualizer limit of 1,000/km².")
    if float(stations.get("density_per_km2", 0.0)) > 100.0:
        raise ValueError("Base-station density exceeds the visualizer limit of 100/km².")
    radio = payload.get("radio", {})
    if not isinstance(radio, dict):
        raise TypeError("radio must be an object.")
    radio_enabled = bool(radio.get("enabled", False))
    quality = str(radio.get("quality", "quick"))
    if quality not in RADIO_QUALITY_PRESETS:
        raise ValueError(f"Unknown radio quality preset: {quality}")
    quality_values = RADIO_QUALITY_PRESETS[quality]
    carrier_frequency_hz = float(stations.get("carrier_frequency_hz", 4.9e9))
    bandwidth_hz = float(stations.get("bandwidth_hz", 100e6))
    measurement_height_m = float(radio.get("height_m", city.get("task", {}).get("altitude_m", 65.0)))
    if not 35.0 <= measurement_height_m <= 115.0:
        raise ValueError("Radio measurement height must be between 35 and 115 m.")
    raw = {
        "global": {
            "seed": seed,
            "name": str(payload.get("name", "interactive_city")),
            "output": str(output),
        },
        "city": city,
        "radio": {
            "enabled": radio_enabled,
            "preset": "smoke",
            "frequency_hz": carrier_frequency_hz,
            "bandwidth_hz": bandwidth_hz,
            "cell_size_m": quality_values["cell_size_m"],
            "heights_m": [measurement_height_m],
            "samples_per_logical_sector": quality_values["samples_per_logical_sector"],
            "max_depth": quality_values["max_depth"],
            "antenna_model": str(payload.get("antenna_model", "sector3-tr38901-8x8-dualpol")),
            "tx_power_dbm": stations.get("power_dbm", 44.0),
            "downtilt_deg": stations.get("downtilt_deg", 0.0),
            "sector_azimuths_deg": stations.get("sector_azimuths_deg", [0.0, 120.0, 240.0]),
        },
    }
    return config_from_mapping(raw)


def generate_visualizer_run(
    payload: dict[str, Any],
    project_root: Path = PROJECT_ROOT,
    *,
    output_root: Path | None = None,
) -> dict[str, Any]:
    config = config_from_visualizer_payload(
        payload,
        output=output_root if output_root is not None else "examples/outputs/visualizer",
    )
    result = generate(config, project_root=project_root)
    run_dir = Path(result["output_dir"])
    scene = json.loads((run_dir / "scene.json").read_text(encoding="utf-8"))
    stations = json.loads((run_dir / "base_station_manifest.json").read_text(encoding="utf-8"))
    downloads = {
        name: f"/api/runs/{result['run_id']}/{name}"
        for name in sorted(DOWNLOAD_FILES)
        if (run_dir / name).is_file()
    }
    response = {
        "status": "complete",
        "run_id": result["run_id"],
        "reused": bool(result.get("reused", False)),
        "scene": scene,
        "base_station_manifest": stations,
        "downloads": downloads,
    }
    if (run_dir / "radio_volume.npz").is_file():
        response["radio"] = _radio_layer(run_dir)
    else:
        response["radio"] = None
    return response


def _radio_layer(
    run_dir: Path,
    *,
    preferred_height_m: float | None = None,
    interf_load_rho: float = 0.50,
) -> dict[str, Any]:
    """Return one compact, browser-ready horizontal slice plus 3D multi-layer SINR volume."""
    import numpy as np

    radio_manifest = json.loads((run_dir / "radio_manifest.json").read_text(encoding="utf-8"))
    radio_config = radio_manifest["metadata"]["config"]

    with np.load(run_dir / "radio_volume.npz", allow_pickle=False) as volume:
        x_m = np.asarray(volume["x_m"], dtype=float)
        y_m = np.asarray(volume["y_m"], dtype=float)
        z_m = np.asarray(volume["z_m"], dtype=float)
        transmitter_ids = [str(value) for value in volume["base_station_ids"].tolist()]
        z_index = (
            int(np.argmin(np.abs(z_m - float(preferred_height_m))))
            if preferred_height_m is not None and len(z_m) > 0
            else 0
        )
        if "rss_dbm" in volume.files or "rsrp_dbm" in volume.files:
            power_key = "rss_dbm" if "rss_dbm" in volume.files else "rsrp_dbm"
            rss_slice = np.asarray(volume[power_key][:, z_index, :, :], dtype=float)
            serving_indices = np.argmax(rss_slice, axis=0)
            best_rss = np.take_along_axis(rss_slice, serving_indices[None, :, :], axis=0)[0]
            serving_sinr = np.take_along_axis(
                np.asarray(volume["sinr_db"][:, z_index, :, :], dtype=float),
                serving_indices[None, :, :],
                axis=0,
            )[0]
        else:
            pg_slice = np.asarray(volume["path_gain_linear"][:, z_index, :, :], dtype=float)
            tx_powers = radio_manifest.get("metadata", {}).get("transmitter_power_dbm")
            tx_dbm = (
                np.asarray(tx_powers, dtype=float)[:, None, None]
                if tx_powers is not None
                else float(radio_config.get("tx_power_dbm", 49.0))
            )
            rx_w = np.maximum(pg_slice * (10.0 ** ((tx_dbm - 30.0) / 10.0)), np.finfo(float).tiny)
            serving_indices = np.argmax(rx_w, axis=0)
            sig_w = np.take_along_axis(rx_w, serving_indices[None, :, :], axis=0)[0]
            best_rss = 10.0 * np.log10(np.maximum(sig_w * 1e3, np.finfo(float).tiny))
            bw_hz = float(radio_config.get("bandwidth_hz", 100e6))
            temp_k = float(radio_config.get("temperature_k", 290.0))
            nf_db = float(radio_config.get("noise_figure_db", 9.0))
            noise_w = 1.380649e-23 * temp_k * bw_hz * (10.0 ** (nf_db / 10.0))
            interf_w = np.maximum(0.0, np.sum(rx_w, axis=0) - sig_w)
            serving_sinr = 10.0 * np.log10(np.maximum(sig_w / np.maximum(noise_w + interf_w, np.finfo(float).tiny), np.finfo(float).tiny))
    serving_ids = np.asarray(transmitter_ids, dtype=object)[serving_indices]

    detection_threshold_dbm = -125.0
    valid_mask = np.isfinite(best_rss) & (best_rss >= detection_threshold_dbm)

    def summary(values: Any) -> dict[str, float | None]:
        finite = np.asarray(values, dtype=float)[valid_mask]
        finite = finite[np.isfinite(finite)]
        if not finite.size:
            return {key: None for key in ("minimum", "p05", "median", "p95", "maximum")}
        return {
            "minimum": float(np.min(finite)),
            "p05": float(np.percentile(finite, 5)),
            "median": float(np.median(finite)),
            "p95": float(np.percentile(finite, 95)),
            "maximum": float(np.max(finite)),
        }

    def clean_list(values: np.ndarray) -> list[float | None]:
        return [float(v) if math.isfinite(float(v)) else None for v in values.ravel()]

    quality = next(
        (
            name
            for name, values in RADIO_QUALITY_PRESETS.items()
            if float(radio_config.get("cell_size_m", -1.0)) == values["cell_size_m"]
            and int(radio_config.get("samples_per_logical_sector", -1))
            == values["samples_per_logical_sector"]
            and int(radio_config.get("max_depth", -1)) == values["max_depth"]
        ),
        "custom",
    )
    cell_size = float(radio_config.get("cell_size_m", 0.0))
    if cell_size <= 0.0 and len(x_m) > 1:
        cell_size = float(abs(x_m[1] - x_m[0]))
    clean_rss = clean_list(best_rss)
    clean_sinr = clean_list(serving_sinr)
    return {
        "status": "complete",
        "backend": "sionna-rt-2.x",
        "height_m": float(z_m[z_index]),
        "available_heights_m": [float(v) for v in z_m.tolist()],
        "frequency_hz": float(radio_config["frequency_hz"]),
        "bandwidth_hz": float(radio_config["bandwidth_hz"]),
        "cell_size_m": cell_size,
        "quality": quality,
        "power_metric": "wideband_rss_dbm",
        "sinr_model": "full-buffer-reuse-1-all-sectors",
        "detection_threshold_dbm": detection_threshold_dbm,
        "x_m": x_m.tolist(),
        "y_m": y_m.tolist(),
        "best_rss_dbm": clean_rss,
        "best_rsrp_dbm": clean_rss,
        "serving_sinr_db": clean_sinr,
        "serving_cell": np.where(valid_mask, serving_ids, None).ravel().tolist(),
        "valid_mask": valid_mask.ravel().tolist(),
        "coverage": {
            "valid_cells": int(np.count_nonzero(valid_mask)),
            "total_cells": int(valid_mask.size),
            "fraction": float(np.mean(valid_mask)),
        },
        "summary": {
            "rss": summary(best_rss),
            "rsrp": summary(best_rss),
            "sinr": summary(serving_sinr),
        },
        "volume_3d": extract_radio_volume_3d(run_dir, interf_load_rho=interf_load_rho),
    }


def _register_external_run(run_dir: Path) -> str:
    resolved = run_dir.resolve()
    digest = hashlib.sha1(str(resolved).encode("utf-8")).hexdigest()[:12]
    run_id = f"ext-{resolved.name}-{digest}"
    with _REGISTRY_LOCK:
        _EXTERNAL_RUNS[run_id] = resolved
    return run_id


def _run_dir(output_root: Path, run_id: str) -> Path:
    with _REGISTRY_LOCK:
        ext = _EXTERNAL_RUNS.get(run_id)
    if ext is not None and ext.is_dir():
        return ext
    if Path(run_id).name != run_id:
        raise ValueError("Invalid run ID.")
    run_dir = output_root / run_id
    if not run_dir.is_dir():
        raise FileNotFoundError(f"Unknown run: {run_id}")
    return run_dir


@lru_cache(maxsize=8)
def _load_radio_lookup(run_dir: str) -> RadioMapLookup:
    return RadioMapLookup.load(run_dir)


def _bundle_response(run_dir: Path, *, cruise_height_m: float = 65.0) -> dict[str, Any]:
    run_id = _register_external_run(run_dir)
    scene = json.loads((run_dir / "scene.json").read_text(encoding="utf-8"))
    stations = json.loads((run_dir / "base_station_manifest.json").read_text(encoding="utf-8"))
    downloads = {
        name: f"/api/runs/{run_id}/{name}"
        for name in sorted(DOWNLOAD_FILES)
        if (run_dir / name).is_file()
    }
    radio = (
        _radio_layer(run_dir, preferred_height_m=cruise_height_m)
        if (run_dir / "radio_volume.npz").is_file()
        else None
    )
    return {
        "status": "complete",
        "run_id": run_id,
        "reused": True,
        "scene": scene,
        "base_station_manifest": stations,
        "downloads": downloads,
        "radio": radio,
    }


def list_visualizer_experiments(project_root: Path, output_root: Path) -> dict[str, Any]:
    registry = ExperimentRegistry(project_root, output_root)
    return registry.refresh()


def load_visualizer_experiment(
    payload: dict[str, Any],
    project_root: Path,
    output_root: Path,
) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise TypeError("Request must be a JSON object.")
    registry = ExperimentRegistry(project_root, output_root)
    registry.refresh()

    cruise_altitude_m = float(payload.get("cruise_altitude_m", 65.0))
    bundle_id = payload.get("scene_bundle_id")
    bench_id = payload.get("benchmark_id")
    uploaded_bench = payload.get("uploaded_benchmark")
    bench_path: Path | None = None

    # Case 1: Load a precomputed scene bundle without trajectories
    if bundle_id and not bench_id and not uploaded_bench:
        run_dir = registry.bundles_by_id.get(str(bundle_id))
        if run_dir is None:
            raise FileNotFoundError(f"未找到场景包: {bundle_id}")
        resp = _bundle_response(run_dir, cruise_height_m=cruise_altitude_m)
        resp["replay"] = None
        return resp

    # Case 2: Load benchmark trajectories (either discovered on disk or uploaded from browser)
    if isinstance(uploaded_bench, dict):
        bench_data = uploaded_bench
        bench_label = str(payload.get("uploaded_name", "本地导入轨迹"))
    elif bench_id:
        bench_path = registry.benchmarks_by_id.get(str(bench_id))
        if bench_path is None:
            raise FileNotFoundError(f"未找到实验结果文件: {bench_id}")
        bench_data = json.loads(bench_path.read_text(encoding="utf-8"))
        bench_label = bench_path.parent.name
    else:
        raise ValueError("请指定实验结果集、导入轨迹 JSON 或选择预计算场景包。")

    cfg = bench_data.get("config", {}) if isinstance(bench_data.get("config"), dict) else {}
    is_50m = (bench_path is not None and "_50m" in str(bench_path).lower()) or (
        abs(float(cfg.get("h_uav_m", 0.0)) - 50.0) < 1.0
    )
    if "h_uav_m" in cfg and cfg["h_uav_m"] is not None:
        cruise_altitude_m = float(cfg["h_uav_m"])
    elif is_50m:
        cruise_altitude_m = 50.0

    # Normalize standalone single-trajectory JSON into benchmark schema if needed
    if "methods" not in bench_data and ("path_xy" in bench_data or "positions_m" in bench_data):
        pts = bench_data.get("path_xy")
        if pts is None and "positions_m" in bench_data:
            pts = [[p[0], p[1]] for p in bench_data["positions_m"]]
        city_key = str(payload.get("city") or bench_data.get("city") or "irregular_midrise")
        bench_data = {
            "config": {"dt": float(bench_data.get("dt", 0.2))},
            "methods": {
                str(bench_data.get("method", "Imported Trajectory")): {
                    "trajectories": {
                        city_key: {
                            "m0": {
                                "mission_name": "m0",
                                "start_xy": pts[0] if pts else [100.0, 100.0],
                                "goal_xy": pts[-1] if pts else [900.0, 900.0],
                                "path_xy": pts or [],
                                "sinrs_db": bench_data.get("sinrs_db", []),
                                "clearances_m": bench_data.get("clearances_m", []),
                                "goal_reached": bool(bench_data.get("goal_reached", True)),
                                "collision": bool(bench_data.get("collision", False)),
                            }
                        }
                    }
                }
            },
        }

    # Determine available cities in this benchmark
    available_cities: list[str] = []
    for m_val in bench_data.get("methods", {}).values():
        if isinstance(m_val, dict):
            for c_key in m_val.get("trajectories", {}).keys():
                if c_key not in available_cities:
                    available_cities.append(c_key)
    if not available_cities:
        raise ValueError("该 JSON 文件中未包含可回放的 trajectories 轨迹数据。")

    city_name = str(payload.get("city") or available_cities[0])
    if city_name not in available_cities:
        city_name = available_cities[0]

    # Locate matching precomputed 3D city + Sionna RT bundle, or synthesize deterministic city
    run_dir = (
        registry.bundles_by_id.get(str(bundle_id))
        if bundle_id
        else registry.resolve_city_bundle(city_name, bench_data.get("config"), bench_path=bench_path)
    )
    if run_dir is not None:
        resp = _bundle_response(run_dir, cruise_height_m=cruise_altitude_m)
        scene_obj = load_scene(run_dir / "scene.json")
        radio_lookup = (
            _load_radio_lookup(str(run_dir)) if (run_dir / "radio_volume.npz").is_file() else None
        )
    else:
        # Fallback: generate exact procedural city for this morphology & test seed
        preset_profile = CITY_PROFILES.get(city_name, CITY_PROFILES["irregular_midrise"])
        bs_cfg = load_config(project_root / "configs" / "base_station_profiles" / "isac_49_experimental_1km.yaml")
        seed = DEFAULT_TEST_SEEDS.get(city_name, 202692)
        gen_payload = {
            "name": f"replay_{city_name}",
            "seed": seed,
            "city": {
                "size_m": [1000.0, 1000.0],
                "morphology": preset_profile["morphology"],
                "building": {"profile": city_name, **_jsonable(preset_profile["building"])},
                "roads": _jsonable(preset_profile["roads"]),
                "base_stations": _jsonable(asdict(bs_cfg.city.base_stations)),
                "task": {"altitude_m": cruise_altitude_m, "altitude_range_m": [35, 115], "count": 1},
                "validation": {"grid_resolution_m": 5, "minimum_largest_component_fraction": 0.95},
            },
            "antenna_model": bs_cfg.city.base_stations.antenna_model,
            "radio": {"enabled": False, "quality": "quick", "height_m": cruise_altitude_m},
        }
        resp = generate_visualizer_run(gen_payload, project_root, output_root=output_root)
        gen_dir = _run_dir(output_root, resp["run_id"])
        scene_obj = load_scene(gen_dir / "scene.json")
        radio_lookup = None

    replay_data = reconstruct_city_trajectories(
        bench_data,
        city_name,
        scene=scene_obj,
        radio_lookup=radio_lookup,
        cruise_altitude_m=cruise_altitude_m,
    )
    replay_data["source_label"] = bench_label
    replay_data["available_cities"] = available_cities
    resp["replay"] = replay_data
    return resp


_RECORD_SESSIONS: dict[str, dict[str, Any]] = {}
_RECORD_LOCK = threading.Lock()


def _resolve_replay_export_dir(output_root: Path, project_root: Path | None = None) -> Path:
    env_dir = os.environ.get("WCF_REPLAY_EXPORT_DIR", "").strip()
    if env_dir:
        target = Path(env_dir).expanduser()
        target.mkdir(parents=True, exist_ok=True)
        return target
    local_dir = load_local_paths_config(project_root or PROJECT_ROOT).get("replay_export_dir", "")
    if isinstance(local_dir, str) and local_dir.strip():
        target = Path(local_dir.strip()).expanduser()
        if target.parent.exists():
            target.mkdir(parents=True, exist_ok=True)
            return target
    fallback = output_root / "replay_3d"
    fallback.mkdir(parents=True, exist_ok=True)
    return fallback


def start_recording_session(output_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise TypeError("Request must be a JSON object.")
    raw_name = str(payload.get("basename") or "aerocity_sinr_replay")
    safe_name = re.sub(r"[^A-Za-z0-9._-]+", "_", raw_name).strip("._") or "aerocity_sinr_replay"
    fps = float(max(5, min(60, int(payload.get("fps", 30)))))
    width = int(max(320, min(1920, int(payload.get("width", 1280)))))
    height = int(max(240, min(1080, int(payload.get("height", 720)))))
    total_frames = max(1, int(payload.get("total_frames", 180)))
    gif_stride = max(2, math.ceil(total_frames / 90))

    import cv2

    export_dir = _resolve_replay_export_dir(output_root)
    mp4_path = export_dir / f"{safe_name}.mp4"
    writer = cv2.VideoWriter(
        str(mp4_path),
        cv2.VideoWriter_fourcc(*"mp4v"),
        fps,
        (width, height),
    )
    if not writer.isOpened():
        raise RuntimeError(f"无法打开视频编码器写入: {mp4_path}")

    session_id = uuid.uuid4().hex[:12]
    with _RECORD_LOCK:
        _RECORD_SESSIONS[session_id] = {
            "basename": safe_name,
            "export_dir": export_dir,
            "mp4_path": mp4_path,
            "fps": fps,
            "width": width,
            "height": height,
            "gif_stride": gif_stride,
            "writer": writer,
            "frames_rgb": [],
            "frame_count": 0,
        }
    return {"ok": True, "session_id": session_id, "mp4_path": str(mp4_path)}


def _decode_recording_frame(data_url: str, target_size: tuple[int, int]) -> tuple[Any, Any]:
    """Decode one base64 image data URL into aligned RGB and BGR numpy arrays."""
    import cv2
    import numpy as np
    from PIL import Image

    if "," not in data_url:
        raise ValueError("Invalid image_data_url.")
    b64 = data_url.split(",", 1)[1]
    raw_bytes = base64.b64decode(b64)
    img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
    if img.size != target_size:
        img = img.resize(target_size, Image.Resampling.LANCZOS)
    rgb = np.asarray(img, dtype=np.uint8)
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    return rgb, bgr


def _append_frame_locked(sess: dict[str, Any], rgb: Any, bgr: Any) -> int:
    """Write one frame to the active session under `_RECORD_LOCK`."""
    sess["writer"].write(bgr)
    sess["frame_count"] += 1
    stride = int(sess.get("gif_stride", 2))
    # Keep bounded frames (~90 max) for compact GIF & keyframe sheet generation
    if len(sess["frames_rgb"]) == 0 or sess["frame_count"] % stride == 0:
        sess["frames_rgb"].append(rgb)
    return int(sess["frame_count"])


def append_recording_frame(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise TypeError("Request must be a JSON object.")
    session_id = str(payload.get("session_id") or "")
    data_url = str(payload.get("image_data_url") or "")
    if not session_id or "," not in data_url:
        raise ValueError("Missing session_id or invalid image_data_url.")

    with _RECORD_LOCK:
        sess = _RECORD_SESSIONS.get(session_id)
        if sess is None:
            raise ValueError(f"Unknown recording session: {session_id}")
        target_size = (sess["width"], sess["height"])

    rgb, bgr = _decode_recording_frame(data_url, target_size)
    with _RECORD_LOCK:
        sess = _RECORD_SESSIONS.get(session_id)
        if sess is None:
            raise ValueError(f"Unknown recording session: {session_id}")
        count = _append_frame_locked(sess, rgb, bgr)
    return {"ok": True, "frame_count": count}


def append_recording_frames(payload: dict[str, Any]) -> dict[str, Any]:
    """Idempotently decode and append a contiguous batch of video frames."""
    if not isinstance(payload, dict):
        raise TypeError("Request must be a JSON object.")
    session_id = str(payload.get("session_id") or "")
    start_index = int(payload.get("start_index", 0))
    frames = payload.get("frames")
    if not session_id or not isinstance(frames, list) or not frames:
        raise ValueError("Missing session_id or non-empty frames list.")

    with _RECORD_LOCK:
        sess = _RECORD_SESSIONS.get(session_id)
        if sess is None:
            raise ValueError(f"Unknown recording session: {session_id}")
        target_size = (sess["width"], sess["height"])
        written = int(sess["frame_count"])

    decoded: list[tuple[int, Any, Any]] = []
    for offset, item in enumerate(frames):
        frame_idx = start_index + offset
        if not isinstance(item, str) or "," not in item:
            raise ValueError(f"Invalid frame payload at index {frame_idx}.")
        if frame_idx < written:
            continue
        rgb, bgr = _decode_recording_frame(item, target_size)
        decoded.append((frame_idx, rgb, bgr))

    with _RECORD_LOCK:
        sess = _RECORD_SESSIONS.get(session_id)
        if sess is None:
            raise ValueError(f"Unknown recording session: {session_id}")
        for frame_idx, rgb, bgr in decoded:
            if frame_idx >= sess["frame_count"]:
                _append_frame_locked(sess, rgb, bgr)
        count = int(sess["frame_count"])
    return {"ok": True, "frame_count": count}


def finish_recording_session(payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise TypeError("Request must be a JSON object.")
    session_id = str(payload.get("session_id") or "")
    with _RECORD_LOCK:
        sess = _RECORD_SESSIONS.pop(session_id, None)
    if sess is None:
        raise ValueError(f"Unknown recording session: {session_id}")

    from PIL import Image

    sess["writer"].release()
    export_dir: Path = sess["export_dir"]
    safe_name: str = sess["basename"]
    mp4_path: Path = sess["mp4_path"]
    gif_path = export_dir / f"{safe_name}.gif"
    keyframes_path = export_dir / f"{safe_name}_keyframes.png"

    sampled_frames = sess["frames_rgb"]
    if sampled_frames:
        gif_imgs = [
            Image.fromarray(arr).resize((800, 450), Image.Resampling.LANCZOS).convert("P", palette=Image.Palette.ADAPTIVE, colors=128)
            for arr in sampled_frames
        ]
        stride = int(sess.get("gif_stride", 2))
        gif_duration_ms = max(40, int(round(1000.0 * stride / max(1.0, sess["fps"]))))
        gif_imgs[0].save(
            gif_path,
            save_all=True,
            append_images=gif_imgs[1:],
            duration=gif_duration_ms,
            loop=0,
            optimize=True,
        )

        # Build 2x2 keyframe sheet (1280 x 720)
        n_s = len(sampled_frames)
        pick_indices = [
            min(n_s - 1, int(round(r * (n_s - 1))))
            for r in (0.08, 0.36, 0.68, 0.96)
        ]
        tile_w, tile_h = 640, 360
        sheet = Image.new("RGB", (tile_w * 2, tile_h * 2), (248, 250, 252))
        for k, idx in enumerate(pick_indices):
            tile = Image.fromarray(sampled_frames[idx]).resize((tile_w, tile_h), Image.Resampling.LANCZOS)
            sheet.paste(tile, ((k % 2) * tile_w, (k // 2) * tile_h))
        sheet.save(keyframes_path)

    return {
        "ok": True,
        "frame_count": sess["frame_count"],
        "mp4_path": str(mp4_path),
        "gif_path": str(gif_path) if gif_path.is_file() else None,
        "keyframes_path": str(keyframes_path) if keyframes_path.is_file() else None,
    }


def query_visualizer_radio(output_root: Path, payload: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise TypeError("Request must be a JSON object.")
    run_dir = _run_dir(output_root, str(payload.get("run_id", "")))
    position = payload.get("position_m")
    if not isinstance(position, list) or len(position) != 3:
        raise ValueError("position_m must contain x, y and z.")
    return _load_radio_lookup(str(run_dir)).query(position).to_dict()


class VisualizerHandler(SimpleHTTPRequestHandler):
    server_version = "WirelessCityVisualizer/1.0"

    def __init__(self, *args: Any, project_root: Path, output_root: Path, **kwargs: Any) -> None:
        self.project_root = project_root
        self.output_root = output_root
        super().__init__(*args, directory=str(WEB_ROOT), **kwargs)

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _send_json(self, value: Any, status: HTTPStatus = HTTPStatus.OK) -> None:
        body = json.dumps(value, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        path = urlparse(self.path).path
        if path == "/api/presets":
            self._send_json(preset_catalog(self.project_root))
            return
        if path == "/api/experiments":
            self._send_json(list_visualizer_experiments(self.project_root, self.output_root))
            return
        if path.startswith("/api/runs/"):
            self._serve_run_file(path)
            return
        if path == "/":
            self.path = "/index.html"
        super().do_GET()

    def do_POST(self) -> None:
        path = urlparse(self.path).path
        allowed_paths = {
            "/api/generate",
            "/api/radio/query",
            "/api/experiments/load",
            "/api/record/start",
            "/api/record/frame",
            "/api/record/frames",
            "/api/record/finish",
        }
        if path not in allowed_paths:
            self._send_json({"error": "Unknown API endpoint."}, HTTPStatus.NOT_FOUND)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length <= 0 or length > MAX_REQUEST_BYTES:
                raise ValueError("Request body is empty or too large.")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if path == "/api/generate":
                result = generate_visualizer_run(
                    payload,
                    self.project_root,
                    output_root=self.output_root,
                )
            elif path == "/api/experiments/load":
                result = load_visualizer_experiment(
                    payload,
                    self.project_root,
                    self.output_root,
                )
            elif path == "/api/record/start":
                result = start_recording_session(self.output_root, payload)
            elif path == "/api/record/frame":
                result = append_recording_frame(payload)
            elif path == "/api/record/frames":
                result = append_recording_frames(payload)
            elif path == "/api/record/finish":
                result = finish_recording_session(payload)
            else:
                result = query_visualizer_radio(self.output_root, payload)
            self._send_json(result)
        except (json.JSONDecodeError, TypeError, ValueError, RuntimeError, OSError) as exc:
            self._send_json(
                {"error": str(exc), "error_type": type(exc).__name__},
                HTTPStatus.BAD_REQUEST,
            )

    def _serve_run_file(self, path: str) -> None:
        parts = [unquote(item) for item in path.split("/") if item]
        if len(parts) != 4 or parts[:2] != ["api", "runs"]:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        run_id, filename = parts[2], parts[3]
        if filename not in DOWNLOAD_FILES:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        try:
            run_dir = _run_dir(self.output_root, run_id)
        except (ValueError, FileNotFoundError):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        target = run_dir / filename
        if not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        content = target.read_bytes()
        content_type = {
            ".json": "application/json; charset=utf-8",
            ".obj": "text/plain; charset=ascii",
            ".svg": "image/svg+xml",
        }.get(target.suffix.lower(), "application/octet-stream")
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, format: str, *args: Any) -> None:
        print(f"[visualizer] {self.address_string()} {format % args}")


class ExclusiveThreadingHTTPServer(ThreadingHTTPServer):
    """Prevent multiple Windows processes from sharing the same listening port."""

    allow_reuse_address = False
    request_queue_size = 64

    def server_bind(self) -> None:
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if exclusive is not None:
            self.socket.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        super().server_bind()


def _server(
    host: str,
    port: int,
    project_root: Path,
    output_root: Path,
) -> tuple[ThreadingHTTPServer, int]:
    handler = partial(
        VisualizerHandler,
        project_root=project_root,
        output_root=output_root,
    )
    for candidate in range(port, port + 20):
        try:
            return ExclusiveThreadingHTTPServer((host, candidate), handler), candidate
        except OSError as exc:
            if exc.errno not in {48, 98, 10048} and getattr(exc, "winerror", None) != 10048:
                raise
    raise OSError(f"No available port between {port} and {port + 19}.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the AeroCity-RT local 3D visualizer.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args(argv)
    if not WEB_ROOT.is_dir():
        raise FileNotFoundError(f"Visualizer assets are missing: {WEB_ROOT}")
    output_root = default_visualizer_output_root()
    server, port = _server(args.host, args.port, PROJECT_ROOT, output_root)
    url = f"http://{args.host}:{port}/"
    print(f"AeroCity-RT visualizer: {url}")
    print(f"Generated files: {output_root}")
    print("Press Ctrl+C to stop.")
    if not args.no_browser:
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
