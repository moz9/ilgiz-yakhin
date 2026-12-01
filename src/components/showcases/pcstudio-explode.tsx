"use client";

import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import type { ShowcaseProps } from "./registry";
import { useGlassTabs } from "@/components/glass/glass-runtime";

/** The parts of the dark showcase build, in the order they leave the case, with the check each one passes. */
const PARTS = [
  { key: "gpu", angle: -25, reach: 0.34, name: "Видеокарта", model: "Sapphire Pulse RX 7800 XT", check: "Длина 280 мм — в корпус входит", ok: true },
  { key: "cooler", angle: 72, reach: 0.3, name: "Кулер", model: "Thermalright PA120 SE", check: "Высота 155 мм — под стеклом остаётся запас", ok: true },
  { key: "ram", angle: 28, reach: 0.34, name: "Память", model: "Kingston Fury Beast DDR5-6000, 2 × 16 ГБ", check: "DDR5 — тип совпадает с платой", ok: true },
  { key: "cpu", angle: 128, reach: 0.3, name: "Процессор", model: "AMD Ryzen 7 7800X3D", check: "Сокет AM5 — совпадает с платой", ok: true },
  { key: "ssd", angle: 2, reach: 0.38, name: "SSD", model: "Samsung 990 Pro 2 ТБ", check: "M.2 NVMe — слот на плате есть", ok: true },
  { key: "mb", angle: 158, reach: 0.36, name: "Материнская плата", model: "MSI MAG B650 Tomahawk WiFi", check: "ATX — форм-фактор корпуса подходит", ok: true },
  { key: "psu", angle: -150, reach: 0.22, name: "Блок питания", model: "Corsair RM850e", check: "Разъёмы питания видеокарты — нет данных", ok: false },
] as const;
/** How far a part also comes towards the viewer; the power supply lands on the free desk in front of the case. */
const TOWARD = { psu: 0.38, mb: 0.2 } as const;
/** The case itself: not a compatibility check, but it gets a card too, and says why its walls turn clear. */
const CASE = { key: "case", name: "Корпус", model: "Fractal North", check: "Стенки показаны прозрачными, чтобы было видно сборку", ok: true } as const;
const CHAPTERS = ["Рабочее место", "Компьютер", "Детали"] as const;
const smooth = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

type Label = { key: string; x: number; y: number; on: number; side: "left" | "right" };

/**
 * PCStudio, act one: the dark showcase workplace from the product, in three.js. Scrolling
 * moves the camera from the desk to the computer, clears the side panel and takes the build
 * apart part by part; each part carries the compatibility check it passes. Dragging turns it.
 * The geometry is the product's own (parametric models, meshopt-compressed GLB).
 */
export default function PcstudioExplode({ mode }: ShowcaseProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [labels, setLabels] = useState<Label[]>([]);
  // Without motion the build is shown taken apart straight away.
  const [chapter, setChapter] = useState(() => (matchMedia("(prefers-reduced-motion: reduce)").matches ? 2 : 0));
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  useEffect(() => {
    const host = stageRef.current, sc = scroller.current;
    if (!host || !sc) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let renderer: THREE.WebGLRenderer;
    try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); } catch { queueMicrotask(() => setState("failed")); return; }
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    host.prepend(renderer.domElement);
    const scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(-2, 4, 3);
    scene.add(key, new THREE.AmbientLight(0x8090b0, 0.35));
    const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 50);
    // The desk turns around a pivot that slides from the room's centre to the computer as the
    // camera closes in, so the computer stays in frame however far it is turned.
    const turntable = new THREE.Group(), content = new THREE.Group();
    turntable.add(content);
    scene.add(turntable);

    // A soft floor shadow under the desk, drawn as a radial gradient.
    const shadowCanvas = document.createElement("canvas");
    shadowCanvas.width = shadowCanvas.height = 128;
    const g = shadowCanvas.getContext("2d")!;
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 64);
    grad.addColorStop(0, "rgba(0,0,0,0.55)"); grad.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(2.6, 1.6), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(shadowCanvas), transparent: true, depthWrite: false }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = 0.002;
    content.add(floor);

    type Part = { key: string; node: THREE.Object3D; home: THREE.Vector3; angle: number; reach: number; lag: number; half: number };
    let parts: Part[] = [];
    // Where each part ends up. Each part keeps its direction from PARTS but flies only as far as
    // it takes to clear, as seen in the final close-up, the case and the parts already placed
    // (and to not touch them in 3D), never going below the desk top. Solved once per screen shape
    // on the real scene, posed as the finished close-up, so the result matches what is drawn.
    // Offsets are world vectors for the starting turn of the desk.
    const layouts = new Map<string, Map<string, THREE.Vector3>>();
    const layoutFor = (portrait: boolean) => {
      const cacheKey = `${portrait}:${camera.aspect.toFixed(2)}`;
      const ready = layouts.get(cacheKey);
      if (ready || !caseObj) return ready ?? new Map<string, THREE.Vector3>();
      const saved = { rot: turntable.rotation.y, pos: turntable.position.clone(), content: content.position.clone(), nodes: parts.map((p) => p.node.position.clone()) };
      turntable.rotation.y = START_YAW;
      turntable.position.set(focus.x, 0, focus.z);
      content.position.copy(turntable.position).negate();
      parts.forEach((p) => p.node.position.copy(p.home));
      turntable.updateMatrixWorld(true);
      const shot = camera.clone();
      shot.position.copy(focus).add(new THREE.Vector3(portrait ? 1.9 : 1.35, 0.4, portrait ? 2.4 : 1.6));
      shot.lookAt(focus);
      shot.updateMatrixWorld(true);
      shot.updateProjectionMatrix();
      const screenRect = (box: THREE.Box3) => {
        const rect = new THREE.Box2();
        for (let c = 0; c < 8; c++) {
          const v = new THREE.Vector3(c & 1 ? box.max.x : box.min.x, c & 2 ? box.max.y : box.min.y, c & 4 ? box.max.z : box.min.z).project(shot);
          rect.expandByPoint(new THREE.Vector2(v.x, v.y));
        }
        return rect;
      };
      const Yaxis = new THREE.Vector3(0, 1, 0);
      const view = new THREE.Vector3(portrait ? 1.9 : 1.35, 0.4, portrait ? 2.4 : 1.6).negate().normalize();
      const r = new THREE.Vector3().crossVectors(view, Yaxis).normalize();
      const u = new THREE.Vector3().crossVectors(r, view).normalize();
      const t = view.clone().negate();
      const wideK = portrait ? 0.62 : 1, tallK = portrait ? 1.25 : 0.85, margin = 0.018, pad = 0.025;
      // A part's card sits beside it, on the side it flew to (see the labels below): its screen
      // footprint counts as part of the part. Sizes in CSS px of the stage, turned into NDC.
      const stageW = Math.max(1, host.clientWidth), stageH = Math.max(1, host.clientHeight);
      const withCard = (rect: THREE.Box2, homeX: number) => {
        const cx = (rect.min.x + rect.max.x) / 2, cy = (rect.min.y + rect.max.y) / 2;
        const gap = 46 / stageW * 2, w = 250 / stageW * 2, h = 96 / stageH * 2;
        const left = cx < homeX - 0.02;
        const card = new THREE.Box2(new THREE.Vector2(left ? cx - gap - w : cx + gap, cy - h / 2), new THREE.Vector2(left ? cx - gap : cx + gap + w, cy + h / 2));
        return rect.clone().union(card);
      };
      const caseBox = new THREE.Box3().setFromObject(caseObj);
      const placed = [caseBox.clone().expandByScalar(margin)];
      const placedRects = [screenRect(caseBox).expandByScalar(pad)];
      // Things standing on the desk top (monitor, keyboard, mouse) are kept clear as well; the desk
      // itself and anything reaching below its top are not obstacles.
      const deskRoot = computer?.parent;
      deskRoot?.children.forEach((child) => {
        if (child === computer) return;
        const box = new THREE.Box3().setFromObject(child);
        if (box.isEmpty() || box.min.y < floorY - 0.03 || box.max.y > floorY + 0.8) return;
        placed.push(box.clone().expandByScalar(margin));
        placedRects.push(screenRect(box).expandByScalar(pad * 0.5));
      });
      const out = new Map<string, THREE.Vector3>();
      for (const part of parts) {
        const parent = part.node.parent!;
        const homeWorld = parent.localToWorld(part.home.clone());
        const homeX = homeWorld.clone().project(shot).x;
        // The second memory stick sits right behind the first: it only has to clear it in 3D.
        const own = part.key === "ram2";
        let off = new THREE.Vector3(), box = new THREE.Box3(), rect = new THREE.Box2();
        const place = () => { part.node.position.copy(parent.worldToLocal(homeWorld.clone().add(off))); part.node.updateMatrixWorld(true); box = new THREE.Box3().setFromObject(part.node); };
        // Score of a spot: how much it overlaps on screen and whether it touches anything in 3D.
        // The part must also stay inside the frame. The first spot with nothing in the way wins;
        // when there is none, the least crowded one inside the frame.
        const area = (q: THREE.Box2) => Math.max(0, q.max.x - q.min.x) * Math.max(0, q.max.y - q.min.y);
        // Inside the frame and clear of the header (title, chapter tabs) and the score line.
        const frame = new THREE.Box2(new THREE.Vector2(-0.96, -0.84), new THREE.Vector2(0.96, 0.74));
        let best: { score: number; off: THREE.Vector3; box: THREE.Box3; rect: THREE.Box2 } | null = null;
        const forward = TOWARD[part.key as keyof typeof TOWARD] ?? 0.12;
        // If the part's own direction has no room inside the frame, neighbouring directions are tried.
        for (const turn of [0, 20, -20, 40, -40, 60, -60]) {
          const a = part.angle + turn * Math.PI / 180;
          const dir = r.clone().multiplyScalar(Math.cos(a) * wideK).addScaledVector(u, Math.sin(a) * tallK);
          let inFrame = false;
          for (let reach = part.reach; reach < part.reach + 1.2; reach += 0.012) {
            off = dir.clone().multiplyScalar(reach).addScaledVector(t, forward);
            place();
            if (box.min.y < floorY + 0.006) { off.y += floorY + 0.006 - box.min.y; place(); }
            rect = own ? screenRect(box) : withCard(screenRect(box), homeX);
            if (!frame.containsBox(rect)) { if (inFrame) break; continue; }
            inFrame = true;
            const hits3d = placed.some((b) => b.intersectsBox(box)) ? 1 : 0;
            const overlap = own ? 0 : placedRects.reduce((s, q) => s + area(q.clone().intersect(rect)), 0);
            // A turned direction costs a little, so the part's own one wins when both are clear.
            const score = hits3d * 10 + overlap + Math.abs(turn) * 1e-4;
            if (!best || score < best.score - 1e-6) best = { score, off: off.clone(), box: box.clone(), rect: rect.clone() };
            if (hits3d === 0 && overlap === 0) break;
          }
          if (best && best.score < 0.01) break;
        }
        if (best) ({ off, box, rect } = best);
        placed.push(box.clone().expandByScalar(margin));
        if (!own) placedRects.push(rect.clone().expandByScalar(pad));
        out.set(part.key, off);
      }
      turntable.rotation.y = saved.rot;
      turntable.position.copy(saved.pos);
      content.position.copy(saved.content);
      parts.forEach((p, i) => p.node.position.copy(saved.nodes[i]));
      turntable.updateMatrixWorld(true);
      layouts.set(cacheKey, out);
      return out;
    };
    let caseMaterials: THREE.Material[] = [];
    let computer: THREE.Object3D | null = null;
    const focus = new THREE.Vector3(0.54, 0.95, -0.07);
    let disposed = false;
    // The desk top under the case: no part may sink below it, whichever way the camera looks.
    let floorY = -Infinity;
    let caseObj: THREE.Object3D | null = null;

    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    loader.load("/cases/pcstudio-desk.glb", (gltf) => {
      if (disposed) return;
      const root = gltf.scene;
      // Measured before it joins the turning group: every box below is in the desk's own frame.
      root.updateMatrixWorld(true);
      computer = root.getObjectByName("computer") ?? null;
      // GLTFLoader strips ":" from node names: "case:showcase-case" arrives as "caseshowcase-case".
      const named = (key: string) => computer?.children.find((n) => n.name.startsWith(`${key}showcase`));
      const caseNode = named("case");
      caseObj = caseNode ?? null;
      const caseBox = caseNode ? new THREE.Box3().setFromObject(caseNode) : new THREE.Box3();
      const caseCenter = caseBox.getCenter(new THREE.Vector3());
      focus.copy(caseCenter);
      floorY = caseBox.min.y;
      content.add(root);
      // The case keeps its frame but its panels become glass, so the parts read through it.
      caseNode?.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.material = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((m) => { const c = m.clone(); c.transparent = true; caseMaterials.push(c); return c; })[0];
      });
      // Each part bursts out along its own screen direction (see PARTS); the second memory stick trails the first.
      parts = PARTS.map((p) => {
        const node = named(p.key);
        return node ? { key: p.key, node, home: node.position.clone(), angle: p.angle * Math.PI / 180, reach: p.reach, lag: 0, half: node.getWorldPosition(new THREE.Vector3()).y - new THREE.Box3().setFromObject(node).min.y } : null;
      }).filter(Boolean) as Part[];
      const ram2 = computer?.children.find((n) => n.name === "ramshowcase-ram1");
      if (ram2) parts.push({ key: "ram2", node: ram2, home: ram2.position.clone(), angle: 28 * Math.PI / 180, reach: 0.4, lag: 0, half: 0.07 });
      setState("ready");
    }, undefined, () => setState("failed"));

    // Scroll progress inside the demo's own scroller drives everything.
    let progress = 0;
    const onScroll = () => {
      const max = sc.scrollHeight - sc.clientHeight;
      progress = max > 0 ? sc.scrollTop / max : 0;
      setChapter(progress < 0.22 ? 0 : progress < 0.42 ? 1 : 2);
    };
    sc.addEventListener("scroll", onScroll, { passive: true });
    if (reduced) progress = 1;

    // Drag turns the turntable with inertia.
    const START_YAW = -0.35;
    const spin = { yaw: START_YAW, v: 0, dragging: false, x: 0 };
    const down = (e: PointerEvent) => { spin.dragging = true; spin.x = e.clientX; host.setPointerCapture(e.pointerId); };
    const move = (e: PointerEvent) => { if (!spin.dragging) return; spin.v = (e.clientX - spin.x) * 0.006; spin.yaw += spin.v; spin.x = e.clientX; };
    const up = () => { spin.dragging = false; };
    host.addEventListener("pointerdown", down);
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerup", up);

    const resize = () => {
      const w = host.clientWidth, h = host.clientHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    resize();

    const wide = { pos: new THREE.Vector3(2.4, 2.1, 2.9), look: new THREE.Vector3(0.1, 0.7, 0) };
    const tmp = new THREE.Vector3(), look = new THREE.Vector3(), pos = new THREE.Vector3(), right = new THREE.Vector3(), upward = new THREE.Vector3(), toward = new THREE.Vector3(), Y = new THREE.Vector3(0, 1, 0);
    let shown = 0;
    let frame = 0, visible = true, lastLabels = "";
    const loop = () => {
      shown += (progress - shown) * (reduced ? 1 : 0.12);
      const p = shown;
      if (!spin.dragging) { spin.v *= 0.94; spin.yaw += spin.v; }
      turntable.rotation.y = spin.yaw + (reduced ? 0 : Math.sin(performance.now() / 6000) * 0.05);
      const pivotK = smooth(0.08, 0.38, p);
      turntable.position.set(focus.x * pivotK, 0, focus.z * pivotK);
      content.position.copy(turntable.position).negate();
      turntable.updateMatrixWorld(true);
      // Camera: from the desk to the computer.
      const zoom = smooth(0.08, 0.38, p);
      const portrait = camera.aspect < 0.9;
      const close = { pos: focus.clone().add(new THREE.Vector3(portrait ? 1.9 : 1.35, 0.4, portrait ? 2.4 : 1.6)), look: focus.clone() };
      pos.lerpVectors(wide.pos, close.pos, zoom);
      look.lerpVectors(wide.look, close.look, zoom);
      camera.position.copy(pos);
      camera.lookAt(look);
      // The side panels clear, then the parts leave one by one.
      const glass = smooth(0.3, 0.44, p);
      caseMaterials.forEach((m) => { m.opacity = 1 - glass * 0.86; m.depthWrite = glass < 0.5; });
      // The fan is laid out in the screen plane of the starting close-up and then belongs to the
      // desk: the directions live in the turntable's frame, so turning the desk turns the whole
      // exploded build with it instead of letting the parts drift across the table.
      const view = new THREE.Vector3(portrait ? 1.9 : 1.35, 0.4, portrait ? 2.4 : 1.6).negate().normalize();
      right.crossVectors(view, Y).normalize();
      upward.crossVectors(right, view).normalize();
      toward.copy(view).negate();
      for (const v of [right, upward, toward]) v.applyAxisAngle(Y, turntable.rotation.y - START_YAW);
      const labelsNow: Label[] = [];
      // The case card sits at the top front corner of the case once its walls have cleared.
      if (caseObj && glass > 0.05) {
        const box = new THREE.Box3().setFromObject(caseObj);
        const corners = [0, 1, 2, 3].map((c) => new THREE.Vector3(c & 1 ? box.max.x : box.min.x, box.max.y, c & 2 ? box.max.z : box.min.z).project(camera));
        const top = corners.reduce((a, b) => (b.y > a.y ? b : a));
        const center = box.getCenter(new THREE.Vector3()).project(camera);
        labelsNow.push({ key: "case", x: (top.x * 0.5 + 0.5) * 100, y: (-top.y * 0.5 + 0.5) * 100, on: glass, side: top.x < center.x ? "left" : "right" });
      }
      // Solved before the parts move this frame (it poses the scene briefly, then restores it).
      const layout = layoutFor(portrait);
      parts.forEach((part, i) => {
        const index = part.key === "ram2" ? PARTS.findIndex((x) => x.key === "ram") : i;
        const k = smooth(0.42 + index * 0.075, 0.56 + index * 0.075, p);
        const parent = part.node.parent!;
        const homeWorld = parent.localToWorld(part.home.clone());
        // The solved offset turns with the desk; the part travels there in a line, so it never
        // dips below the desk top on the way either.
        const end = layout.get(part.key);
        if (end) homeWorld.addScaledVector(end.clone().applyAxisAngle(Y, turntable.rotation.y - START_YAW), k);
        part.node.position.copy(parent.worldToLocal(homeWorld));
        if (part.key === "ram2" || k < 0.05) return;
        new THREE.Box3().setFromObject(part.node).getCenter(tmp);
        tmp.project(camera);
        // The card goes on the side the part flew to, as seen right now.
        const from = parent.localToWorld(part.home.clone()).project(camera);
        labelsNow.push({ key: part.key, x: (tmp.x * 0.5 + 0.5) * 100, y: (-tmp.y * 0.5 + 0.5) * 100, on: k, side: tmp.x < from.x - 0.02 ? "left" : "right" });
      });
      const signature = labelsNow.map((l) => `${l.key}${l.x.toFixed(1)}${l.y.toFixed(1)}${l.on.toFixed(2)}`).join();
      if (signature !== lastLabels) { lastLabels = signature; setLabels(labelsNow); }
      renderer.render(scene, camera);
      frame = visible ? requestAnimationFrame(loop) : 0;
    };
    const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible && !frame) frame = requestAnimationFrame(loop); });
    io.observe(host);
    frame = requestAnimationFrame(loop);

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      io.disconnect(); ro.disconnect();
      sc.removeEventListener("scroll", onScroll);
      host.removeEventListener("pointerdown", down);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerup", up);
      scene.traverse((o) => { const m = o as THREE.Mesh; m.geometry?.dispose(); (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => (x as THREE.Material | undefined)?.dispose?.()); });
      pmrem.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      caseMaterials = [];
    };
  }, []);

  const jump = (i: number) => {
    const sc = scroller.current;
    if (!sc) return;
    const max = sc.scrollHeight - sc.clientHeight;
    sc.scrollTo({ top: max * [0, 0.38, 1][i], behavior: "smooth" });
  };
  const chapterTabs = useRef<HTMLDivElement>(null);
  useGlassTabs(chapterTabs, chapter, jump);
  const passed = labels.filter((l) => l.on > 0.6 && PARTS.find((p) => p.key === l.key)?.ok).length;
  const partLabels = labels.filter((l) => l.key !== "case");

  return <div className={`px px-${mode}`} ref={scroller} tabIndex={0} aria-label="Сборка PCStudio: листайте внутри блока, чтобы разобрать компьютер">
    <div className="px-track">
      <div className="px-stage" ref={stageRef}>
        {state === "loading" && <p className="px-state">Загружаю 3D-сцену…</p>}
        {state === "failed" && <p className="px-state">3D не загрузилось — браузер не дал WebGL.</p>}
        <header className="px-head">
          <p>PCStudio · тёмная сборка</p>
          <div className="px-chapters" data-lg="surface">
            <div className="px-tabs" ref={chapterTabs} role="tablist" aria-label="Перейти">
              {CHAPTERS.map((c, i) => <button key={c} type="button" role="tab" aria-selected={chapter === i} tabIndex={chapter === i ? 0 : -1}>{c}</button>)}
            </div>
          </div>
        </header>
        <div className="px-labels" aria-live="polite">
          {labels.map((l) => {
            const part = l.key === "case" ? CASE : PARTS.find((p) => p.key === l.key)!;
            return <div key={l.key} className="px-label" data-ok={part.ok || undefined} data-info={l.key === "case" || undefined} data-side={l.side} style={{ left: `${l.x}%`, top: `${l.y}%`, opacity: Math.min(1, l.on * 1.6), transform: `translate(${l.side === "left" ? "calc(-100% - 46px)" : "46px"}, -50%) scale(${0.9 + l.on * 0.1})` }}>
              <b>{part.name}</b><span>{part.model}</span><small>{l.key === "case" ? "" : part.ok ? "✓ " : "? "}{part.check}</small>
            </div>;
          })}
        </div>
        {/* On a narrow stage the checks gather in one list instead of cards beside the parts. */}
        <ul className="px-list" aria-hidden="true">
          {[CASE, ...PARTS].filter((part) => labels.some((l) => l.key === part.key && l.on > 0.6)).map((part) => <li key={part.key} data-ok={(part.ok && part.key !== "case") || undefined}><b>{part.name}</b> {part.check}</li>)}
        </ul>
        <footer className="px-foot">
          <p className="px-score"><b>{passed}</b> из 7 проверок совместимости пройдено{partLabels.length === 7 && partLabels.every((l) => l.on > 0.6) ? " · 1 без данных · конфликтов нет" : ""}</p>
          <p className="px-hint">{chapter < 2 ? "Листайте внутри блока ↓ · тяните, чтобы повернуть" : "Тяните, чтобы повернуть · листайте вверх, чтобы собрать"}</p>
        </footer>
      </div>
    </div>
  </div>;
}
