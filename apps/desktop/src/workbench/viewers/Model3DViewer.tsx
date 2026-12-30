import { useEffect, useRef, useState } from "react";
import {
  Box, Grid3x3, Layers, LoaderCircle, Pause, Play, RotateCcw, RotateCw,
} from "lucide-react";
import type * as ThreeNS from "three";
import type { OrbitControls as OrbitControlsType } from "three/examples/jsm/controls/OrbitControls.js";
import { FLOW_ASSET_PREFIX, resolveCompanionMediaUrl, type MediaItem } from "../media";
import { useColorScheme } from "../useAppearance";
import "./viewers.css";

type ShadingMode = "solid" | "wireframe" | "normals";

interface ModelStats {
  vertices: number;
  triangles: number;
  meshes: number;
  size: [number, number, number];
}

interface ClipInfo {
  index: number;
  name: string;
  duration: number;
}

const TEXTURE_KEYS = [
  "map", "normalMap", "roughnessMap", "metalnessMap", "aoMap", "emissiveMap",
  "bumpMap", "alphaMap", "specularMap", "envMap", "lightMap", "displacementMap",
] as const;

function formatCount(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2).replace(/\.?0+$/, "") + "M";
  if (n >= 1_000) return (n / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(n);
}

function formatDim(v: number): string {
  if (!Number.isFinite(v)) return "0";
  if (Math.abs(v) >= 100) return v.toFixed(0);
  if (Math.abs(v) >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

function disposeMaterial(mat: ThreeNS.Material, disposedTextures: Set<ThreeNS.Texture>) {
  const record = mat as unknown as Record<string, unknown>;
  for (const key of TEXTURE_KEYS) {
    const tex = record[key];
    if (tex && typeof tex === "object" && "isTexture" in tex && !disposedTextures.has(tex as ThreeNS.Texture)) {
      disposedTextures.add(tex as ThreeNS.Texture);
      (tex as ThreeNS.Texture).dispose();
    }
  }
  mat.dispose();
}

function computeModelStats(root: ThreeNS.Object3D, THREE: typeof ThreeNS): ModelStats {
  let vertices = 0;
  let triangles = 0;
  let meshes = 0;
  root.updateMatrixWorld(true);
  root.traverse(obj => {
    const mesh = obj as ThreeNS.Mesh;
    const points = obj as ThreeNS.Points;
    const geometry = mesh.isMesh ? mesh.geometry : points.isPoints ? points.geometry : undefined;
    if (!geometry) return;
    if (mesh.isMesh) meshes++;
    const pos = geometry.getAttribute("position");
    if (pos) vertices += pos.count;
    if (mesh.isMesh) {
      if (geometry.index) triangles += Math.floor(geometry.index.count / 3);
      else if (pos) triangles += Math.floor(pos.count / 3);
    }
  });
  const box = new THREE.Box3().setFromObject(root);
  const dim = new THREE.Vector3();
  if (!box.isEmpty()) box.getSize(dim);
  return { vertices, triangles, meshes, size: [dim.x, dim.y, dim.z] };
}

function detectObjMtlCandidates(objText: string, item: MediaItem): string[] {
  const candidates: string[] = [];
  for (const match of objText.matchAll(/^\s*mtllib\s+(.+?)\s*$/gim)) {
    const raw = match[1]?.trim();
    if (raw) candidates.push(raw);
  }
  const baseName = item.workspacePath?.split("/").at(-1)?.replace(/\.obj$/i, ".mtl");
  if (baseName && !candidates.includes(baseName)) candidates.push(baseName);
  return candidates;
}

export default function Model3DViewer({ item, mode = "modal" }: {
  item: MediaItem;
  mode?: "inline" | "modal";
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const scheme = useColorScheme();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [stats, setStats] = useState<ModelStats>();
  const [clips, setClips] = useState<ClipInfo[]>([]);
  const [activeClip, setActiveClip] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [shading, setShading] = useState<ShadingMode>("solid");
  const [showGrid, setShowGrid] = useState(true);
  const [doubleSide, setDoubleSide] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const livePrefsRef = useRef({ shading, showGrid, doubleSide, autoRotate, scheme });
  livePrefsRef.current = { shading, showGrid, doubleSide, autoRotate, scheme };

  const sceneApiRef = useRef<{
    setShading: (next: ShadingMode, doubleSided: boolean) => void;
    setGrid: (visible: boolean) => void;
    setAutoRotate: (enabled: boolean) => void;
    setBackground: (dark: boolean) => void;
    setAnimation: (clipIndex: number, isPlaying: boolean) => void;
    resetView: () => void;
  } | null>(null);

  const ext = (item.ext ?? item.name.split(".").at(-1) ?? "").toLowerCase();

  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;

    let cancelled = false;
    const abort = new AbortController();
    let rafId = 0;
    let resizeObserver: ResizeObserver | undefined;
    let renderer: ThreeNS.WebGLRenderer | undefined;
    let controls: OrbitControlsType | undefined;
    let mixer: ThreeNS.AnimationMixer | undefined;
    let scene: ThreeNS.Scene | undefined;
    let normalMaterial: ThreeNS.MeshNormalMaterial | undefined;
    const originalMaterials = new Map<ThreeNS.Mesh, {
      material: ThreeNS.Material | ThreeNS.Material[];
      sides: ThreeNS.Side[];
    }>();

    setLoading(true);
    setError(undefined);
    setStats(undefined);
    setClips([]);
    setActiveClip(0);
    setPlaying(true);

    const setup = async () => {
      const [THREE, { OrbitControls }, { TGALoader }] = await Promise.all([
        import("three"),
        import("three/examples/jsm/controls/OrbitControls.js"),
        import("three/examples/jsm/loaders/TGALoader.js"),
      ]);
      if (cancelled) return;

      const manager = new THREE.LoadingManager();
      manager.setURLModifier(url => resolveCompanionMediaUrl(item, url));
      manager.addHandler(/\.tga$/i, new TGALoader(manager));

      const response = await fetch(item.src, { mode: "cors", signal: abort.signal });
      if (!response.ok) throw new Error(`模型加载失败 (HTTP ${response.status})`);

      let root: ThreeNS.Object3D;
      let animationClips: ThreeNS.AnimationClip[] = [];

      if (ext === "fbx") {
        const [{ FBXLoader }, buffer] = await Promise.all([
          import("three/examples/jsm/loaders/FBXLoader.js"),
          response.arrayBuffer(),
        ]);
        if (cancelled) return;
        const loader = new FBXLoader(manager);
        loader.setCrossOrigin("anonymous");
        loader.setResourcePath(FLOW_ASSET_PREFIX);
        const group = loader.parse(buffer, FLOW_ASSET_PREFIX);
        root = group;
        animationClips = group.animations ?? [];
      } else if (ext === "glb" || ext === "gltf") {
        const [{ GLTFLoader }, data] = await Promise.all([
          import("three/examples/jsm/loaders/GLTFLoader.js"),
          ext === "glb" ? response.arrayBuffer() : response.text(),
        ]);
        if (cancelled) return;
        const loader = new GLTFLoader(manager);
        loader.setCrossOrigin("anonymous");
        loader.setResourcePath(FLOW_ASSET_PREFIX);
        const gltf = await loader.parseAsync(data, FLOW_ASSET_PREFIX);
        root = gltf.scene;
        animationClips = gltf.animations ?? [];
      } else if (ext === "obj") {
        const [{ OBJLoader }, { MTLLoader }, objText] = await Promise.all([
          import("three/examples/jsm/loaders/OBJLoader.js"),
          import("three/examples/jsm/loaders/MTLLoader.js"),
          response.text(),
        ]);
        if (cancelled) return;
        const objLoader = new OBJLoader(manager);
        objLoader.setCrossOrigin("anonymous");

        if (item.workspace && item.workspacePath) {
          for (const candidate of detectObjMtlCandidates(objText, item)) {
            const mtlUrl = resolveCompanionMediaUrl(item, FLOW_ASSET_PREFIX + candidate);
            if (!mtlUrl) continue;
            try {
              const mtlRes = await fetch(mtlUrl, { mode: "cors", signal: abort.signal });
              if (!mtlRes.ok) continue;
              const mtlText = await mtlRes.text();
              if (cancelled) return;
              const mtlLoader = new MTLLoader(manager);
              mtlLoader.setCrossOrigin("anonymous");
              mtlLoader.setResourcePath(FLOW_ASSET_PREFIX);
              const materials = mtlLoader.parse(mtlText, FLOW_ASSET_PREFIX);
              materials.preload();
              objLoader.setMaterials(materials);
              break;
            } catch {
              if (abort.signal.aborted) return;
            }
          }
        }
        root = objLoader.parse(objText);
      } else if (ext === "stl") {
        const [{ STLLoader }, buffer] = await Promise.all([
          import("three/examples/jsm/loaders/STLLoader.js"),
          response.arrayBuffer(),
        ]);
        if (cancelled) return;
        const geometry = new STLLoader(manager).parse(buffer);
        if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
        const material = new THREE.MeshStandardMaterial({ color: 0xb8c4d4, roughness: 0.48, metalness: 0.15 });
        root = new THREE.Mesh(geometry, material);
      } else if (ext === "ply") {
        const [{ PLYLoader }, buffer] = await Promise.all([
          import("three/examples/jsm/loaders/PLYLoader.js"),
          response.arrayBuffer(),
        ]);
        if (cancelled) return;
        const geometry = new PLYLoader(manager).parse(buffer);
        const hasColors = Boolean(geometry.getAttribute("color"));
        if (geometry.index) {
          if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
          const material = new THREE.MeshStandardMaterial({
            color: hasColors ? 0xffffff : 0xb8c4d4,
            vertexColors: hasColors,
            roughness: 0.5,
            metalness: 0.1,
          });
          root = new THREE.Mesh(geometry, material);
        } else {
          const material = new THREE.PointsMaterial({
            size: 0.025,
            color: hasColors ? 0xffffff : 0x78adf3,
            vertexColors: hasColors,
          });
          root = new THREE.Points(geometry, material);
        }
      } else {
        throw new Error(`不支持的 3D 模型格式: .${ext || "unknown"}`);
      }

      if (cancelled) return;

      // Capture raw stats before normalization so dimensions reflect original model units.
      const computedStats = computeModelStats(root, THREE);
      setStats(computedStats);

      // Build Three.js scene and renderer.
      scene = new THREE.Scene();
      scene.background = new THREE.Color(livePrefsRef.current.scheme === "dark" ? 0x121418 : 0xeef1f6);

      const width = Math.max(container.clientWidth, 1);
      const height = Math.max(container.clientHeight, 1);
      const camera = new THREE.PerspectiveCamera(45, width / height, 0.01, 200);

      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;
      container.replaceChildren(renderer.domElement);

      // Studio lighting setup for PBR and diffuse materials.
      const hemi = new THREE.HemisphereLight(0xf6f9ff, 0x3b4252, 1.05);
      const keyLight = new THREE.DirectionalLight(0xffffff, 1.65);
      keyLight.position.set(4, 7, 5);
      const fillLight = new THREE.DirectionalLight(0xa5c8ff, 0.75);
      fillLight.position.set(-5, 3, -4);
      const rimLight = new THREE.DirectionalLight(0xffe0b2, 0.45);
      rimLight.position.set(0, -3, -5);
      scene.add(hemi, keyLight, fillLight, rimLight);

      const gridHelper = new THREE.GridHelper(6, 18, 0x5d7290, 0x363e4a);
      const axesHelper = new THREE.AxesHelper(1.25);
      const helperGroup = new THREE.Group();
      helperGroup.add(gridHelper, axesHelper);
      helperGroup.visible = livePrefsRef.current.showGrid;
      scene.add(helperGroup);

      // Normalize bounding box into a 2-unit volume seated cleanly on Y = 0.
      const pivot = new THREE.Group();
      pivot.add(root);
      root.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(root);
      let targetY = 0.5;
      if (!box.isEmpty()) {
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        const maxDim = Math.max(size.x, size.y, size.z);
        const scale = maxDim > 0 ? 2.0 / maxDim : 1;
        root.scale.multiplyScalar(scale);
        root.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
        targetY = Math.max(0.15, (size.y * scale) * 0.5);
      }
      scene.add(pivot);

      // Cache original materials so shading/double-side toggles are lossless.
      normalMaterial = new THREE.MeshNormalMaterial({ side: THREE.FrontSide });
      root.traverse(obj => {
        const mesh = obj as ThreeNS.Mesh;
        if (!mesh.isMesh) return;
        if (!mesh.material) {
          mesh.material = new THREE.MeshStandardMaterial({ color: 0xb8c4d4, roughness: 0.5, metalness: 0.1 });
        }
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        originalMaterials.set(mesh, {
          material: mesh.material,
          sides: mats.map(m => m.side),
        });
      });

      controls = new OrbitControls(camera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      controls.minDistance = 0.3;
      controls.maxDistance = 30;
      controls.autoRotate = livePrefsRef.current.autoRotate;
      controls.autoRotateSpeed = 1.8;

      const defaultPos = new THREE.Vector3(2.3, targetY + 1.1, 2.5);
      const defaultTarget = new THREE.Vector3(0, targetY, 0);
      camera.position.copy(defaultPos);
      controls.target.copy(defaultTarget);
      controls.update();
      controls.saveState();

      // Skeletal / keyframe animations.
      let activeAction: ThreeNS.AnimationAction | undefined;
      if (animationClips.length > 0) {
        mixer = new THREE.AnimationMixer(root);
        setClips(animationClips.map((c, index) => ({
          index,
          name: c.name || `Clip ${index + 1}`,
          duration: c.duration,
        })));
        activeAction = mixer.clipAction(animationClips[0]);
        activeAction.play();
      }

      const applyShading = (nextShading: ShadingMode, isDouble: boolean) => {
        if (normalMaterial) {
          normalMaterial.side = isDouble ? THREE.DoubleSide : THREE.FrontSide;
          normalMaterial.needsUpdate = true;
        }
        for (const [mesh, saved] of originalMaterials) {
          if (nextShading === "normals" && normalMaterial) {
            mesh.material = normalMaterial;
          } else {
            mesh.material = saved.material;
            const mats = Array.isArray(saved.material) ? saved.material : [saved.material];
            mats.forEach((m, idx) => {
              if ("wireframe" in m) {
                (m as ThreeNS.MeshStandardMaterial).wireframe = nextShading === "wireframe";
              }
              m.side = isDouble ? THREE.DoubleSide : (saved.sides[idx] ?? THREE.FrontSide);
              m.needsUpdate = true;
            });
          }
        }
      };

      let animPlaying = true;
      sceneApiRef.current = {
        setShading: applyShading,
        setGrid: visible => { helperGroup.visible = visible; },
        setAutoRotate: enabled => { if (controls) controls.autoRotate = enabled; },
        setBackground: dark => {
          if (scene) scene.background = new THREE.Color(dark ? 0x121418 : 0xeef1f6);
        },
        setAnimation: (clipIndex, isPlaying) => {
          animPlaying = isPlaying;
          if (!mixer || !animationClips[clipIndex]) return;
          const nextClip = animationClips[clipIndex];
          if (!activeAction || activeAction.getClip() !== nextClip) {
            activeAction?.stop();
            activeAction = mixer.clipAction(nextClip);
            activeAction.reset().play();
          }
          activeAction.paused = !isPlaying;
        },
        resetView: () => {
          camera.position.copy(defaultPos);
          controls?.target.copy(defaultTarget);
          controls?.update();
        },
      };

      applyShading(livePrefsRef.current.shading, livePrefsRef.current.doubleSide);
      setLoading(false);

      const handleResize = () => {
        if (!renderer || !container) return;
        const w = Math.max(container.clientWidth, 1);
        const h = Math.max(container.clientHeight, 1);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      };
      resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(container);

      const clock = new THREE.Clock();
      const renderLoop = () => {
        if (cancelled) return;
        rafId = requestAnimationFrame(renderLoop);
        const delta = Math.min(clock.getDelta(), 0.1);
        if (mixer && animPlaying) mixer.update(delta);
        controls?.update();
        renderer?.render(scene!, camera);
      };
      renderLoop();
    };

    void setup().catch(err => {
      if (cancelled || abort.signal.aborted) return;
      setLoading(false);
      setError(err instanceof Error ? err.message : "3D 模型解析失败");
    });

    return () => {
      cancelled = true;
      abort.abort();
      sceneApiRef.current = null;
      if (rafId) cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      mixer?.stopAllAction();
      controls?.dispose();
      const disposedTextures = new Set<ThreeNS.Texture>();
      if (scene) {
        scene.traverse(obj => {
          const mesh = obj as ThreeNS.Mesh;
          if ("geometry" in mesh && mesh.geometry) mesh.geometry.dispose();
          if ("material" in mesh && mesh.material) {
            const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            mats.forEach(m => disposeMaterial(m, disposedTextures));
          }
        });
      }
      for (const saved of originalMaterials.values()) {
        const mats = Array.isArray(saved.material) ? saved.material : [saved.material];
        mats.forEach(m => disposeMaterial(m, disposedTextures));
      }
      originalMaterials.clear();
      normalMaterial?.dispose();
      if (renderer) {
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
      }
    };
  }, [item.src, item.workspacePath, item.worktreeId, item.sessionId, ext]);

  useEffect(() => {
    sceneApiRef.current?.setShading(shading, doubleSide);
  }, [shading, doubleSide]);

  useEffect(() => {
    sceneApiRef.current?.setGrid(showGrid);
  }, [showGrid]);

  useEffect(() => {
    sceneApiRef.current?.setAutoRotate(autoRotate);
  }, [autoRotate]);

  useEffect(() => {
    sceneApiRef.current?.setBackground(scheme === "dark");
  }, [scheme]);

  useEffect(() => {
    sceneApiRef.current?.setAnimation(activeClip, playing);
  }, [activeClip, playing]);

  return (
    <div className="flow-viewer flow-model3d" data-mode={mode}>
      <div className="flow-viewer-toolbar">
        <div className="flow-viewer-group" role="group" aria-label="着色模式">
          {(["solid", "wireframe", "normals"] as const).map(m => (
            <button
              key={m}
              type="button"
              className="flow-viewer-btn"
              data-active={shading === m}
              onClick={() => setShading(m)}
            >
              {m === "solid" ? "实体" : m === "wireframe" ? "线框" : "法线"}
            </button>
          ))}
        </div>
        <span className="flow-viewer-sep" aria-hidden/>
        <button
          type="button"
          className="flow-viewer-btn"
          data-active={showGrid}
          title="显示或隐藏地面网格与坐标轴"
          onClick={() => setShowGrid(v => !v)}
        >
          <Grid3x3 size={13}/><span>网格</span>
        </button>
        <button
          type="button"
          className="flow-viewer-btn"
          data-active={doubleSide}
          title="切换双面材质渲染"
          onClick={() => setDoubleSide(v => !v)}
        >
          <Layers size={13}/><span>双面</span>
        </button>
        <button
          type="button"
          className="flow-viewer-btn"
          data-active={autoRotate}
          title="自动旋转模型"
          onClick={() => setAutoRotate(v => !v)}
        >
          <RotateCw size={13}/><span>旋转</span>
        </button>
        <button
          type="button"
          className="flow-viewer-btn"
          title="重置相机视角"
          onClick={() => sceneApiRef.current?.resetView()}
        >
          <RotateCcw size={13}/><span>重置</span>
        </button>

        {clips.length > 0 && (
          <>
            <span className="flow-viewer-sep" aria-hidden/>
            <div className="flow-viewer-anim">
              <button
                type="button"
                className="flow-viewer-btn"
                data-active={playing}
                title={playing ? "暂停骨骼动画" : "播放骨骼动画"}
                onClick={() => setPlaying(v => !v)}
              >
                {playing ? <Pause size={13}/> : <Play size={13}/>}
              </button>
              <select
                className="flow-viewer-select"
                aria-label="选择动画片段"
                value={activeClip}
                onChange={e => {
                  setActiveClip(Number(e.target.value));
                  setPlaying(true);
                }}
              >
                {clips.map(clip => (
                  <option key={clip.index} value={clip.index}>
                    {clip.name} ({clip.duration.toFixed(1)}s)
                  </option>
                ))}
              </select>
            </div>
          </>
        )}
      </div>

      <div className="flow-viewer-canvas-wrap">
        <div className="flow-viewer-canvas-host" ref={hostRef}/>
        {loading && (
          <div className="flow-viewer-status">
            <LoaderCircle size={18} className="animate-spin"/>
            <span>正在加载 {ext.toUpperCase() || "3D"} 模型…</span>
          </div>
        )}
        {error && (
          <div className="flow-viewer-status is-error" role="alert">
            <Box size={18}/>
            <span>{error}</span>
          </div>
        )}
        {stats && !error && (
          <div className="flow-model3d-hud" aria-label="模型统计信息">
            <span className="flow-viewer-badge">{(ext || "3D").toUpperCase()}</span>
            <span>顶点 {formatCount(stats.vertices)}</span>
            <span>三角面 {formatCount(stats.triangles)}</span>
            <span>网格 {stats.meshes}</span>
            <span>
              尺寸 {formatDim(stats.size[0])} × {formatDim(stats.size[1])} × {formatDim(stats.size[2])}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
