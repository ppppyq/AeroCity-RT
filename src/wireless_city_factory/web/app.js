import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";

const byId = (id) => document.getElementById(id);
const numberValue = (id) => Number(byId(id).value);
const setValue = (id, value) => { byId(id).value = value ?? ""; };
const setText = (id, value) => { byId(id).textContent = value ?? ""; };
const setReferenceSource = (value) => {
  const target = byId("station-reference-source");
  const source = value || "未提供公开来源";
  const urlMatch = source.match(/https?:\/\/\S+/);
  target.replaceChildren(document.createTextNode(urlMatch ? source.replace(urlMatch[0], "").replace(/[；;\s]+$/, "") : source));
  if (!urlMatch) return;
  const link = document.createElement("a");
  link.className = "preset-source-link";
  link.href = urlMatch[0];
  link.target = "_blank";
  link.rel = "noreferrer";
  link.textContent = "查看公开参考资料";
  target.append(document.createElement("br"), link);
};

const RADIO_COLORS = [0x23083c, 0x652296, 0x21918c, 0x35b779, 0x90d743, 0xfde725];
const LIDAR_EL_STEPS = 16;
const LIDAR_AZ_STEPS = 64;
const LIDAR_RANGE_M = 100.0;
const LIDAR_RAY_COUNT = LIDAR_EL_STEPS * LIDAR_AZ_STEPS;

const state = {
  presets: null,
  downloads: {},
  sceneData: null,
  stationManifest: null,
  runId: null,
  radio: null,
  selected: null,
  layers: {},
  routePlaying: false,
  routeProgress: 0,
  lastFrameTime: performance.now(),
  lastRadioQueryTime: 0,
  radioQueryInFlight: false,
  radioQueryPending: false,
  generationRequestId: 0,
  stationPresetOrigin: null,
  // Experiment replay & chase-cam state
  experimentCatalog: { benchmarks: [], scene_bundles: [] },
  uploadedBenchmark: null,
  uploadedFilename: "",
  replay: null,
  replayActive: false,
  replayPlaying: false,
  replayTimeS: 0,
  replayDurationS: 0,
  chaseEnabled: false,
  chaseSnapNext: true,
  currentPose: {
    positionM: [500, 500, 65],
    rpyRad: [0, 0, 0],
    camYawRad: 0,
    speedMps: 0,
    clearanceM: null,
  },
};

const STATION_FIELD_LABELS = {
  placement_family: "位置策略",
  density_per_km2: "站点密度",
  min_separation_m: "最小站间距",
  height_m: "天线高度",
  height_reference: "高度语义",
  reference_inter_site_distance_m: "参考站间距",
  random_offset_m: "随机偏移",
  power_dbm: "发射功率",
  carrier_frequency_hz: "载波频率",
  bandwidth_hz: "信道带宽",
  downtilt_deg: "下倾角",
  sectors: "扇区数量",
  sector_azimuths_deg: "扇区方位角",
  antenna_model: "天线模型",
};

const FUNCTION_TYPE_LABELS = {
  communication: "通信",
  low_altitude_communication: "低空通信增强",
  communication_and_sensing: "通信与感知",
  propagation_calibration: "传播模型校准",
};

const PARAMETER_STATUS_LABELS = {
  public_verified: "公开参数已核验",
  trial_specific: "仅适用于特定试点",
  simulation_proxy: "仿真代理值，需后续标定",
  unknown: "尚未确认",
};

const SCENARIO_LABELS = {
  suburban_corridor: "郊区航线",
  logistics_route: "物流航线",
  emergency_telemetry: "应急遥测",
  regular_urban: "普通城区",
  low_altitude_route: "低空航路",
  public_network_enhancement: "公网低空增强",
  scenic_area: "景区",
  critical_facility: "重点设施",
  port: "港口",
  low_altitude_governance: "低空治理",
  dense_hotspot: "密集热点",
  event_security: "活动安保",
  urban_macro_calibration: "城市宏站校准",
  urban_micro_street_canyon_calibration: "城市微站街谷校准",
  sensitivity_analysis: "敏感性分析",
};

const viewport = byId("viewport");
const canvas = byId("city-canvas");
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance", preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene3d = new THREE.Scene();
scene3d.background = new THREE.Color(0xdce6ea);
scene3d.fog = new THREE.Fog(0xdce6ea, 780, 2400);
const camera = new THREE.PerspectiveCamera(45, 1, 0.5, 5000);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.screenSpacePanning = true;
controls.maxPolarAngle = Math.PI * 0.495;

scene3d.add(new THREE.HemisphereLight(0xeaf3f5, 0x6c7468, 2.1));
const sunlight = new THREE.DirectionalLight(0xfff5df, 2.2);
sunlight.position.set(500, 900, 300);
sunlight.castShadow = true;
sunlight.shadow.mapSize.set(2048, 2048);
scene3d.add(sunlight);

const contentRoot = new THREE.Group();
scene3d.add(contentRoot);
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

let buildingMesh = null;
let buildingRecords = [];
let bldgMinX = new Float32Array(0);
let bldgMinY = new Float32Array(0);
let bldgMaxX = new Float32Array(0);
let bldgMaxY = new Float32Array(0);
let bldgMaxZ = new Float32Array(0);

let uavGroup = null;
let radioMesh = null;
let volumetricGroup = null;
let lidarGroup = null;
let lidarPointsGeo = null;
let lidarRaysGeo = null;
let lidarRaysMesh = null;
let replayRouteGroup = null;
let bsLinkLine = null;
let bsLinkMat = null;

// Precompute 16x64 unit LiDAR ray directions in body frame (+X forward, +Y left, +Z up)
const LIDAR_BODY_RAYS = (() => {
  const arr = new Float32Array(LIDAR_RAY_COUNT * 3);
  let k = 0;
  for (let ei = 0; ei < LIDAR_EL_STEPS; ei += 1) {
    const elDeg = -35.0 + (55.0 * ei) / (LIDAR_EL_STEPS - 1);
    const el = THREE.MathUtils.degToRad(elDeg);
    const ce = Math.cos(el);
    const se = Math.sin(el);
    for (let ai = 0; ai < LIDAR_AZ_STEPS; ai += 1) {
      const az = (2 * Math.PI * ai) / LIDAR_AZ_STEPS;
      arr[k] = ce * Math.cos(az);
      arr[k + 1] = ce * Math.sin(az);
      arr[k + 2] = se;
      k += 3;
    }
  }
  return arr;
})();

const POINT_SPRITE_TEX = (() => {
  const c = document.createElement("canvas");
  c.width = 32;
  c.height = 32;
  const ctx = c.getContext("2d");
  const g = ctx.createRadialGradient(16, 16, 2, 16, 16, 15);
  g.addColorStop(0, "rgba(255,255,255,1)");
  g.addColorStop(0.55, "rgba(255,255,255,0.88)");
  g.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 32, 32);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
})();

function setStatus(message, error = false) {
  const element = byId("form-status");
  element.textContent = message;
  element.classList.toggle("is-error", error);
}

function setupTabs() {
  document.querySelectorAll(".tab").forEach((button) => {
    button.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((item) => {
        const active = item === button;
        item.classList.toggle("is-active", active);
        item.setAttribute("aria-selected", String(active));
        byId(item.getAttribute("aria-controls")).hidden = !active;
      });
      syncFeatureControls();
    });
  });
}

function populatePresets(catalog) {
  const citySelect = byId("city-preset");
  for (const [key, value] of Object.entries(catalog.city)) {
    citySelect.add(new Option(value.label, key));
  }
  citySelect.add(new Option("自定义", "custom"));
  citySelect.value = "dense_highrise_grid";

  const stationSelect = byId("station-preset");
  for (const [key, value] of Object.entries(catalog.base_station)) {
    stationSelect.add(new Option(value.label, key));
  }
  stationSelect.add(new Option("自定义", "custom"));
  stationSelect.value = "sub6_low_altitude_macro";
  applyCityPreset(citySelect.value);
  applyStationPreset(stationSelect.value);
}

function applyCityPreset(name) {
  if (name === "custom") return;
  const preset = state.presets.city[name];
  const building = preset.building;
  const roads = preset.roads;
  setValue("morphology", preset.morphology);
  setValue("size-x", 1000);
  setValue("size-y", 1000);
  setValue("road-spacing", roads.grid_spacing_m);
  setValue("road-width", roads.width_m);
  setValue("radial-count", roads.radial_count);
  setValue("ring-count", roads.ring_count);
  setValue("coverage", building.coverage_ratio);
  setValue("building-density", building.density_per_km2);
  setValue("height-distribution", building.height_distribution);
  setValue("height-min", building.height_min_m);
  setValue("height-max", building.height_max_m);
  setValue("height-mean", building.height_mean_m);
  setValue("height-std", building.height_std_m);
  setValue("foot-min-x", building.footprint_min_m[0]);
  setValue("foot-min-y", building.footprint_min_m[1]);
  setValue("foot-max-x", building.footprint_max_m[0]);
  setValue("foot-max-y", building.footprint_max_m[1]);
  setValue("separation", building.separation_m);
}

function applyStationPreset(name) {
  if (name === "custom") {
    const origin = state.presets.base_station[state.stationPresetOrigin];
    const modified = origin ? modifiedStationFields(origin.values) : [];
    byId("station-preset-description").textContent = origin
      ? `当前参数基于“${origin.label}”修改；导出时会保留来源预设和差异。`
      : "当前参数将作为无来源预设的自定义配置保存。";
    updateStationPresetMetadata(origin?.values, modified, true);
    return;
  }
  const preset = state.presets.base_station[name];
  const values = preset.values;
  state.stationPresetOrigin = name;
  byId("station-preset-description").textContent = preset.description;
  setValue("placement-family", values.placement_family);
  setValue("station-density", values.density_per_km2);
  setValue("station-separation", values.min_separation_m);
  setValue("station-height", values.height_m);
  setValue("height-reference", values.height_reference);
  setValue("reference-isd", values.reference_inter_site_distance_m);
  setValue("random-offset", values.random_offset_m);
  setValue("station-power", values.power_dbm);
  setValue("station-frequency", Number(values.carrier_frequency_hz) / 1e9);
  setValue("station-bandwidth", Number(values.bandwidth_hz) / 1e6);
  setValue("downtilt", values.downtilt_deg);
  setValue("sector-count", values.sectors);
  setValue("sector-azimuths", values.sector_azimuths_deg.join(", "));
  setValue("antenna-model", values.antenna_model);
  updateStationPresetMetadata(values, [], false);
  syncCarrierSummary();
}

function currentStationFields() {
  return {
    placement_family: byId("placement-family").value,
    density_per_km2: numberValue("station-density"),
    min_separation_m: numberValue("station-separation"),
    height_m: numberValue("station-height"),
    height_reference: byId("height-reference").value,
    reference_inter_site_distance_m: byId("reference-isd").value ? numberValue("reference-isd") : null,
    random_offset_m: numberValue("random-offset"),
    power_dbm: numberValue("station-power"),
    carrier_frequency_hz: numberValue("station-frequency") * 1e9,
    bandwidth_hz: numberValue("station-bandwidth") * 1e6,
    downtilt_deg: numberValue("downtilt"),
    sectors: numberValue("sector-count"),
    sector_azimuths_deg: byId("sector-azimuths").value.split(",").map((value) => Number(value.trim())).filter(Number.isFinite),
    antenna_model: byId("antenna-model").value,
  };
}

function modifiedStationFields(reference) {
  if (!reference) return [];
  const current = currentStationFields();
  return Object.keys(STATION_FIELD_LABELS).filter((key) => (
    JSON.stringify(current[key]) !== JSON.stringify(reference[key] ?? null)
  ));
}

function updateStationPresetMetadata(values, modifiedFields = [], customized = false) {
  const sourceId = values?.preset_id ?? "custom";
  setText("station-preset-id", customized ? `custom（来源：${sourceId}）` : `${sourceId} · v${values?.preset_version ?? "—"}`);
  setText("station-function-type", FUNCTION_TYPE_LABELS[values?.function_type] ?? values?.function_type ?? "—");
  setText("station-evidence-level", values?.source_evidence_level ? `${values.source_evidence_level} 级` : "—");
  setText("station-parameter-status", customized ? "自定义参数（按仿真代理管理）" : (PARAMETER_STATUS_LABELS[values?.parameter_status] ?? values?.parameter_status ?? "—"));
  setText("station-scenarios", values?.applicable_scenarios?.map((value) => SCENARIO_LABELS[value] ?? value).join("、") || "—");
  setReferenceSource(values?.reference_source);
  setText("station-modified-fields", modifiedFields.length ? modifiedFields.map((key) => STATION_FIELD_LABELS[key]).join("、") : "无");
  byId("station-modification-note").hidden = modifiedFields.length === 0;
}

function syncCarrierSummary() {
  byId("radio-carrier-summary").textContent = `使用基站配置：${numberValue("station-frequency").toFixed(1)} GHz · ${numberValue("station-bandwidth").toFixed(0)} MHz`;
}

function collectPayload({ includeRadio = false } = {}) {
  const azimuths = byId("sector-azimuths").value.split(",").map((value) => Number(value.trim())).filter(Number.isFinite);
  const sectors = numberValue("sector-count");
  if (azimuths.length !== sectors) throw new Error(`扇区数量是 ${sectors}，请填写 ${sectors} 个方位角。`);
  if (numberValue("height-max") < numberValue("height-min")) throw new Error("最高建筑高度不能小于最低高度。");
  if (numberValue("road-width") >= numberValue("road-spacing")) throw new Error("道路宽度必须小于道路间距。");
  const heightReference = byId("height-reference").value;
  const placement = byId("placement-family").value;
  if (placement === "street_grid" && heightReference !== "absolute_agl") {
    throw new Error("道路基站必须使用绝对离地高度。");
  }
  const presetKey = byId("station-preset").value;
  const sourceKey = presetKey === "custom" ? state.stationPresetOrigin : presetKey;
  const preset = state.presets.base_station[sourceKey];
  const modifiedFields = presetKey === "custom" ? modifiedStationFields(preset?.values) : [];
  const presetValues = preset?.values;
  return {
    name: "interactive_city",
    seed: numberValue("seed"),
    city: {
      size_m: [numberValue("size-x"), numberValue("size-y")],
      morphology: byId("morphology").value,
      building: {
        profile: byId("city-preset").value,
        coverage_ratio: numberValue("coverage"),
        density_per_km2: numberValue("building-density"),
        height_distribution: byId("height-distribution").value,
        height_min_m: numberValue("height-min"),
        height_max_m: numberValue("height-max"),
        height_mean_m: numberValue("height-mean"),
        height_std_m: numberValue("height-std"),
        footprint_min_m: [numberValue("foot-min-x"), numberValue("foot-min-y")],
        footprint_max_m: [numberValue("foot-max-x"), numberValue("foot-max-y")],
        separation_m: numberValue("separation"),
      },
      roads: {
        grid_spacing_m: numberValue("road-spacing"),
        width_m: numberValue("road-width"),
        radial_count: numberValue("radial-count"),
        ring_count: numberValue("ring-count"),
      },
      base_stations: {
        preset_id: presetKey === "custom" ? "custom" : (presetValues?.preset_id ?? "custom"),
        preset_version: presetValues?.preset_version ?? "1.0.0",
        source_preset_id: presetValues?.preset_id ?? null,
        modified_fields: modifiedFields,
        deployment_profile: presetKey === "custom" ? `custom_from_${presetValues?.preset_id ?? "unspecified"}` : (presetValues?.deployment_profile ?? "custom_visualizer"),
        function_type: presetValues?.function_type ?? "communication",
        source_evidence_level: presetValues?.source_evidence_level ?? "D",
        parameter_status: presetKey === "custom" ? "simulation_proxy" : (presetValues?.parameter_status ?? "simulation_proxy"),
        applicable_scenarios: presetValues?.applicable_scenarios ?? [],
        placement_family: placement,
        density_per_km2: numberValue("station-density"),
        height_m: numberValue("station-height"),
        height_reference: heightReference,
        power_dbm: numberValue("station-power"),
        carrier_frequency_hz: numberValue("station-frequency") * 1e9,
        bandwidth_hz: numberValue("station-bandwidth") * 1e6,
        antenna_model: byId("antenna-model").value,
        polarization: presetValues?.polarization ?? "unknown",
        duplex_mode: presetValues?.duplex_mode ?? "unspecified",
        sensing_enabled: Boolean(presetValues?.sensing_enabled),
        sensing_waveform_class: presetValues?.sensing_waveform_class ?? null,
        reference_inter_site_distance_m: byId("reference-isd").value ? numberValue("reference-isd") : null,
        reference_source: presetValues?.reference_source ?? null,
        min_separation_m: numberValue("station-separation"),
        sectors,
        sector_azimuths_deg: azimuths,
        downtilt_deg: numberValue("downtilt"),
        random_offset_m: numberValue("random-offset"),
      },
      task: { altitude_m: numberValue("task-altitude"), altitude_range_m: [35, 115], count: 1 },
      validation: { grid_resolution_m: 5, minimum_largest_component_fraction: 0.95 },
    },
    antenna_model: byId("antenna-model").value,
    radio: {
      enabled: includeRadio,
      quality: byId("radio-quality").value,
      height_m: numberValue("uav-altitude"),
    },
  };
}

async function generateCity({ includeRadio = false } = {}) {
  let payload;
  try { payload = collectPayload({ includeRadio }); } catch (error) { setStatus(error.message, true); return; }
  const requestId = ++state.generationRequestId;
  const button = byId("generate-button");
  button.disabled = true;
  byId("loading-state").hidden = false;
  byId("loading-state").querySelector("span:last-child").textContent = payload.radio.enabled
    ? "正在生成城市并运行 Sionna RT…"
    : "正在生成并验证城市…";
  setStatus(payload.radio.enabled ? "正在运行 Sionna RT，请保持页面开启…" : "正在生成…");
  try {
    const response = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "生成失败");
    if (requestId !== state.generationRequestId) return;
    state.replay = null;
    state.replayActive = false;
    state.replayPlaying = false;
    updateReplayControlsState();
    state.sceneData = result.scene;
    state.stationManifest = result.base_station_manifest;
    state.runId = result.run_id;
    state.radio = result.radio;
    state.downloads = result.downloads;
    renderScene(result.scene, result.base_station_manifest);
    updateDownloads();
    setRadioLayerAvailability(Boolean(result.radio), Boolean(result.radio?.volume_3d), false);
    scheduleRadioQuery();
    setStatus(`${result.reused ? "已复用" : "已生成"} · ${result.run_id}${result.radio ? " · 无线地图就绪" : ""}`);
  } catch (error) {
    if (requestId === state.generationRequestId) setStatus(error.message, true);
  } finally {
    if (requestId === state.generationRequestId) {
      button.disabled = false;
      byId("loading-state").hidden = true;
    }
  }
}

function clearContent() {
  while (contentRoot.children.length) {
    const child = contentRoot.children.pop();
    disposeObjectTree(child);
  }
  buildingMesh = null;
  buildingRecords = [];
  uavGroup = null;
  radioMesh = null;
  volumetricGroup = null;
  lidarGroup = null;
  lidarPointsGeo = null;
  lidarRaysGeo = null;
  lidarRaysMesh = null;
  replayRouteGroup = null;
  bsLinkLine = null;
  bsLinkMat = null;
  state.layers = {};
  closeSelection();
}

function disposeObjectTree(root) {
  root.traverse?.((object) => {
    object.geometry?.dispose?.();
    if (Array.isArray(object.material)) {
      object.material.forEach((material) => {
        if (material.map && material.map !== POINT_SPRITE_TEX) material.map.dispose?.();
        material.dispose?.();
      });
    } else if (object.material) {
      if (object.material.map && object.material.map !== POINT_SPRITE_TEX) object.material.map.dispose?.();
      object.material.dispose?.();
    }
  });
}

function canonicalPosition(point) {
  return new THREE.Vector3(Number(point[0]), Number(point[2]), -Number(point[1]));
}

function canonicalDirection(vec) {
  return new THREE.Vector3(Number(vec[0]), Number(vec[2]), -Number(vec[1]));
}

function cacheBuildingBoxes(buildings) {
  const n = buildings.length;
  bldgMinX = new Float32Array(n);
  bldgMinY = new Float32Array(n);
  bldgMaxX = new Float32Array(n);
  bldgMaxY = new Float32Array(n);
  bldgMaxZ = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const b = buildings[i];
    const cx = Number(b.center_m[0]);
    const cy = Number(b.center_m[1]);
    const sx = Number(b.size_m[0]);
    const sy = Number(b.size_m[1]);
    const sz = Number(b.size_m[2]);
    bldgMinX[i] = cx - 0.5 * sx;
    bldgMaxX[i] = cx + 0.5 * sx;
    bldgMinY[i] = cy - 0.5 * sy;
    bldgMaxY[i] = cy + 0.5 * sy;
    bldgMaxZ[i] = sz;
  }
}

function renderScene(sceneData, stationManifest, { preserveCamera = false } = {}) {
  clearContent();
  cacheBuildingBoxes(sceneData.buildings);
  const width = sceneData.bounds_m.maximum[0] - sceneData.bounds_m.minimum[0];
  const depth = sceneData.bounds_m.maximum[1] - sceneData.bounds_m.minimum[1];
  contentRoot.position.set(-width / 2, 0, depth / 2);

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(width, depth),
    new THREE.MeshStandardMaterial({ color: 0xbcc5b8, roughness: 0.94 }),
  );
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(width / 2, -0.3, -depth / 2);
  ground.receiveShadow = true;
  contentRoot.add(ground);

  const roads = new THREE.Group();
  roads.name = "roads";
  const roadMaterial = new THREE.MeshStandardMaterial({ color: 0x5e676a, roughness: 0.9 });
  for (const road of sceneData.roads) {
    if (road.axis === "ring") {
      const center = road.center_m;
      const radii = road.radius_m;
      const points = Array.from({ length: 128 }, (_, index) => {
        const angle = (2 * Math.PI * index) / 128;
        return new THREE.Vector3(
          Number(center[0]) + Number(radii[0]) * Math.cos(angle),
          0,
          -(Number(center[1]) + Number(radii[1]) * Math.sin(angle)),
        );
      });
      const curve = new THREE.CatmullRomCurve3(points, true, "centripetal");
      roads.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 128, Number(road.width_m) / 2, 4, true), roadMaterial));
      continue;
    }
    const start = canonicalPosition(road.start_m);
    const end = canonicalPosition(road.end_m);
    const dx = end.x - start.x;
    const dz = end.z - start.z;
    const length = Math.hypot(dx, dz);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(length, 0.25, Number(road.width_m)), roadMaterial);
    mesh.position.copy(start).add(end).multiplyScalar(0.5);
    mesh.position.y = 0;
    mesh.rotation.y = Math.atan2(Number(road.end_m[1]) - Number(road.start_m[1]), dx);
    roads.add(mesh);
  }
  contentRoot.add(roads);
  state.layers.roads = roads;

  const buildingGeometry = new THREE.BoxGeometry(1, 1, 1);
  const buildingMaterial = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0.04 });
  buildingMesh = new THREE.InstancedMesh(buildingGeometry, buildingMaterial, sceneData.buildings.length);
  buildingMesh.name = "buildings";
  buildingMesh.castShadow = true;
  buildingMesh.receiveShadow = true;
  const matrix = new THREE.Matrix4();
  const color = new THREE.Color();
  const maxHeight = Math.max(...sceneData.buildings.map((item) => Number(item.size_m[2])), 1);
  sceneData.buildings.forEach((building, index) => {
    const position = canonicalPosition(building.center_m);
    const scale = new THREE.Vector3(Number(building.size_m[0]), Number(building.size_m[2]), Number(building.size_m[1]));
    matrix.compose(position, new THREE.Quaternion(), scale);
    buildingMesh.setMatrixAt(index, matrix);
    const ratio = Number(building.size_m[2]) / maxHeight;
    color.set(ratio > 0.66 ? 0x566f87 : ratio > 0.33 ? 0x6f808d : 0x89928c);
    buildingMesh.setColorAt(index, color);
    buildingRecords.push(building);
  });
  buildingMesh.instanceMatrix.needsUpdate = true;
  buildingMesh.instanceColor.needsUpdate = true;
  contentRoot.add(buildingMesh);
  state.layers.buildings = buildingMesh;

  const stations = new THREE.Group();
  stations.name = "stations";
  const sectors = new THREE.Group();
  sectors.name = "sectors";
  const poleMaterial = new THREE.MeshStandardMaterial({ color: 0x27363d, roughness: 0.55, metalness: 0.35 });
  const antennaMaterial = new THREE.MeshStandardMaterial({ color: 0xd58b24, roughness: 0.48 });
  for (const station of stationManifest.sites) {
    const position = canonicalPosition(station.position_m);
    const poleHeight = Math.max(2, position.y);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 1.1, poleHeight, 8), poleMaterial);
    pole.position.set(position.x, poleHeight / 2, position.z);
    pole.userData.selection = { type: "基站", value: station };
    stations.add(pole);
    const head = new THREE.Mesh(new THREE.BoxGeometry(4.4, 3.2, 4.4), antennaMaterial);
    head.position.copy(position);
    head.userData.selection = { type: "基站", value: station };
    stations.add(head);
    for (const sector of station.sectors) {
      const radians = THREE.MathUtils.degToRad(Number(sector.azimuth_deg));
      const direction = new THREE.Vector3(
        Math.cos(radians),
        -Math.sin(THREE.MathUtils.degToRad(Number(sector.downtilt_deg))),
        -Math.sin(radians),
      ).normalize();
      const arrow = new THREE.ArrowHelper(direction, position, 25, 0xd58b24, 4, 2.5);
      sectors.add(arrow);
    }
  }
  contentRoot.add(stations, sectors);
  state.layers.stations = stations;
  state.layers.sectors = sectors;

  const tasks = new THREE.Group();
  tasks.name = "tasks";
  if (!state.replayActive) {
    for (const task of sceneData.tasks) {
      for (const [key, type, colorValue] of [["start_m", "任务起点", 0x278658], ["goal_m", "任务终点", 0xb9403b]]) {
        const marker = new THREE.Mesh(new THREE.SphereGeometry(4, 20, 12), new THREE.MeshStandardMaterial({ color: colorValue }));
        marker.position.copy(canonicalPosition(task[key]));
        marker.userData.selection = { type, value: { task_id: task.task_id, position_m: task[key] } };
        tasks.add(marker);
      }
    }
  }
  contentRoot.add(tasks);
  state.layers.tasks = tasks;

  addUavModel(sceneData);
  addLidarLayer();
  if (state.replayActive && state.replay) {
    buildReplayRoutes();
  } else {
    addDefaultTrajectory(sceneData);
  }
  if (state.radio) {
    addRadioLayer(state.radio);
    if (state.radio.volume_3d) addVolumetricLayer(state.radio.volume_3d);
  }

  const borderPoints = [[0, 0], [width, 0], [width, depth], [0, depth], [0, 0]].map(([x, y]) => new THREE.Vector3(x, 0.4, -y));
  const border = new THREE.Line(new THREE.BufferGeometry().setFromPoints(borderPoints), new THREE.LineBasicMaterial({ color: 0x33444a }));
  contentRoot.add(border);

  const stats = sceneData.metadata.statistics;
  byId("stat-buildings").textContent = sceneData.buildings.length.toLocaleString("zh-CN");
  byId("stat-sites").textContent = stationManifest.site_count.toLocaleString("zh-CN");
  byId("stat-sectors").textContent = stationManifest.sector_count.toLocaleString("zh-CN");
  byId("stat-coverage").textContent = `${(Number(stats.footprint_coverage_ratio) * 100).toFixed(1)}%`;

  if (!preserveCamera) resetCamera(width, depth, maxHeight);
  applyLayerVisibility();
  if (state.replayActive && state.replay) {
    updateReplayFrame();
  } else {
    updateUavPosition(false);
  }
}

function addUavModel(sceneData) {
  uavGroup = new THREE.Group();
  uavGroup.name = "uav";
  const bodyMaterial = new THREE.MeshStandardMaterial({ color: 0xf4f7f8, roughness: 0.4, metalness: 0.35 });
  const accentMaterial = new THREE.MeshStandardMaterial({ color: 0x116c80, roughness: 0.35, metalness: 0.2 });
  const noseMaterial = new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x059669, emissiveIntensity: 0.35 });
  const lidarDomeMat = new THREE.MeshStandardMaterial({ color: 0x00d4e6, emissive: 0x008b99, emissiveIntensity: 0.45 });
  const rotorMaterial = new THREE.MeshStandardMaterial({ color: 0x223036, roughness: 0.45, metalness: 0.4, transparent: true, opacity: 0.82 });

  const body = new THREE.Mesh(new THREE.SphereGeometry(2.1, 18, 12), accentMaterial);
  body.scale.set(1.45, 0.55, 1.05);
  uavGroup.add(body);

  // Nose heading cone (+X forward in canonical/Three local basis)
  const nose = new THREE.Mesh(new THREE.ConeGeometry(1.05, 2.8, 12), noseMaterial);
  nose.rotation.z = -Math.PI / 2;
  nose.position.set(3.4, 0.1, 0);
  uavGroup.add(nose);

  // Onboard 3D LiDAR puck on top
  const dome = new THREE.Mesh(new THREE.CylinderGeometry(0.95, 1.1, 0.95, 16), lidarDomeMat);
  dome.position.set(0.3, 1.35, 0);
  uavGroup.add(dome);

  for (const angle of [Math.PI / 4, -Math.PI / 4]) {
    const arm = new THREE.Mesh(new THREE.BoxGeometry(11.4, 0.45, 0.68), bodyMaterial);
    arm.rotation.y = angle;
    uavGroup.add(arm);
  }
  for (const [x, z] of [[4.1, 4.1], [4.1, -4.1], [-4.1, 4.1], [-4.1, -4.1]]) {
    const rotor = new THREE.Mesh(new THREE.CylinderGeometry(2.5, 2.5, 0.18, 20), rotorMaterial);
    rotor.position.set(x, 0.48, z);
    uavGroup.add(rotor);
  }

  const startPos = state.sceneData?.tasks?.[0]?.start_m ?? [500, 500, 65];
  uavGroup.userData.selection = { type: "无人机", value: { task_id: "active", position_m: startPos } };
  uavGroup.scale.setScalar(state.chaseEnabled ? 0.18 : 0.45);
  contentRoot.add(uavGroup);
  state.layers.uav = uavGroup;

  // Dynamic Serving BS radio link beam
  const linkGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  bsLinkMat = new THREE.LineBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.78 });
  bsLinkLine = new THREE.Line(linkGeo, bsLinkMat);
  bsLinkLine.visible = false;
  bsLinkLine.renderOrder = 25;
  contentRoot.add(bsLinkLine);
}

function addDefaultTrajectory(sceneData) {
  const task = sceneData.tasks[0];
  if (!task) return;
  const altitude = numberValue("uav-altitude");
  const start = [Number(task.start_m[0]), Number(task.start_m[1]), altitude];
  const goal = [Number(task.goal_m[0]), Number(task.goal_m[1]), altitude];
  const trajectory = new THREE.Line(
    new THREE.BufferGeometry().setFromPoints([canonicalPosition(start), canonicalPosition(goal)]),
    new THREE.LineDashedMaterial({ color: 0x176a7d, dashSize: 12, gapSize: 7 }),
  );
  trajectory.computeLineDistances();
  contentRoot.add(trajectory);
  state.layers.trajectory = trajectory;
}

function addLidarLayer() {
  lidarGroup = new THREE.Group();
  lidarGroup.name = "lidar";

  lidarPointsGeo = new THREE.BufferGeometry();
  lidarPointsGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(LIDAR_RAY_COUNT * 3), 3));
  lidarPointsGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(LIDAR_RAY_COUNT * 3), 3));
  lidarPointsGeo.setDrawRange(0, 0);

  const ptsMat = new THREE.PointsMaterial({
    size: 3.4,
    map: POINT_SPRITE_TEX,
    vertexColors: true,
    transparent: true,
    opacity: 0.94,
    alphaTest: 0.08,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const ptsMesh = new THREE.Points(lidarPointsGeo, ptsMat);
  ptsMesh.frustumCulled = false;
  ptsMesh.renderOrder = 26;
  lidarGroup.add(ptsMesh);

  lidarRaysGeo = new THREE.BufferGeometry();
  lidarRaysGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(LIDAR_RAY_COUNT * 6), 3));
  lidarRaysGeo.setAttribute("color", new THREE.BufferAttribute(new Float32Array(LIDAR_RAY_COUNT * 6), 3));
  lidarRaysGeo.setDrawRange(0, 0);

  const raysMat = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.24,
    depthWrite: false,
  });
  lidarRaysMesh = new THREE.LineSegments(lidarRaysGeo, raysMat);
  lidarRaysMesh.frustumCulled = false;
  lidarRaysMesh.renderOrder = 24;
  lidarGroup.add(lidarRaysMesh);

  contentRoot.add(lidarGroup);
  state.layers.lidar = lidarGroup;
}

function updateLidarScan(positionM, rpyRad) {
  if (!lidarPointsGeo || !lidarRaysGeo || !state.sceneData) return null;
  const px = Number(positionM[0]);
  const py = Number(positionM[1]);
  const pz = Number(positionM[2]);
  const [roll, pitch, yaw] = rpyRad;

  const cr = Math.cos(roll), sr = Math.sin(roll);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);

  // R_B^W = R_z(yaw) * R_y(pitch) * R_x(roll) in canonical (+X East, +Y North, +Z Up)
  const r00 = cy * cp;
  const r01 = cy * sp * sr - sy * cr;
  const r02 = cy * sp * cr + sy * sr;
  const r10 = sy * cp;
  const r11 = sy * sp * sr + cy * cr;
  const r12 = sy * sp * cr - cy * sr;
  const r20 = -sp;
  const r21 = cp * sr;
  const r22 = cp * cr;

  // Filter nearby buildings within 105 m for ultra-fast ray casting
  const nearIndices = [];
  const nBldg = bldgMinX.length;
  for (let bi = 0; bi < nBldg; bi += 1) {
    if (
      px >= bldgMinX[bi] - 104 &&
      px <= bldgMaxX[bi] + 104 &&
      py >= bldgMinY[bi] - 104 &&
      py <= bldgMaxY[bi] + 104
    ) {
      nearIndices.push(bi);
    }
  }

  const posAttr = lidarPointsGeo.attributes.position.array;
  const colAttr = lidarPointsGeo.attributes.color.array;
  const rayPosAttr = lidarRaysGeo.attributes.position.array;
  const rayColAttr = lidarRaysGeo.attributes.color.array;
  const showRays = byId("lidar-style").value === "rays_and_points";

  let hitCount = 0;
  let raySegCount = 0;
  let minBldgRange = LIDAR_RANGE_M;

  const oxThree = px;
  const oyThree = pz + 0.25;
  const ozThree = -py;

  for (let ri = 0; ri < LIDAR_RAY_COUNT; ri += 1) {
    const k = ri * 3;
    const bx = LIDAR_BODY_RAYS[k];
    const by = LIDAR_BODY_RAYS[k + 1];
    const bz = LIDAR_BODY_RAYS[k + 2];

    const dx = r00 * bx + r01 * by + r02 * bz;
    const dy = r10 * bx + r11 * by + r12 * bz;
    const dz = r20 * bx + r21 * by + r22 * bz;

    let bestT = LIDAR_RANGE_M + 1.0;
    let hitBuilding = false;
    const invDx = Math.abs(dx) > 1e-6 ? 1.0 / dx : 1e9 * Math.sign(dx || 1);
    const invDy = Math.abs(dy) > 1e-6 ? 1.0 / dy : 1e9 * Math.sign(dy || 1);
    const invDz = Math.abs(dz) > 1e-6 ? 1.0 / dz : 1e9 * Math.sign(dz || 1);

    for (let j = 0; j < nearIndices.length; j += 1) {
      const bi = nearIndices[j];
      const t1 = (bldgMinX[bi] - px) * invDx;
      const t2 = (bldgMaxX[bi] - px) * invDx;
      let tmin = Math.min(t1, t2);
      let tmax = Math.max(t1, t2);

      const ty1 = (bldgMinY[bi] - py) * invDy;
      const ty2 = (bldgMaxY[bi] - py) * invDy;
      tmin = Math.max(tmin, Math.min(ty1, ty2));
      tmax = Math.min(tmax, Math.max(ty1, ty2));
      if (tmax < Math.max(0.2, tmin) || tmin >= bestT) continue;

      const tz1 = (0.0 - pz) * invDz;
      const tz2 = (bldgMaxZ[bi] - pz) * invDz;
      tmin = Math.max(tmin, Math.min(tz1, tz2));
      tmax = Math.min(tmax, Math.max(tz1, tz2));
      if (tmax >= Math.max(0.2, tmin)) {
        const tHit = tmin >= 0.2 ? tmin : tmax;
        if (tHit >= 0.2 && tHit <= LIDAR_RANGE_M && tHit < bestT) {
          bestT = tHit;
          hitBuilding = true;
        }
      }
    }

    // Ground intersection z = 0 if no closer building hit
    if (!hitBuilding && dz < -1e-4) {
      const tGnd = -pz / dz;
      if (tGnd > 0.5 && tGnd <= LIDAR_RANGE_M) {
        bestT = tGnd;
      }
    }

    if (bestT <= LIDAR_RANGE_M) {
      if (hitBuilding && bestT < minBldgRange) minBldgRange = bestT;
      const hx = px + bestT * dx;
      const hy = py + bestT * dy;
      const hz = pz + bestT * dz;

      // Color by obstacle proximity: red (<10m) -> amber (<22m) -> cyan (<65m) -> teal
      let crCol, cgCol, cbCol;
      if (!hitBuilding) {
        crCol = 0.12; cgCol = 0.62; cbCol = 0.72;
      } else if (bestT < 10.0) {
        crCol = 1.0; cgCol = 0.24; cbCol = 0.22;
      } else if (bestT < 22.0) {
        crCol = 1.0; cgCol = 0.74; cbCol = 0.16;
      } else {
        const u = THREE.MathUtils.clamp((bestT - 22.0) / 78.0, 0, 1);
        crCol = THREE.MathUtils.lerp(0.0, 0.12, u);
        cgCol = THREE.MathUtils.lerp(0.96, 0.74, u);
        cbCol = THREE.MathUtils.lerp(1.0, 0.88, u);
      }

      const pIdx = hitCount * 3;
      posAttr[pIdx] = hx;
      posAttr[pIdx + 1] = hz;
      posAttr[pIdx + 2] = -hy;
      colAttr[pIdx] = crCol;
      colAttr[pIdx + 1] = cgCol;
      colAttr[pIdx + 2] = cbCol;
      hitCount += 1;

      if (showRays && (hitBuilding || ri % 3 === 0) && ri % 2 === 0) {
        const rIdx = raySegCount * 6;
        rayPosAttr[rIdx] = oxThree;
        rayPosAttr[rIdx + 1] = oyThree;
        rayPosAttr[rIdx + 2] = ozThree;
        rayPosAttr[rIdx + 3] = hx;
        rayPosAttr[rIdx + 4] = hz;
        rayPosAttr[rIdx + 5] = -hy;
        rayColAttr[rIdx] = 0.0;
        rayColAttr[rIdx + 1] = 0.85;
        rayColAttr[rIdx + 2] = 0.95;
        rayColAttr[rIdx + 3] = crCol;
        rayColAttr[rIdx + 4] = cgCol;
        rayColAttr[rIdx + 5] = cbCol;
        raySegCount += 1;
      }
    } else if (showRays && ri % 8 === 0) {
      // Sparse max-range fan rays so scanning cone is visible even in open sky
      const fx = px + 68.0 * dx;
      const fy = py + 68.0 * dy;
      const fz = pz + 68.0 * dz;
      if (fz > 1.0) {
        const rIdx = raySegCount * 6;
        rayPosAttr[rIdx] = oxThree;
        rayPosAttr[rIdx + 1] = oyThree;
        rayPosAttr[rIdx + 2] = ozThree;
        rayPosAttr[rIdx + 3] = fx;
        rayPosAttr[rIdx + 4] = fz;
        rayPosAttr[rIdx + 5] = -fy;
        rayColAttr[rIdx] = 0.05;
        rayColAttr[rIdx + 1] = 0.78;
        rayColAttr[rIdx + 2] = 0.9;
        rayColAttr[rIdx + 3] = 0.05;
        rayColAttr[rIdx + 4] = 0.55;
        rayColAttr[rIdx + 5] = 0.68;
        raySegCount += 1;
      }
    }
  }

  lidarPointsGeo.setDrawRange(0, hitCount);
  lidarPointsGeo.attributes.position.needsUpdate = true;
  lidarPointsGeo.attributes.color.needsUpdate = true;

  lidarRaysGeo.setDrawRange(0, raySegCount * 2);
  lidarRaysGeo.attributes.position.needsUpdate = true;
  lidarRaysGeo.attributes.color.needsUpdate = true;
  if (lidarRaysMesh) lidarRaysMesh.visible = showRays;

  return minBldgRange;
}

function applyUavAttitude(uavObj, positionM, rpyRad) {
  if (!uavObj) return;
  uavObj.position.copy(canonicalPosition(positionM));
  const [roll, pitch, yaw] = rpyRad;
  const cr = Math.cos(roll), sr = Math.sin(roll);
  const cp = Math.cos(pitch), sp = Math.sin(pitch);
  const cy = Math.cos(yaw), sy = Math.sin(yaw);

  // Body axes in canonical coords: xB (forward), yB (left), zB (up)
  const xB = [cy * cp, sy * cp, -sp];
  const yB = [cy * sp * sr - sy * cr, sy * sp * sr + cy * cr, cp * sr];
  const zB = [cy * sp * cr + sy * sr, sy * sp * cr - cy * sr, cp * cr];

  // Map right-handed basis (xB, zB, -yB) into Three.js local space
  const basis = new THREE.Matrix4().makeBasis(
    canonicalDirection(xB).normalize(),
    canonicalDirection(zB).normalize(),
    canonicalDirection([-yB[0], -yB[1], -yB[2]]).normalize(),
  );
  uavObj.quaternion.setFromRotationMatrix(basis);
}

function radioScale(metric) {
  const fixed = metric === "sinr" ? [-10, 30] : [-125, -45];
  if (byId("radio-scale-mode").value === "fixed" || !state.radio) return fixed;
  const summary = state.radio.summary[metric];
  if (!Number.isFinite(summary?.p05) || !Number.isFinite(summary?.p95)) return fixed;
  const center = (summary.p05 + summary.p95) / 2;
  const span = Math.max(summary.p95 - summary.p05, metric === "sinr" ? 6 : 10);
  return [center - span / 2, center + span / 2];
}

function lerpHexStops(stops, ratio) {
  const r = THREE.MathUtils.clamp(ratio, 0, 1);
  const scaled = r * (stops.length - 1);
  const lower = Math.min(stops.length - 2, Math.floor(scaled));
  return new THREE.Color(stops[lower]).lerp(new THREE.Color(stops[lower + 1]), scaled - lower);
}

function radioColor(value, limits, metric = "rss") {
  if (metric === "sinr" && limits[0] < 0 && limits[1] > 0) {
    if (value < 0) {
      const u = THREE.MathUtils.clamp((value - limits[0]) / Math.max(1e-6, -limits[0]), 0, 1);
      return new THREE.Color(0x23083c).lerp(new THREE.Color(0x652296), u);
    }
    const posStops = [0x21918c, 0x35b779, 0x90d743, 0xfde725];
    return lerpHexStops(posStops, value / Math.max(1e-6, limits[1]));
  }
  const ratio = THREE.MathUtils.clamp((value - limits[0]) / Math.max(1e-6, limits[1] - limits[0]), 0, 1);
  return lerpHexStops(RADIO_COLORS, ratio);
}

function sinrVolumetricColorAlpha(sinrDb, mode, gain) {
  // Threshold-aligned palette matching Paper Fig. 3 (gamma_min = 0 dB):
  // < 0 dB (Outage / poor): deep violet-purple (#23083c -> #652296)
  // 0 .. 14 dB (Connected coverage): viridis teal -> emerald -> lime (#21918c -> #35b779 -> #90d743)
  // > 14 dB (Strong LoS corridor): bright yellow (#fde725)
  let r, g, b;
  if (sinrDb < 0.0) {
    const u = THREE.MathUtils.clamp((sinrDb - (-10.0)) / 10.0, 0, 1);
    r = THREE.MathUtils.lerp(0.137, 0.396, u);
    g = THREE.MathUtils.lerp(0.031, 0.133, u);
    b = THREE.MathUtils.lerp(0.235, 0.588, u);
  } else {
    const posStops = [
      [0.129, 0.569, 0.549],
      [0.208, 0.718, 0.475],
      [0.565, 0.843, 0.263],
      [0.992, 0.906, 0.145],
    ];
    const u = THREE.MathUtils.clamp(sinrDb / 21.0, 0, 1);
    const s = u * (posStops.length - 1);
    const i0 = Math.min(posStops.length - 2, Math.floor(s));
    const f = s - i0;
    r = THREE.MathUtils.lerp(posStops[i0][0], posStops[i0 + 1][0], f);
    g = THREE.MathUtils.lerp(posStops[i0][1], posStops[i0 + 1][1], f);
    b = THREE.MathUtils.lerp(posStops[i0][2], posStops[i0 + 1][2], f);
  }

  let baseAlpha;
  if (mode === "outage_focus") {
    // Low SINR / outage zones opaque, high SINR nearly transparent
    baseAlpha = sinrDb < -6.0 ? 0.36 : THREE.MathUtils.lerp(0.28, 0.035, THREE.MathUtils.clamp((sinrDb + 6.0) / 26.0, 0, 1));
  } else if (mode === "corridor_focus") {
    // Strong LoS corridors prominent, shadow pockets faint
    baseAlpha = THREE.MathUtils.lerp(0.04, 0.32, THREE.MathUtils.clamp((sinrDb + 4.0) / 26.0, 0, 1));
  } else {
    // Balanced bimodal opacity: clearly marks outage canyons AND strong corridors while keeping mid-range airy
    if (sinrDb < -6.0) {
      baseAlpha = 0.30;
    } else if (sinrDb < 6.0) {
      baseAlpha = THREE.MathUtils.lerp(0.22, 0.09, (sinrDb + 6.0) / 12.0);
    } else {
      baseAlpha = THREE.MathUtils.lerp(0.09, 0.24, THREE.MathUtils.clamp((sinrDb - 6.0) / 20.0, 0, 1));
    }
  }
  return [r, g, b, THREE.MathUtils.clamp(baseAlpha * gain, 0.015, 0.68)];
}

function addVolumetricLayer(vol3d) {
  if (!vol3d?.x_m?.length || !vol3d?.y_m?.length || !vol3d?.z_m?.length) return;
  volumetricGroup = new THREE.Group();
  volumetricGroup.name = "volumetric";

  const xs = vol3d.x_m;
  const ys = vol3d.y_m;
  const zs = vol3d.z_m;
  const nx = xs.length;
  const ny = ys.length;
  const dx = Number(vol3d.cell_size_m?.[0] || 20);
  const dy = Number(vol3d.cell_size_m?.[1] || 20);
  const mode = byId("volumetric-mode")?.value || "balanced";
  const gain = Number(byId("volumetric-opacity")?.value || 1.0);

  // 1. Multi-altitude smooth RGBA translucent field slabs (masked inside solid 3D buildings)
  zs.forEach((zVal, zi) => {
    const layerVals = vol3d.layers_sinr_db[zi];
    if (!layerVals) return;
    const img = document.createElement("canvas");
    img.width = nx;
    img.height = ny;
    const ctx = img.getContext("2d");
    const imgData = ctx.createImageData(nx, ny);
    const data = imgData.data;

    for (let yi = 0; yi < ny; yi += 1) {
      for (let xi = 0; xi < nx; xi += 1) {
        const srcIdx = yi * nx + xi;
        const val = layerVals[srcIdx];
        const dstY = ny - 1 - yi;
        const p = (dstY * nx + xi) * 4;
        if (val == null || !Number.isFinite(val)) {
          data[p + 3] = 0;
          continue;
        }
        const [r, g, b, a] = sinrVolumetricColorAlpha(Number(val), mode, gain * 0.82);
        data[p] = Math.round(r * 255);
        data[p + 1] = Math.round(g * 255);
        data[p + 2] = Math.round(b * 255);
        data[p + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(imgData, 0, 0);
    const tex = new THREE.CanvasTexture(img);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;

    const slabGeo = new THREE.PlaneGeometry(dx * nx, dy * ny);
    slabGeo.rotateX(-Math.PI / 2);
    const slabMat = new THREE.MeshBasicMaterial({
      map: tex,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const slab = new THREE.Mesh(slabGeo, slabMat);
    slab.position.set(
      (Number(xs[0]) + Number(xs[nx - 1])) / 2,
      Number(zVal),
      -(Number(ys[0]) + Number(ys[ny - 1])) / 2,
    );
    slab.renderOrder = 16 + zi;
    volumetricGroup.add(slab);
  });

  // 2. True 3D Volumetric Voxel Prisms with per-voxel RGBA vertex alpha
  const boxTemplate = new THREE.BoxGeometry(dx * 0.68, zs.length > 1 ? 8.5 : 10.0, dy * 0.68);
  const tplPos = boxTemplate.attributes.position.array;
  const tplIdx = boxTemplate.index.array;
  const vertsPerBox = tplPos.length / 3;
  const idxPerBox = tplIdx.length;

  let validCells = 0;
  for (let zi = 0; zi < zs.length; zi += 1) {
    const arr = vol3d.layers_sinr_db[zi] || [];
    for (let k = 0; k < arr.length; k += 1) {
      if (arr[k] != null && Number.isFinite(arr[k])) validCells += 1;
    }
  }

  if (validCells > 0) {
    const mergedPos = new Float32Array(validCells * vertsPerBox * 3);
    const mergedRgba = new Float32Array(validCells * vertsPerBox * 4);
    const mergedIndices = new Uint32Array(validCells * idxPerBox);

    let cellCursor = 0;
    for (let zi = 0; zi < zs.length; zi += 1) {
      const zVal = Number(zs[zi]);
      const layerVals = vol3d.layers_sinr_db[zi] || [];
      for (let yi = 0; yi < ny; yi += 1) {
        const yVal = Number(ys[yi]);
        for (let xi = 0; xi < nx; xi += 1) {
          const val = layerVals[yi * nx + xi];
          if (val == null || !Number.isFinite(val)) continue;
          const xVal = Number(xs[xi]);
          const [r, g, b, a] = sinrVolumetricColorAlpha(Number(val), mode, gain * 0.42);

          const vBase = cellCursor * vertsPerBox;
          for (let vi = 0; vi < vertsPerBox; vi += 1) {
            const p3 = (vBase + vi) * 3;
            mergedPos[p3] = xVal + tplPos[vi * 3];
            mergedPos[p3 + 1] = zVal + tplPos[vi * 3 + 1];
            mergedPos[p3 + 2] = -yVal + tplPos[vi * 3 + 2];

            const c4 = (vBase + vi) * 4;
            mergedRgba[c4] = r;
            mergedRgba[c4 + 1] = g;
            mergedRgba[c4 + 2] = b;
            mergedRgba[c4 + 3] = a;
          }
          const iBase = cellCursor * idxPerBox;
          for (let ii = 0; ii < idxPerBox; ii += 1) {
            mergedIndices[iBase + ii] = vBase + tplIdx[ii];
          }
          cellCursor += 1;
        }
      }
    }

    const voxGeo = new THREE.BufferGeometry();
    voxGeo.setAttribute("position", new THREE.BufferAttribute(mergedPos, 3));
    voxGeo.setAttribute("color", new THREE.BufferAttribute(mergedRgba, 4));
    voxGeo.setIndex(new THREE.BufferAttribute(mergedIndices, 1));

    const voxMat = new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      toneMapped: false,
    });
    const voxMesh = new THREE.Mesh(voxGeo, voxMat);
    voxMesh.renderOrder = 19;
    volumetricGroup.add(voxMesh);
  }
  boxTemplate.dispose();

  contentRoot.add(volumetricGroup);
  state.layers.volumetric = volumetricGroup;
  updateRadioLegend();
}

function rebuildVolumetricLayer() {
  if (!state.radio?.volume_3d) return;
  if (volumetricGroup) {
    contentRoot.remove(volumetricGroup);
    disposeObjectTree(volumetricGroup);
    volumetricGroup = null;
  }
  addVolumetricLayer(state.radio.volume_3d);
  applyLayerVisibility();
}

function createRadioTexture(values, validMask, limits, nx, ny, metric = "rss") {
  const image = document.createElement("canvas");
  image.width = nx;
  image.height = ny;
  const context = image.getContext("2d");
  context.imageSmoothingEnabled = false;
  for (let yi = 0; yi < ny; yi += 1) {
    for (let xi = 0; xi < nx; xi += 1) {
      const index = yi * nx + xi;
      if (!validMask[index] || values[index] == null) {
        context.clearRect(xi, ny - yi - 1, 1, 1);
        continue;
      }
      const color = radioColor(Number(values[index]), limits, metric);
      context.fillStyle = `#${color.getHexString(THREE.SRGBColorSpace)}`;
      context.fillRect(xi, ny - yi - 1, 1, 1);
    }
  }
  const texture = new THREE.CanvasTexture(image);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function addRadioLayer(radio) {
  const nx = radio.x_m.length;
  const ny = radio.y_m.length;
  if (!nx || !ny) return;
  const dx = nx > 1 ? Math.abs(radio.x_m[1] - radio.x_m[0]) : 20;
  const dy = ny > 1 ? Math.abs(radio.y_m[1] - radio.y_m[0]) : 20;
  const displayHeight = Number(radio.height_m) + 0.5;
  const geometry = new THREE.PlaneGeometry(dx * nx, dy * ny);
  geometry.rotateX(-Math.PI / 2);
  const metric = byId("radio-metric").value;
  const values = metric === "sinr" ? radio.serving_sinr_db : radio.best_rss_dbm;
  const texture = createRadioTexture(values, radio.valid_mask, radioScale(metric), nx, ny, metric);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity: 0.88,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  radioMesh = new THREE.Mesh(geometry, material);
  radioMesh.name = "radio";
  radioMesh.renderOrder = 20;
  radioMesh.position.set(
    (Number(radio.x_m[0]) + Number(radio.x_m[nx - 1])) / 2,
    displayHeight,
    -(Number(radio.y_m[0]) + Number(radio.y_m[ny - 1])) / 2,
  );
  contentRoot.add(radioMesh);
  state.layers.radio = radioMesh;
  updateRadioLegend();
}

function updateRadioLegend() {
  if (!state.radio) return;
  const volumetricOn = Boolean(document.querySelector('[data-layer="volumetric"]')?.checked && state.radio.volume_3d);
  const metric = volumetricOn ? "sinr" : byId("radio-metric").value;
  const isSinr = metric === "sinr";
  const summary = volumetricOn ? state.radio.volume_3d.summary_sinr : state.radio.summary[metric];
  const unit = isSinr ? "dB" : "dBm";
  const limits = volumetricOn ? [-10, 26] : radioScale(metric);
  byId("radio-legend-label").textContent = volumetricOn
    ? "三维空间 SINR 透明度体场"
    : (isSinr ? "全频复用 SINR 信道地图" : "最强宽带 RSS 信道地图");
  byId("radio-map-height").textContent = volumetricOn
    ? `多层 ${state.radio.volume_3d.z_m.map((z) => `${Number(z).toFixed(0)}`).join("/")} m`
    : `测量高度 ${Number(state.radio.height_m).toFixed(0)} m`;
  byId("radio-scale-min").textContent = `${limits[0].toFixed(1)} ${unit}`;
  byId("radio-scale-mid").textContent = `${((limits[0] + limits[1]) / 2).toFixed(1)} ${unit}`;
  byId("radio-scale-max").textContent = `${limits[1].toFixed(1)} ${unit}`;
  const statistics = Number.isFinite(summary?.median)
    ? `P5 ${summary.p05.toFixed(1)} · 中位数 ${summary.median.toFixed(1)} · P95 ${summary.p95.toFixed(1)} ${unit}`
    : "当前高度没有达到检测门限的网格";
  const coverage = `${(Number(state.radio.coverage.fraction) * 100).toFixed(1)}% 网格有效`;
  byId("radio-map-summary").textContent = `${statistics} · ${coverage}`;
  byId("radio-map-carrier").textContent = `${(Number(state.radio.frequency_hz) / 1e9).toFixed(1)} GHz · ${(Number(state.radio.bandwidth_hz) / 1e6).toFixed(0)} MHz · Sionna RT · ${Number(state.radio.cell_size_m).toFixed(0)} m 网格`;
}

function rebuildRadioLayer() {
  if (!state.radio || !radioMesh) return;
  contentRoot.remove(radioMesh);
  radioMesh.geometry.dispose();
  radioMesh.material.map?.dispose?.();
  radioMesh.material.dispose();
  addRadioLayer(state.radio);
  updateRadioLegend();
  applyLayerVisibility();
}

// ============================================================================
// Experiment Replay & Multi-Method 3D Trajectory Visualization
// ============================================================================

async function refreshExperimentCatalog() {
  const benchSel = byId("replay-benchmark-select");
  const bundleSel = byId("replay-bundle-select");
  try {
    const resp = await fetch("/api/experiments");
    if (!resp.ok) throw new Error("无法扫描本地实验结果");
    const cat = await resp.json();
    state.experimentCatalog = cat;

    benchSel.replaceChildren();
    if (cat.benchmarks?.length) {
      for (const b of cat.benchmarks) {
        benchSel.add(new Option(b.label, b.benchmark_id));
      }
      syncReplayCityDropdown();
    } else {
      benchSel.add(new Option("未扫描到本地结果（可点击下方导入 JSON）", ""));
    }

    bundleSel.replaceChildren();
    if (cat.scene_bundles?.length) {
      for (const item of cat.scene_bundles) {
        bundleSel.add(new Option(item.label, item.bundle_id));
      }
    } else {
      bundleSel.add(new Option("未发现预计算城市包", ""));
    }
  } catch (error) {
    benchSel.replaceChildren(new Option("扫描失败，可手动导入 JSON", ""));
  }
}

function syncReplayCityDropdown() {
  const citySelect = byId("replay-city-select");
  const prev = citySelect.value;
  if (state.uploadedBenchmark) {
    const cities = [];
    for (const mVal of Object.values(state.uploadedBenchmark.methods || {})) {
      for (const cKey of Object.keys(mVal?.trajectories || {})) {
        if (!cities.includes(cKey)) cities.push(cKey);
      }
    }
    if (cities.length) {
      citySelect.replaceChildren(...cities.map((c) => new Option(c, c)));
      if (cities.includes(prev)) citySelect.value = prev;
    }
    return;
  }
  const benchId = byId("replay-benchmark-select").value;
  const found = state.experimentCatalog.benchmarks?.find((item) => item.benchmark_id === benchId);
  if (found?.cities?.length) {
    citySelect.replaceChildren(...found.cities.map((c) => new Option(c.label, c.key)));
    if (found.cities.some((c) => c.key === prev)) citySelect.value = prev;
  }
}

async function loadSelectedExperiment({ bundleOnly = false } = {}) {
  const payload = {
    cruise_altitude_m: numberValue("uav-altitude") || 65,
  };
  if (bundleOnly) {
    const bundleId = byId("replay-bundle-select").value;
    if (!bundleId) {
      setStatus("请先选择一个预计算场景包", true);
      return;
    }
    payload.scene_bundle_id = bundleId;
  } else if (state.uploadedBenchmark) {
    payload.uploaded_benchmark = state.uploadedBenchmark;
    payload.uploaded_name = state.uploadedFilename || "导入轨迹";
    payload.city = byId("replay-city-select").value;
  } else {
    const benchId = byId("replay-benchmark-select").value;
    if (!benchId) {
      setStatus("请选择实验结果集，或点击“导入轨迹 JSON…”加载本地文件", true);
      return;
    }
    payload.benchmark_id = benchId;
    payload.city = byId("replay-city-select").value;
  }

  byId("loading-state").hidden = false;
  byId("loading-state").querySelector("span:last-child").textContent = "正在加载三维城市、Sionna 体场与轨迹动力学…";
  setStatus("正在加载三维场景与轨迹…");

  try {
    const response = await fetch("/api/experiments/load", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "加载实验轨迹失败");

    state.sceneData = result.scene;
    state.stationManifest = result.base_station_manifest;
    state.runId = result.run_id;
    state.radio = result.radio;
    state.downloads = result.downloads || {};
    state.replay = result.replay;
    state.replayActive = Boolean(result.replay);
    state.replayPlaying = false;
    state.replayTimeS = 0;

    if (state.replayActive) {
      if (result.replay?.cruise_altitude_m != null) setValue("uav-altitude", result.replay.cruise_altitude_m);
      populateReplaySelectors(result.replay);
      setChaseMode(byId("chase-follow-switch").checked);
    } else {
      updateReplayControlsState();
    }

    renderScene(result.scene, result.base_station_manifest);
    updateDownloads();
    setRadioLayerAvailability(
      Boolean(result.radio),
      Boolean(result.radio?.volume_3d),
      true,
    );

    if (state.replayActive) {
      const hz = `${result.replay.timing.outer_hz}Hz+${result.replay.timing.inner_hz}Hz`;
      setStatus(`已加载 ${result.replay.source_label} · ${result.replay.city_label} (${hz})`);
      toggleReplayPlayback(true);
    } else {
      setStatus(`已加载预计算三维无线场景 · ${result.run_id}`);
      scheduleRadioQuery();
    }
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    byId("loading-state").hidden = true;
  }
}

function populateReplaySelectors(replayData) {
  const missionSel = byId("replay-mission-select");
  const methodSel = byId("replay-method-select");

  missionSel.replaceChildren();
  for (const m of replayData.missions || []) {
    missionSel.add(new Option(`${m.mission_id.toUpperCase()} · 直线距离 ${m.straight_distance_m} m`, m.mission_id));
  }

  methodSel.replaceChildren();
  const methodNames = Object.keys(replayData.methods || {});
  for (const name of methodNames) {
    methodSel.add(new Option(name, name));
  }
  if (methodNames.includes("Proposed CommDreamer")) {
    methodSel.value = "Proposed CommDreamer";
  }

  updateReplayControlsState();
  resetReplayMissionTimeline();
}

function updateReplayControlsState() {
  const hasReplay = Boolean(state.replayActive && state.replay);
  byId("replay-mission-select").disabled = !hasReplay;
  byId("replay-method-select").disabled = !hasReplay;
  byId("replay-progress").disabled = !hasReplay;
  byId("replay-play-btn").disabled = !hasReplay;
  if (byId("replay-record-btn")) byId("replay-record-btn").disabled = !hasReplay;
  byId("replay-summary-card").hidden = !hasReplay;
  if (!hasReplay && bsLinkLine) bsLinkLine.visible = false;
}

function activeMissionTrack() {
  if (!state.replayActive || !state.replay) return null;
  const method = byId("replay-method-select").value;
  const missionId = byId("replay-mission-select").value;
  return state.replay.methods?.[method]?.missions?.[missionId] || null;
}

function resetReplayMissionTimeline() {
  const track = activeMissionTrack();
  state.replayTimeS = 0;
  state.replayDurationS = track ? Math.max(0.01, Number(track.duration_s)) : 0;
  setValue("replay-progress", 0);
  state.chaseSnapNext = true;
  updateReplaySummaryCard(track);
  if (state.sceneData && state.replayActive) {
    buildReplayRoutes();
    updateReplayFrame();
  }
}

function updateReplaySummaryCard(track) {
  const card = byId("replay-summary-card");
  if (!track) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  const methodName = byId("replay-method-select").value;
  byId("replay-summary-title").textContent = `${methodName} · ${track.mission_id.toUpperCase()}`;
  const chip = byId("replay-outcome-chip");
  chip.classList.remove("preset-chip-evidence", "preset-chip-success", "preset-chip-danger");
  if (track.goal_reached && !track.collision) {
    chip.textContent = "成功抵达";
    chip.classList.add("preset-chip-success");
  } else if (track.collision) {
    chip.textContent = "发生碰撞";
    chip.classList.add("preset-chip-danger");
  } else {
    chip.textContent = "超时未达";
    chip.classList.add("preset-chip-evidence");
  }
  const sinrTxt = track.mean_sinr_db != null ? `${track.mean_sinr_db.toFixed(1)} dB` : "—";
  const clrTxt = track.min_clearance_m != null ? `${track.min_clearance_m.toFixed(1)} m` : "—";
  byId("replay-summary-metrics").textContent =
    `飞行时长 ${track.duration_s.toFixed(1)} s（${track.steps} 步） · 平均 SINR ${sinrTxt} · 中断率 ${track.outage_pct.toFixed(1)}% · 最小净空 ${clrTxt}`;
}

const SINR_TRAJ_STOPS = [
  [-5.0, [35, 8, 60]],      // Deep Outage Purple (#23083c)
  [-0.01, [101, 34, 150]],  // Outage Boundary Purple (#652296)
  [0.0, [33, 145, 140]],    // Connected Threshold Teal (#21918c)
  [7.0, [53, 183, 121]],    // Emerald Green (#35b779)
  [14.0, [144, 215, 67]],   // Chartreuse-Lime (#90d743)
  [20.0, [253, 231, 37]],   // Bright Yellow (#fde725)
];

function sinrTrajectoryColor(sinrDb, outColor = new THREE.Color()) {
  if (sinrDb == null || !Number.isFinite(Number(sinrDb))) {
    const [r, g, b] = SINR_TRAJ_STOPS[0][1];
    return outColor.setRGB(r / 255, g / 255, b / 255);
  }
  const val = Number(sinrDb);
  if (val <= SINR_TRAJ_STOPS[0][0]) {
    const [r, g, b] = SINR_TRAJ_STOPS[0][1];
    return outColor.setRGB(r / 255, g / 255, b / 255);
  }
  const lastIdx = SINR_TRAJ_STOPS.length - 1;
  if (val >= SINR_TRAJ_STOPS[lastIdx][0]) {
    const [r, g, b] = SINR_TRAJ_STOPS[lastIdx][1];
    return outColor.setRGB(r / 255, g / 255, b / 255);
  }
  for (let i = 0; i < lastIdx; i += 1) {
    const [x0, c0] = SINR_TRAJ_STOPS[i];
    const [x1, c1] = SINR_TRAJ_STOPS[i + 1];
    if (val >= x0 && val <= x1) {
      const f = (val - x0) / Math.max(1e-6, x1 - x0);
      const r = THREE.MathUtils.lerp(c0[0], c1[0], f);
      const g = THREE.MathUtils.lerp(c0[1], c1[1], f);
      const b = THREE.MathUtils.lerp(c0[2], c1[2], f);
      return outColor.setRGB(r / 255, g / 255, b / 255);
    }
  }
  return outColor.setHex(0x35b779);
}

function sampleTrackSinr(sinrs, u) {
  if (!sinrs?.length) return null;
  const fIdx = THREE.MathUtils.clamp(u, 0, 1) * (sinrs.length - 1);
  const i0 = Math.floor(fIdx);
  const i1 = Math.min(sinrs.length - 1, i0 + 1);
  const s0 = sinrs[i0];
  const s1 = sinrs[i1];
  if (s0 != null && s1 != null) return THREE.MathUtils.lerp(Number(s0), Number(s1), fIdx - i0);
  return s0 ?? s1 ?? null;
}

function buildReplayRoutes() {
  if (replayRouteGroup) {
    contentRoot.remove(replayRouteGroup);
    disposeObjectTree(replayRouteGroup);
    replayRouteGroup = null;
  }
  if (!state.replayActive || !state.replay) return;

  replayRouteGroup = new THREE.Group();
  replayRouteGroup.name = "trajectory";

  const missionId = byId("replay-mission-select").value;
  const primaryMethod = byId("replay-method-select").value;
  const compareAll = byId("replay-compare-all").checked;
  const missionMeta = state.replay.missions?.find((m) => m.mission_id === missionId);

  // Start & Goal beacons + Goal acceptance ring (20 m)
  if (missionMeta) {
    const startPos = canonicalPosition(missionMeta.start_m);
    const goalPos = canonicalPosition(missionMeta.goal_m);

    const startSphere = new THREE.Mesh(
      new THREE.SphereGeometry(2.0, 20, 14),
      new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x059669, emissiveIntensity: 0.35 }),
    );
    startSphere.position.copy(startPos);
    startSphere.userData.selection = { type: "任务起点", value: { task_id: missionId, position_m: missionMeta.start_m } };
    replayRouteGroup.add(startSphere);

    const goalSphere = new THREE.Mesh(
      new THREE.SphereGeometry(2.2, 20, 14),
      new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xb91c1c, emissiveIntensity: 0.4 }),
    );
    goalSphere.position.copy(goalPos);
    goalSphere.userData.selection = { type: "任务终点", value: { task_id: missionId, position_m: missionMeta.goal_m } };
    replayRouteGroup.add(goalSphere);

    const ringGeo = new THREE.RingGeometry(18.6, 20.4, 48);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({ color: 0xef4444, transparent: true, opacity: 0.55, side: THREE.DoubleSide }),
    );
    ring.position.copy(goalPos);
    replayRouteGroup.add(ring);
  }

  for (const [methodName, mObj] of Object.entries(state.replay.methods || {})) {
    const isPrimary = methodName === primaryMethod;
    if (!isPrimary && !compareAll) continue;
    const track = mObj.missions?.[missionId];
    if (!track?.positions_m?.length || track.positions_m.length < 2) continue;

    const pts3 = track.positions_m.map((p) => canonicalPosition(p));
    if (isPrimary) {
      // Primary trajectory: 3D tube continuously color-coded by interpolated local SINR
      const curve = new THREE.CatmullRomCurve3(pts3, false, "centripetal", 0.15);
      const tubularSegments = Math.min(640, Math.max(64, pts3.length * 2));
      const tubeGeo = new THREE.TubeGeometry(curve, tubularSegments, 0.55, 8, false);
      const posCount = tubeGeo.attributes.position.count;
      const colors = new Float32Array(posCount * 3);
      const cTmp = new THREE.Color();
      const ringVerts = 9;
      for (let si = 0; si <= tubularSegments; si += 1) {
        const u = si / tubularSegments;
        const sinrVal = sampleTrackSinr(track.sinrs_db, u);
        sinrTrajectoryColor(sinrVal, cTmp);
        for (let rv = 0; rv < ringVerts; rv += 1) {
          const vi = (si * ringVerts + rv) * 3;
          if (vi + 2 < colors.length) {
            colors[vi] = cTmp.r;
            colors[vi + 1] = cTmp.g;
            colors[vi + 2] = cTmp.b;
          }
        }
      }
      tubeGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const tubeMesh = new THREE.Mesh(
        tubeGeo,
        new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
      );
      tubeMesh.renderOrder = 22;
      replayRouteGroup.add(tubeMesh);
    } else {
      // Comparison baseline trajectory
      const lineMat = new THREE.LineDashedMaterial({
        color: new THREE.Color(mObj.color || "#3b82f6"),
        dashSize: 8,
        gapSize: 4,
        transparent: true,
        opacity: 0.72,
      });
      const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts3), lineMat);
      line.computeLineDistances();
      line.renderOrder = 21;
      replayRouteGroup.add(line);
    }

    if (track.collision) {
      const crashMarker = new THREE.Mesh(
        new THREE.OctahedronGeometry(isPrimary ? 4.4 : 3.4, 0),
        new THREE.MeshStandardMaterial({ color: 0xdc2626, emissive: 0x991b1b, emissiveIntensity: 0.5 }),
      );
      crashMarker.position.copy(pts3[pts3.length - 1]);
      replayRouteGroup.add(crashMarker);
    }
  }

  contentRoot.add(replayRouteGroup);
  state.layers.trajectory = replayRouteGroup;
  applyLayerVisibility();
}

function lerpAngle(a, b, t) {
  const diff = Math.atan2(Math.sin(b - a), Math.cos(b - a));
  return a + diff * t;
}

function updateReplayFrame(elapsedS = 0) {
  const track = activeMissionTrack();
  if (!track || !track.positions_m?.length) return;

  const dt = Number(state.replay.timing?.dt || 0.2);
  const nPts = track.positions_m.length;
  const maxTime = Math.max(0, (nPts - 1) * dt);
  state.replayDurationS = Math.max(0.01, maxTime);

  const clampedTime = THREE.MathUtils.clamp(state.replayTimeS, 0, maxTime);
  const exactIdx = maxTime > 0 ? (clampedTime / dt) : 0;
  const i0 = Math.min(nPts - 1, Math.floor(exactIdx));
  const i1 = Math.min(nPts - 1, i0 + 1);
  const frac = exactIdx - i0;

  const p0 = track.positions_m[i0];
  const p1 = track.positions_m[i1];
  const posM = [
    THREE.MathUtils.lerp(p0[0], p1[0], frac),
    THREE.MathUtils.lerp(p0[1], p1[1], frac),
    THREE.MathUtils.lerp(p0[2], p1[2], frac),
  ];

  const r0 = track.rpy_rad[i0];
  const r1 = track.rpy_rad[i1];
  const rpy = [
    lerpAngle(r0[0], r1[0], frac),
    lerpAngle(r0[1], r1[1], frac),
    lerpAngle(r0[2], r1[2], frac),
  ];
  const camYaw = lerpAngle(track.cam_yaw_rad[i0], track.cam_yaw_rad[i1], frac);
  const speed = THREE.MathUtils.lerp(track.speeds_mps[i0], track.speeds_mps[i1], frac);

  state.currentPose = { positionM: posM, rpyRad: rpy, camYawRad: camYaw, speedMps: speed, clearanceM: track.clearances_m[i0] };

  applyUavAttitude(uavGroup, posM, rpy);
  if (uavGroup) uavGroup.userData.selection.value.position_m = posM;

  const lidarClr = updateLidarScan(posM, rpy);
  const clrVal = track.clearances_m[i0] ?? lidarClr;

  // Serving BS link beam
  const srvPos = track.serving_positions_m?.[i0];
  const sinr0 = track.sinrs_db?.[i0];
  const sinr1 = track.sinrs_db?.[i1];
  const sinrVal = (sinr0 != null && sinr1 != null) ? THREE.MathUtils.lerp(Number(sinr0), Number(sinr1), frac) : (sinr0 ?? sinr1 ?? null);
  const rssVal = track.rss_dbm?.[i0];
  const srvCell = track.serving_cells?.[i0];
  const outTh = Number(state.replay?.outage_threshold_db ?? 0.0);
  const isOutage = sinrVal == null || sinrVal < outTh;

  if (bsLinkLine) {
    const showLink = byId("replay-bs-link").checked && srvPos != null && byId("uav-enabled").checked;
    bsLinkLine.visible = showLink;
    if (showLink) {
      const pUav = canonicalPosition(posM);
      const pBs = canonicalPosition(srvPos);
      bsLinkLine.geometry.setFromPoints([pUav, pBs]);
      sinrTrajectoryColor(sinrVal, bsLinkMat.color);
      bsLinkMat.opacity = isOutage ? 0.94 : 0.80;
    }
  }

  // Update chase camera if active
  if (state.chaseEnabled) {
    updateChaseCamera(posM, camYaw, elapsedS);
  }

  // Update time label & scrubber
  byId("replay-time-label").textContent = `${clampedTime.toFixed(1)} s / ${maxTime.toFixed(1)} s · Step ${i0}/${nPts - 1}`;
  setValue("replay-progress", maxTime > 0 ? Math.round((clampedTime / maxTime) * 1000) : 0);

  // Update telemetry HUD
  updateTelemetryHud({
    positionM: posM,
    rpyRad: rpy,
    speedMps: speed,
    clearanceM: clrVal,
    rssDbm: rssVal,
    sinrDb: sinrVal,
    servingCell: srvCell,
    outage: isOutage,
    outageThresholdDb: outTh,
    backendText: `${state.replay.timing.outer_hz}Hz/${state.replay.timing.inner_hz}Hz 轨迹回放`,
  });
}

function updateTelemetryHud({ positionM, rpyRad, speedMps, clearanceM, rssDbm, sinrDb, servingCell, outage, outageThresholdDb, backendText }) {
  const outTh = Number.isFinite(Number(outageThresholdDb)) ? Number(outageThresholdDb) : Number(state.replay?.outage_threshold_db ?? 0.0);
  byId("rf-backend").textContent = backendText || "Sionna RT 离线地图";
  byId("rf-position").textContent = positionM.map((v) => Number(v).toFixed(1)).join(", ") + " m";
  const rDeg = Math.round(THREE.MathUtils.radToDeg(rpyRad[0]));
  const pDeg = Math.round(THREE.MathUtils.radToDeg(rpyRad[1]));
  const yDeg = Math.round(THREE.MathUtils.radToDeg(rpyRad[2]));
  byId("rf-kinematics").textContent = `${Number(speedMps).toFixed(1)} m/s · R${rDeg}° P${pDeg}° Y${yDeg}°`;

  const clrEl = byId("rf-clearance");
  clrEl.classList.remove("is-outage", "is-warn", "is-good");
  if (clearanceM == null || !Number.isFinite(clearanceM)) {
    clrEl.textContent = "—";
  } else {
    clrEl.textContent = `${Number(clearanceM).toFixed(1)} m`;
    clrEl.classList.add(clearanceM < 6.0 ? "is-outage" : clearanceM < 15.0 ? "is-warn" : "is-good");
  }

  byId("rf-rsrp").textContent = rssDbm == null ? "未检测到" : `${Number(rssDbm).toFixed(1)} dBm`;
  byId("rf-sinr").textContent = sinrDb == null ? "—" : `${Number(sinrDb).toFixed(1)} dB`;
  byId("rf-cell").textContent = servingCell || "无";
  const outEl = byId("rf-outage");
  outEl.textContent = outage ? `中断 (< ${outTh.toFixed(0)} dB)` : "正常连接";
  outEl.classList.toggle("is-outage", Boolean(outage));
  outEl.classList.toggle("is-good", !outage && sinrDb != null);
  byId("rf-panel").hidden = false;
}

function setChaseMode(enabled) {
  state.chaseEnabled = Boolean(enabled);
  state.chaseSnapNext = true;
  if (uavGroup) uavGroup.scale.setScalar(state.chaseEnabled ? 0.18 : 0.45);
  byId("chase-camera").classList.toggle("is-active", state.chaseEnabled);
  byId("chase-follow-switch").checked = state.chaseEnabled;
  if (state.chaseEnabled) {
    if (state.replayActive) updateReplayFrame(0);
    else updateChaseCamera(state.currentPose.positionM, state.currentPose.camYawRad, 0);
  }
}

function updateChaseCamera(positionM, camYawRad, elapsedS = 0) {
  if (!state.sceneData) return;
  const distBack = Number(byId("chase-distance")?.value || 28);
  const heightUp = Number(byId("chase-height")?.value || 13);
  const lookAhead = 20.0;

  const cy = Math.cos(camYawRad);
  const sy = Math.sin(camYawRad);
  const desiredCamCanon = [
    positionM[0] - distBack * cy,
    positionM[1] - distBack * sy,
    positionM[2] + heightUp,
  ];
  const desiredTargetCanon = [
    positionM[0] + lookAhead * cy,
    positionM[1] + lookAhead * sy,
    Math.max(10.0, positionM[2] - 3.0),
  ];

  const desiredCamWorld = contentRoot.localToWorld(canonicalPosition(desiredCamCanon));
  const desiredTargetWorld = contentRoot.localToWorld(canonicalPosition(desiredTargetCanon));

  if (state.chaseSnapNext || elapsedS <= 0) {
    camera.position.copy(desiredCamWorld);
    controls.target.copy(desiredTargetWorld);
    state.chaseSnapNext = false;
  } else {
    const alpha = 1.0 - Math.exp(-elapsedS * 8.5);
    camera.position.lerp(desiredCamWorld, alpha);
    controls.target.lerp(desiredTargetWorld, alpha);
  }
  controls.update();
}

function toggleReplayPlayback(forceState = null) {
  if (!state.replayActive || !state.replay) return;
  if (state.replayTimeS >= state.replayDurationS - 1e-3 && (forceState === true || !state.replayPlaying)) {
    state.replayTimeS = 0;
    state.chaseSnapNext = true;
  }
  state.replayPlaying = forceState !== null ? Boolean(forceState) : !state.replayPlaying;
  byId("replay-play-btn").innerHTML = state.replayPlaying
    ? '<i data-lucide="pause"></i><span>暂停回放</span>'
    : '<i data-lucide="play"></i><span>播放回放</span>';
  if (window.lucide) window.lucide.createIcons({ attrs: { width: 16, height: 16 } });
}

// ============================================================================
// Built-in Virtual UAV Route (Non-Replay Mode)
// ============================================================================

function currentUavPosition() {
  if (!state.sceneData?.tasks?.length) return null;
  const task = state.sceneData.tasks[0];
  const fraction = state.routeProgress / 100;
  return [
    THREE.MathUtils.lerp(Number(task.start_m[0]), Number(task.goal_m[0]), fraction),
    THREE.MathUtils.lerp(Number(task.start_m[1]), Number(task.goal_m[1]), fraction),
    numberValue("uav-altitude"),
  ];
}

function updateUavPosition(queryRadio = true) {
  if (state.replayActive) return;
  const position = currentUavPosition();
  byId("route-progress-value").textContent = `${state.routeProgress.toFixed(0)}%`;
  if (!position || !uavGroup) return;

  const task = state.sceneData.tasks[0];
  const yaw = Math.atan2(
    Number(task.goal_m[1]) - Number(task.start_m[1]),
    Number(task.goal_m[0]) - Number(task.start_m[0]),
  );
  const pitch = state.routePlaying ? 0.09 : 0.0;
  const rpy = [0, pitch, yaw];
  const speed = state.routePlaying ? 12.0 : 0.0;

  applyUavAttitude(uavGroup, position, rpy);
  uavGroup.userData.selection.value.position_m = position;
  const minClr = updateLidarScan(position, rpy);
  state.currentPose = { positionM: position, rpyRad: rpy, camYawRad: yaw, speedMps: speed, clearanceM: minClr };

  if (state.chaseEnabled) {
    updateChaseCamera(position, yaw, 0.016);
  }
  if (queryRadio) scheduleRadioQuery();
}

let radioQueryTimer = null;
function scheduleRadioQuery() {
  if (state.replayActive) return;
  const hasRadioMap = Boolean(state.radio);
  const uavOn = byId("uav-enabled").checked;
  if (!hasRadioMap || !uavOn) {
    clearTimeout(radioQueryTimer);
    radioQueryTimer = null;
    if (!state.replayActive) byId("rf-panel").hidden = true;
    return;
  }
  if (state.radioQueryInFlight) {
    state.radioQueryPending = true;
    return;
  }
  const remainingMs = Math.max(0, 150 - (performance.now() - state.lastRadioQueryTime));
  clearTimeout(radioQueryTimer);
  if (remainingMs === 0) {
    radioQueryTimer = null;
    void queryRadioAtUav();
  } else {
    radioQueryTimer = setTimeout(() => {
      radioQueryTimer = null;
      void queryRadioAtUav();
    }, remainingMs);
  }
}

async function queryRadioAtUav() {
  const position = currentUavPosition();
  if (!position || !state.runId || state.replayActive) return;
  if (state.radioQueryInFlight) {
    state.radioQueryPending = true;
    return;
  }
  const queriedRunId = state.runId;
  state.radioQueryInFlight = true;
  state.lastRadioQueryTime = performance.now();
  try {
    const response = await fetch("/api/radio/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ run_id: queriedRunId, position_m: position }),
    });
    const observation = await response.json();
    if (!response.ok) throw new Error(observation.error || "无线查询失败");
    if (queriedRunId !== state.runId || state.replayActive) return;
    const servingRss = observation.serving_cell ? observation.rss_dbm[observation.serving_cell] : null;
    updateTelemetryHud({
      positionM: position,
      rpyRad: state.currentPose.rpyRad,
      speedMps: state.currentPose.speedMps,
      clearanceM: state.currentPose.clearanceM,
      rssDbm: servingRss,
      sinrDb: observation.sinr_db,
      servingCell: observation.serving_cell,
      outage: observation.outage,
      backendText: "Sionna RT 离线地图",
    });
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    state.radioQueryInFlight = false;
    if (state.radioQueryPending) {
      state.radioQueryPending = false;
      scheduleRadioQuery();
    }
  }
}

function setRadioLayerAvailability(available2d, available3d, preferVolumetric = false) {
  const toggle2d = document.querySelector('[data-layer="radio"]');
  const toggle3d = document.querySelector('[data-layer="volumetric"]');
  toggle2d.disabled = !available2d;
  toggle3d.disabled = !available3d;
  if (preferVolumetric && available3d) {
    toggle3d.checked = true;
    toggle2d.checked = false;
  } else {
    toggle2d.checked = available2d && !preferVolumetric;
    toggle3d.checked = Boolean(available3d && !toggle2d.checked);
  }
  if (!available2d && !available3d && !state.replayActive) {
    byId("rf-panel").hidden = true;
  }
  updateRadioLegend();
  applyLayerVisibility();
}

function syncFeatureControls() {
  const radioEnabled = byId("radio-enabled").checked;
  const uavEnabled = byId("uav-enabled").checked;
  const radioTabActive = byId("radio-tab").classList.contains("is-active");
  const replayTabActive = byId("replay-tab").classList.contains("is-active");
  byId("radio-controls").setAttribute("aria-disabled", String(!radioEnabled));
  byId("uav-controls").setAttribute("aria-disabled", String(!uavEnabled));
  byId("generate-label").textContent = replayTabActive
    ? "加载场景与轨迹"
    : (radioTabActive && radioEnabled ? "生成城市并计算无线" : "生成三维城市");
  document.querySelectorAll("#radio-controls input, #radio-controls select").forEach((control) => { control.disabled = !radioEnabled; });
  document.querySelectorAll("#uav-controls input, #uav-controls button").forEach((control) => { control.disabled = !uavEnabled; });
  applyLayerVisibility();
  if (!state.replayActive) {
    if (!state.radio || !uavEnabled) byId("rf-panel").hidden = true;
    else scheduleRadioQuery();
  }
}

function toggleRoutePlayback() {
  if (!byId("uav-enabled").checked || !state.sceneData) return;
  state.replayActive = false;
  if (state.routeProgress >= 100) {
    state.routeProgress = 0;
    setValue("route-progress", 0);
    updateUavPosition();
  }
  state.routePlaying = !state.routePlaying;
  byId("play-route").innerHTML = state.routePlaying
    ? '<i data-lucide="pause"></i><span>暂停轨迹</span>'
    : '<i data-lucide="play"></i><span>播放轨迹</span>';
  if (window.lucide) window.lucide.createIcons({ attrs: { width: 16, height: 16 } });
}

function resetCamera(width, depth, maxHeight) {
  if (!state.sceneData) return;
  setChaseMode(false);
  const sizeX = width ?? state.sceneData.bounds_m.maximum[0] - state.sceneData.bounds_m.minimum[0];
  const sizeY = depth ?? state.sceneData.bounds_m.maximum[1] - state.sceneData.bounds_m.minimum[1];
  const tallest = maxHeight ?? Math.max(...state.sceneData.buildings.map((item) => Number(item.size_m[2])), 1);
  const span = Math.max(sizeX, sizeY);
  camera.position.set(span * 0.78, Math.max(span * 0.62, tallest * 3), span * 0.78);
  controls.target.set(0, tallest * 0.18, 0);
  controls.minDistance = 15;
  controls.maxDistance = span * 3;
  camera.near = Math.max(0.2, span / 5000);
  camera.far = span * 6;
  camera.updateProjectionMatrix();
  controls.update();
  sunlight.shadow.camera.left = -span;
  sunlight.shadow.camera.right = span;
  sunlight.shadow.camera.top = span;
  sunlight.shadow.camera.bottom = -span;
  sunlight.shadow.camera.far = span * 4;
  sunlight.shadow.camera.updateProjectionMatrix();
}

function topCamera() {
  if (!state.sceneData) return;
  setChaseMode(false);
  const width = state.sceneData.bounds_m.maximum[0] - state.sceneData.bounds_m.minimum[0];
  const depth = state.sceneData.bounds_m.maximum[1] - state.sceneData.bounds_m.minimum[1];
  const span = Math.max(width, depth);
  camera.position.set(0, span * 1.45, 0.01);
  controls.target.set(0, 0, 0);
  controls.update();
}

function applyLayerVisibility() {
  document.querySelectorAll("[data-layer]").forEach((input) => {
    const layer = input.dataset.layer;
    let visible = input.checked && !input.disabled;
    if (["uav", "trajectory", "lidar"].includes(layer) && !state.replayActive) {
      visible = visible && byId("uav-enabled").checked;
    }
    if (state.layers[layer]) state.layers[layer].visible = visible;
  });

  const showLegend = Boolean(
    state.radio && (state.layers.radio?.visible || state.layers.volumetric?.visible),
  );
  byId("radio-legend").hidden = !showLegend;
  if (showLegend) updateRadioLegend();

  // Keep 3D buildings 100% solid opaque unless ONLY the legacy 2D flat radio slice is active
  const flatRadioOnly = Boolean(state.layers.radio?.visible && !state.layers.volumetric?.visible);
  if (buildingMesh) {
    buildingMesh.material.transparent = flatRadioOnly;
    buildingMesh.material.opacity = flatRadioOnly ? 0.28 : 1.0;
    buildingMesh.material.depthWrite = !flatRadioOnly;
    buildingMesh.material.needsUpdate = true;
    buildingMesh.renderOrder = flatRadioOnly ? 30 : 0;
  }
}

function updateDownloads() {
  document.querySelectorAll(".download-action").forEach((button) => {
    button.disabled = !state.downloads[button.dataset.file];
  });
}

function downloadFile(filename) {
  const url = state.downloads[filename];
  if (!url) return;
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function selectionRows(type, value) {
  if (type === "建筑") return [
    ["编号", value.building_id], ["中心坐标", value.center_m.map((item) => `${Number(item).toFixed(1)} m`).join(", ")],
    ["尺寸", value.size_m.map((item) => `${Number(item).toFixed(1)} m`).join(" × ")], ["材料", value.material],
  ];
  if (type === "基站") return [
    ["站点", value.base_station_id], ["预设", `${value.preset_id ?? "custom"} · v${value.preset_version ?? "1.0.0"}`],
    ["部署", value.deployment_profile], ["功能", FUNCTION_TYPE_LABELS[value.metadata?.function_type] ?? value.metadata?.function_type ?? "—"],
    ["参数性质", PARAMETER_STATUS_LABELS[value.metadata?.parameter_status] ?? value.metadata?.parameter_status ?? "—"],
    ["通感能力", value.metadata?.sensing_enabled ? "预设启用（需独立感知模型）" : "未启用"],
    ["坐标", value.position_m.map((item) => `${Number(item).toFixed(1)} m`).join(", ")], ["功率", `${Number(value.nominal_tx_power_dbm).toFixed(1)} dBm/sector`],
    ["载波频率", `${(Number(value.carrier_frequency_hz) / 1e9).toFixed(1)} GHz`], ["信道带宽", `${(Number(value.bandwidth_hz) / 1e6).toFixed(0)} MHz`],
    ["扇区", String(value.sector_count)], ["方位", value.sectors.map((item) => `${Number(item.azimuth_deg)}°`).join(", ")],
  ];
  return [["对象", value.task_id], ["坐标", value.position_m.map((item) => `${Number(item).toFixed(1)} m`).join(", ")]];
}

function showSelection(type, value) {
  byId("selection-title").textContent = `${type} · ${value.building_id || value.base_station_id || value.task_id}`;
  const details = byId("selection-details");
  details.replaceChildren();
  for (const [label, content] of selectionRows(type, value)) {
    const dt = document.createElement("dt"); dt.textContent = label;
    const dd = document.createElement("dd"); dd.textContent = content;
    details.append(dt, dd);
  }
  byId("selection-panel").hidden = false;
}

function closeSelection() { byId("selection-panel").hidden = true; }

function selectAtPointer(event) {
  const bounds = canvas.getBoundingClientRect();
  pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
  pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(contentRoot.children, true);
  for (const hit of hits) {
    if (hit.object === buildingMesh && Number.isInteger(hit.instanceId)) {
      showSelection("建筑", buildingRecords[hit.instanceId]);
      return;
    }
    if (hit.object.userData.selection) {
      showSelection(hit.object.userData.selection.type, hit.object.userData.selection.value);
      return;
    }
  }
  closeSelection();
}

function resize() {
  const width = Math.max(1, viewport.clientWidth);
  const height = Math.max(1, viewport.clientHeight);
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}

function animate() {
  const now = performance.now();
  const elapsed = Math.min(0.1, (now - state.lastFrameTime) / 1000);
  state.lastFrameTime = now;

  if (state.replayActive && state.replayPlaying) {
    const speedMul = Number(byId("replay-speed").value || 1.0);
    state.replayTimeS += elapsed * speedMul;
    if (state.replayTimeS >= state.replayDurationS) {
      state.replayTimeS = state.replayDurationS;
      updateReplayFrame(elapsed);
      toggleReplayPlayback(false);
    } else {
      updateReplayFrame(elapsed);
    }
  } else if (!state.replayActive && state.routePlaying) {
    const next = state.routeProgress + elapsed * 5;
    state.routeProgress = Math.min(100, next);
    setValue("route-progress", state.routeProgress);
    updateUavPosition();
    if (next >= 100) toggleRoutePlayback();
  }

  controls.update();
  renderer.render(scene3d, camera);
  requestAnimationFrame(animate);
}

async function initialize() {
  setupTabs();
  if (window.lucide) window.lucide.createIcons({ attrs: { width: 16, height: 16 } });
  try {
    const response = await fetch("/api/presets");
    if (!response.ok) throw new Error("无法读取预设参数");
    state.presets = await response.json();
    const installed = Boolean(state.presets.capabilities?.sionna_rt_installed);
    byId("sionna-status").textContent = installed
      ? "运行环境已安装；开启后才执行计算"
      : "当前启动环境缺少 Sionna RT，可直接在“轨迹回放”加载离线体场";
    byId("radio-enabled").disabled = !installed;
    populatePresets(state.presets);
    syncFeatureControls();
    void refreshExperimentCatalog();
    await generateCity({ includeRadio: false });
  } catch (error) {
    setStatus(error.message, true);
  }
}

// Event Listeners
byId("city-preset").addEventListener("change", async (event) => {
  applyCityPreset(event.target.value);
  if (event.target.value !== "custom") await generateCity({ includeRadio: false });
});
byId("station-preset").addEventListener("change", (event) => applyStationPreset(event.target.value));
byId("city-panel").addEventListener("input", (event) => {
  if (!["city-preset", "seed"].includes(event.target.id)) byId("city-preset").value = "custom";
});
byId("station-panel").addEventListener("input", (event) => {
  if (event.target.id !== "station-preset") {
    byId("station-preset").value = "custom";
    applyStationPreset("custom");
  }
  syncCarrierSummary();
});
byId("generator-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (byId("replay-tab").classList.contains("is-active")) {
    void loadSelectedExperiment({ bundleOnly: false });
    return;
  }
  const includeRadio = byId("radio-tab").classList.contains("is-active") && byId("radio-enabled").checked;
  void generateCity({ includeRadio });
});

byId("reset-camera").addEventListener("click", () => resetCamera());
byId("top-camera").addEventListener("click", topCamera);
byId("chase-camera").addEventListener("click", () => setChaseMode(!state.chaseEnabled));
byId("close-selection").addEventListener("click", closeSelection);

// Exit automatic chase lock if user manually drags OrbitControls with pointer
canvas.addEventListener("pointerdown", (event) => {
  if (event.button === 0 || event.button === 2) {
    if (state.chaseEnabled) setChaseMode(false);
  }
});
canvas.addEventListener("click", selectAtPointer);

document.querySelectorAll("[data-layer]").forEach((input) => input.addEventListener("change", applyLayerVisibility));
byId("radio-enabled").addEventListener("change", syncFeatureControls);
byId("uav-enabled").addEventListener("change", syncFeatureControls);
byId("route-progress").addEventListener("input", () => {
  state.replayActive = false;
  state.routeProgress = numberValue("route-progress");
  updateUavPosition();
});
byId("uav-altitude").addEventListener("change", () => {
  if (state.sceneData && !state.replayActive) {
    const oldTrajectory = state.layers.trajectory;
    if (oldTrajectory) {
      contentRoot.remove(oldTrajectory);
      disposeObjectTree(oldTrajectory);
    }
    addDefaultTrajectory(state.sceneData);
    updateUavPosition();
    applyLayerVisibility();
  }
});
byId("play-route").addEventListener("click", toggleRoutePlayback);
byId("radio-metric").addEventListener("change", rebuildRadioLayer);
byId("radio-scale-mode").addEventListener("change", rebuildRadioLayer);
document.querySelectorAll(".download-action").forEach((button) => button.addEventListener("click", () => downloadFile(button.dataset.file)));

// Replay & Chase-Cam Controls
byId("replay-refresh-btn").addEventListener("click", () => {
  state.uploadedBenchmark = null;
  byId("replay-upload-label").textContent = "导入轨迹 JSON…";
  void refreshExperimentCatalog();
});
byId("replay-benchmark-select").addEventListener("change", () => {
  state.uploadedBenchmark = null;
  byId("replay-upload-label").textContent = "导入轨迹 JSON…";
  syncReplayCityDropdown();
});
byId("replay-upload-btn").addEventListener("click", () => byId("replay-file-input").click());
byId("replay-file-input").addEventListener("change", async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    state.uploadedBenchmark = parsed;
    state.uploadedFilename = file.name;
    byId("replay-upload-label").textContent = `已选择: ${file.name}`;
    syncReplayCityDropdown();
    await loadSelectedExperiment({ bundleOnly: false });
  } catch (err) {
    setStatus(`解析 JSON 失败: ${err.message}`, true);
  }
});
byId("replay-load-btn").addEventListener("click", () => void loadSelectedExperiment({ bundleOnly: false }));
byId("replay-load-bundle-btn").addEventListener("click", () => void loadSelectedExperiment({ bundleOnly: true }));

byId("replay-mission-select").addEventListener("change", () => resetReplayMissionTimeline());
byId("replay-method-select").addEventListener("change", () => {
  const track = activeMissionTrack();
  state.replayDurationS = track ? Math.max(0.01, Number(track.duration_s)) : 0;
  state.replayTimeS = Math.min(state.replayTimeS, state.replayDurationS);
  state.chaseSnapNext = true;
  updateReplaySummaryCard(track);
  buildReplayRoutes();
  updateReplayFrame(0);
});
byId("replay-compare-all").addEventListener("change", () => buildReplayRoutes());
byId("replay-bs-link").addEventListener("change", () => updateReplayFrame(0));

byId("replay-progress").addEventListener("input", () => {
  if (!state.replayActive) return;
  const ratio = Number(byId("replay-progress").value) / 1000;
  state.replayTimeS = ratio * state.replayDurationS;
  state.chaseSnapNext = true;
  updateReplayFrame(0);
});
function drawRoundedRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawReplayRecordingHud(ctx, width, height, track, methodName, clampedTime, stepIdx, nPts) {
  const dt = Number(state.replay?.timing?.dt || 0.2);
  const maxTime = Math.max(0.01, (nPts - 1) * dt);
  const sinrVal = track.sinrs_db?.[stepIdx];
  const rssVal = track.rss_dbm?.[stepIdx];
  const clrVal = track.clearances_m?.[stepIdx] ?? state.currentPose?.clearanceM;
  const srvCell = track.serving_cells?.[stepIdx] || "无";
  const outTh = Number(state.replay?.outage_threshold_db ?? 0.0);
  const isOutage = sinrVal == null || sinrVal < outTh;
  const speed = state.currentPose?.speedMps ?? 0.0;
  const posM = state.currentPose?.positionM ?? [0, 0, 65];
  const cSinr = sinrTrajectoryColor(sinrVal);
  const sinrCss = `rgb(${Math.round(cSinr.r * 255)}, ${Math.round(cSinr.g * 255)}, ${Math.round(cSinr.b * 255)})`;

  ctx.save();
  ctx.textBaseline = "middle";

  // 1. Top glass bar (light AeroCity-RT theme)
  drawRoundedRect(ctx, 18, 14, width - 36, 48, 8);
  ctx.fillStyle = "rgba(248, 250, 252, 0.90)";
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
  ctx.stroke();

  ctx.fillStyle = "#176a7d";
  ctx.font = "700 15px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText("AeroCity-RT", 32, 31);
  ctx.fillStyle = "#334155";
  ctx.font = "600 13px Inter, 'Microsoft YaHei', sans-serif";
  const cityTitle = `${state.replay?.city_label || ""} · ${track.mission_id.toUpperCase()} · ${methodName}`;
  ctx.fillText(cityTitle, 134, 31);

  ctx.fillStyle = "#64748b";
  ctx.font = "500 11.5px Inter, 'Microsoft YaHei', sans-serif";
  const sinrAvgTxt = track.mean_sinr_db != null ? `${track.mean_sinr_db.toFixed(2)} dB` : "—";
  const clrMinTxt = track.min_clearance_m != null ? `${track.min_clearance_m.toFixed(1)} m` : "—";
  ctx.fillText(
    `时长 ${track.duration_s.toFixed(1)}s (${track.steps} 步)  |  平均 SINR ${sinrAvgTxt}  |  中断率 ${track.outage_pct.toFixed(1)}%  |  最小净空 ${clrMinTxt}`,
    32,
    49,
  );

  // Outcome badge
  const outcomeTxt = (track.goal_reached && !track.collision) ? "成功抵达" : (track.collision ? "发生碰撞" : "超时未达");
  const badgeBg = (track.goal_reached && !track.collision) ? "#dcfce7" : (track.collision ? "#fee2e2" : "#e0f2fe");
  const badgeFg = (track.goal_reached && !track.collision) ? "#166534" : (track.collision ? "#991b1b" : "#075985");
  drawRoundedRect(ctx, width - 118, 24, 88, 28, 6);
  ctx.fillStyle = badgeBg;
  ctx.fill();
  ctx.fillStyle = badgeFg;
  ctx.font = "700 12.5px Inter, 'Microsoft YaHei', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(outcomeTxt, width - 74, 38);
  ctx.textAlign = "left";

  // 2. Bottom-left SINR multi-color legend card
  const legY = height - 114;
  drawRoundedRect(ctx, 18, legY, 446, 86, 8);
  ctx.fillStyle = "rgba(248, 250, 252, 0.90)";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
  ctx.stroke();

  ctx.fillStyle = "#1e293b";
  ctx.font = "700 12px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText("轨迹 SINR 多色渐变与三维空间体场 (4.9 GHz · 100 MHz)", 30, legY + 17);

  const gradX = 30;
  const gradY = legY + 30;
  const gradW = 420;
  const gradH = 12;
  const grad = ctx.createLinearGradient(gradX, 0, gradX + gradW, 0);
  grad.addColorStop(0.0, "#23083c");
  grad.addColorStop(0.20, "#652296");
  grad.addColorStop(0.24, "#21918c");
  grad.addColorStop(0.52, "#35b779");
  grad.addColorStop(0.76, "#90d743");
  grad.addColorStop(1.0, "#fde725");
  drawRoundedRect(ctx, gradX, gradY, gradW, gradH, 4);
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.fillStyle = "#475569";
  ctx.font = "600 10.5px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText("-5 dB (深紫:中断<0)", gradX, legY + 53);
  ctx.fillText("5 dB", gradX + gradW * 0.36, legY + 53);
  ctx.fillText("10 dB", gradX + gradW * 0.56, legY + 53);
  ctx.fillText("15 dB", gradX + gradW * 0.75, legY + 53);
  ctx.textAlign = "right";
  ctx.fillText("20+ dB (亮黄:优质)", gradX + gradW, legY + 53);
  ctx.textAlign = "left";

  ctx.fillStyle = "#64748b";
  ctx.font = "500 10.5px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText("主轨迹 3D 管: SINR 渐变  ·  虚线: 对比基线  ·  LiDAR 点云: 青/橙/红", gradX, legY + 72);

  // 3. Bottom-right live UAV & RF telemetry card
  const telW = 342;
  const telX = width - telW - 18;
  const telY = height - 132;
  drawRoundedRect(ctx, telX, telY, telW, 104, 8);
  ctx.fillStyle = "rgba(248, 250, 252, 0.92)";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
  ctx.stroke();

  ctx.fillStyle = "#1e293b";
  ctx.font = "700 12px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText("机载实时状态与无线观测", telX + 12, telY + 17);

  // Live SINR pill
  drawRoundedRect(ctx, telX + telW - 110, telY + 7, 98, 22, 5);
  ctx.fillStyle = sinrCss;
  ctx.fill();
  const pillLum = 0.299 * cSinr.r + 0.587 * cSinr.g + 0.114 * cSinr.b;
  ctx.fillStyle = pillLum > 0.62 ? "#1e293b" : "#ffffff";
  ctx.font = "700 11.5px Inter, 'Microsoft YaHei', sans-serif";
  ctx.textAlign = "center";
  ctx.fillText(sinrVal == null ? "SINR —" : `SINR ${sinrVal.toFixed(1)} dB`, telX + telW - 61, telY + 18);
  ctx.textAlign = "left";

  ctx.fillStyle = "#475569";
  ctx.font = "500 11px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText(`位置: ${posM.map((v) => v.toFixed(1)).join(", ")} m`, telX + 12, telY + 41);
  ctx.fillText(`速度: ${speed.toFixed(1)} m/s   ·   障碍净空: ${clrVal != null ? clrVal.toFixed(1) + " m" : "—"}`, telX + 12, telY + 59);
  ctx.fillText(`RSS: ${rssVal != null ? rssVal.toFixed(1) + " dBm" : "—"}   ·   小区: ${srvCell}`, telX + 12, telY + 77);
  ctx.fillStyle = isOutage ? "#dc2626" : "#059669";
  ctx.font = "700 11px Inter, 'Microsoft YaHei', sans-serif";
  ctx.fillText(`链路状态: ${isOutage ? `中断 (< ${outTh.toFixed(0)} dB)` : "正常连接"}`, telX + 12, telY + 94);

  // 4. Bottom progress bar
  const barX = 18;
  const barY = height - 18;
  const barW = width - 36;
  const frac = maxTime > 0 ? THREE.MathUtils.clamp(clampedTime / maxTime, 0, 1) : 0;
  drawRoundedRect(ctx, barX, barY, barW, 6, 3);
  ctx.fillStyle = "rgba(203, 213, 225, 0.85)";
  ctx.fill();
  if (frac > 0) {
    drawRoundedRect(ctx, barX, barY, Math.max(8, barW * frac), 6, 3);
    ctx.fillStyle = "#176a7d";
    ctx.fill();
  }
  ctx.restore();
}

window.recordAeroCityReplayVideo = async function recordAeroCityReplayVideo(opts = {}) {
  if (!state.replayActive || !state.replay) {
    throw new Error("请先加载实验场景与轨迹，再执行录制。");
  }
  const missionSel = byId("replay-mission-select");
  const methodSel = byId("replay-method-select");
  const compareChk = byId("replay-compare-all");

  if (opts.missionId && Array.from(missionSel.options).some((o) => o.value === opts.missionId)) {
    missionSel.value = opts.missionId;
  }
  if (opts.method && Array.from(methodSel.options).some((o) => o.value === opts.method)) {
    methodSel.value = opts.method;
  }
  if (typeof opts.compareAll === "boolean") {
    compareChk.checked = opts.compareAll;
  }

  const missionId = missionSel.value;
  const methodName = methodSel.value;
  const cityKey = state.replay.city || byId("replay-city-select").value || "city";
  const fps = Number(opts.fps || 30);
  const width = Number(opts.width || 1280);
  const height = Number(opts.height || 720);

  // Pause live playback & rebuild routes cleanly before computing speed-proportional duration
  state.replayPlaying = false;
  byId("replay-play-btn").innerHTML = '<i data-lucide="play"></i><span>播放回放</span>';
  resetReplayMissionTimeline();
  setChaseMode(true);
  const track = activeMissionTrack();
  if (!track || !track.positions_m?.length) {
    throw new Error(`未找到航线轨迹: ${methodName} / ${missionId}`);
  }

  const dt = Number(state.replay.timing?.dt || 0.2);
  const nPts = track.positions_m.length;
  const maxTime = Math.max(0.01, (nPts - 1) * dt);
  state.replayDurationS = maxTime;

  const speedMult = opts.speedMultiplier != null ? Math.max(0.25, Number(opts.speedMultiplier)) : null;
  const totalFrames = opts.totalFrames != null
    ? Math.max(24, Number(opts.totalFrames))
    : speedMult != null
      ? Math.max(24, Math.min(3600, Math.round((maxTime / speedMult) * fps)))
      : 180;
  const methodSlug = methodName.toLowerCase().includes("geometry")
    ? "geowm"
    : methodName.toLowerCase().includes("ppo")
      ? "ppo"
      : methodName.toLowerCase().includes("apf")
        ? "apf"
        : "proposed";
  const altTag = `${Math.round(Number(state.replay.cruise_altitude_m || 65))}m`;
  const spdTag = speedMult != null ? `_${Number.isInteger(speedMult) ? speedMult : speedMult.toFixed(1)}x` : "";
  const basename = String(opts.basename || `aerocity_sinr_replay_${methodSlug}_${altTag}_${cityKey}_${missionId}${spdTag}`);

  const offscreen = document.createElement("canvas");
  offscreen.width = width;
  offscreen.height = height;
  const ctx2d = offscreen.getContext("2d");

  async function postJsonWithRetry(url, bodyObj, maxAttempts = 4) {
    const payloadStr = JSON.stringify(bodyObj);
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const resp = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payloadStr,
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        return data;
      } catch (err) {
        lastErr = err;
        if (attempt >= maxAttempts) break;
        await new Promise((r) => setTimeout(r, 400 * attempt));
      }
    }
    throw lastErr || new Error("网络请求失败");
  }

  const startJson = await postJsonWithRetry("/api/record/start", {
    basename, fps, width, height, total_frames: totalFrames,
  }, 3);
  const sessionId = startJson.session_id;

  const recBtn = byId("replay-record-btn");
  if (recBtn) recBtn.disabled = true;

  try {
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();

    const BATCH_SIZE = 24;
    const stepElapsed = totalFrames > 1 ? maxTime / (totalFrames - 1) : 0;
    let batchFrames = [];
    let batchStartIdx = 0;
    for (let fi = 0; fi < totalFrames; fi += 1) {
      const u = totalFrames > 1 ? fi / (totalFrames - 1) : 0;
      state.replayTimeS = u * maxTime;
      if (fi === 0) state.chaseSnapNext = true;
      updateReplayFrame(fi === 0 ? 0 : stepElapsed);
      controls.update();
      renderer.render(scene3d, camera);

      ctx2d.fillStyle = "#dce6ea";
      ctx2d.fillRect(0, 0, width, height);
      ctx2d.drawImage(canvas, 0, 0, width, height);

      const exactIdx = maxTime > 0 ? (state.replayTimeS / dt) : 0;
      const stepIdx = Math.min(nPts - 1, Math.floor(exactIdx));
      drawReplayRecordingHud(ctx2d, width, height, track, methodName, state.replayTimeS, stepIdx, nPts);

      batchFrames.push(offscreen.toDataURL("image/jpeg", 0.88));
      if (batchFrames.length >= BATCH_SIZE || fi === totalFrames - 1) {
        setStatus(`正在录制 ${basename}: ${fi + 1} / ${totalFrames} 帧…`);
        await postJsonWithRetry("/api/record/frames", {
          session_id: sessionId,
          start_index: batchStartIdx,
          frames: batchFrames,
        }, 4);
        batchFrames = [];
        batchStartIdx = fi + 1;
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    setStatus(`正在编码导出 ${basename}.mp4 与 GIF…`);
    const finishJson = await postJsonWithRetry("/api/record/finish", { session_id: sessionId }, 3);
    setStatus(`已完成视频录制: ${finishJson.mp4_path}`);
    return finishJson;
  } finally {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    resize();
    if (recBtn) recBtn.disabled = false;
    if (window.lucide) window.lucide.createIcons({ attrs: { width: 16, height: 16 } });
  }
};

byId("replay-play-btn").addEventListener("click", () => toggleReplayPlayback());
if (byId("replay-record-btn")) {
  byId("replay-record-btn").addEventListener("click", () => {
    void window.recordAeroCityReplayVideo({
      compareAll: byId("replay-compare-all").checked,
      speedMultiplier: Number(byId("replay-speed")?.value || 1),
    }).catch((err) => {
      setStatus(`录制失败: ${err.message}`, true);
    });
  });
}
byId("chase-follow-switch").addEventListener("change", (event) => setChaseMode(event.target.checked));
byId("chase-distance").addEventListener("input", () => {
  byId("chase-dist-val").textContent = `${byId("chase-distance").value} m`;
  if (state.chaseEnabled) {
    state.chaseSnapNext = true;
    if (state.replayActive) updateReplayFrame(0);
    else updateChaseCamera(state.currentPose.positionM, state.currentPose.camYawRad, 0);
  }
});
byId("chase-height").addEventListener("input", () => {
  byId("chase-height-val").textContent = `${byId("chase-height").value} m`;
  if (state.chaseEnabled) {
    state.chaseSnapNext = true;
    if (state.replayActive) updateReplayFrame(0);
    else updateChaseCamera(state.currentPose.positionM, state.currentPose.camYawRad, 0);
  }
});
byId("volumetric-mode").addEventListener("change", rebuildVolumetricLayer);
byId("volumetric-opacity").addEventListener("input", () => {
  byId("volumetric-opacity-val").textContent = `${Number(byId("volumetric-opacity").value).toFixed(2)}×`;
  rebuildVolumetricLayer();
});
byId("lidar-style").addEventListener("change", () => {
  if (state.replayActive) updateReplayFrame(0);
  else updateUavPosition(false);
});

new ResizeObserver(resize).observe(viewport);
resize();
animate();
initialize();
