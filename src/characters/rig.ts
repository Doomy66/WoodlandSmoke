import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { clone as cloneSkinned } from "three/examples/jsm/utils/SkeletonUtils.js";

/**
 * A Quaternius character (CC0, Universal Base Characters) animated with clips
 * from the Universal Animation Library, the way Sworn Steel does it: clips are
 * sampled bone by bone into a pose buffer, layered with body masks, faded from
 * a snapshot on a change of gait, and then finished by hand with two-bone IK.
 * Clothes are offset copies of the body's own surface, so they share its skin
 * weights and bend exactly with it.
 */

// ------------------------------------------------------------------ loading

interface Track { bi: number; q: boolean; interp: THREE.Interpolant }
export interface Clip { dur: number; tracks: Track[] }

/** Rest-pose heights the clothes are cut to, metres above the soles. */
export interface Landmarks { ankle: number; knee: number; bootTop: number; pelvis: number; belt: number; spine3: number; neck: number; head: number }

export interface BodyTemplate {
  scene: THREE.Object3D;
  body: THREE.SkinnedMesh;
  bones: string[];
  BI: Record<string, number>;
  /** Each bone's rest matrix in the body's space. */
  bind: THREE.Matrix4[];
  /** Index of the bone with most weight on each vertex. */
  dom: Int16Array;
  headC: THREE.Vector3;
  lm: Landmarks;
}

interface Assets {
  T: BodyTemplate;
  hair: THREE.Object3D;
  beard: THREE.Object3D;
  clips: Record<string, Clip>;
  /** Pelvis height in the animation library's own rig. */
  ualPelvisY: number;
}

let assets: Assets | null = null;

export async function loadWoodsman(): Promise<void> {
  const loader = new GLTFLoader();
  const url = (f: string) => `${import.meta.env.BASE_URL}models/woodsman/${f}.glb`;
  const [body, hair, beard, anims] = await Promise.all(["body", "hair", "beard", "anims"].map((f) => loader.loadAsync(url(f))));
  const T = prepBody(body!.scene);
  anims!.scene.updateMatrixWorld(true);
  const pelvis = anims!.scene.getObjectByName("pelvis");
  if (!pelvis) throw new Error("animation rig has no pelvis");
  const clips: Record<string, Clip> = {};
  for (const c of anims!.animations) {
    const tracks: Track[] = [];
    for (const t of c.tracks) {
      const [n, prop] = t.name.split(".");
      const bi = T.BI[n!];
      if (bi === undefined || (prop === "position" && n !== "pelvis")) continue;
      // createInterpolant is public in three but missing from its types.
      const interp = (t as unknown as { createInterpolant(): THREE.Interpolant }).createInterpolant();
      tracks.push({ bi, q: prop === "quaternion", interp });
    }
    clips[c.name] = { dur: c.duration, tracks };
  }
  assets = { T, hair: hair!.scene, beard: beard!.scene, clips, ualPelvisY: pelvis.getWorldPosition(new THREE.Vector3()).y };
}

function need(): Assets {
  if (!assets) throw new Error("woodsman assets not loaded");
  return assets;
}

function prepBody(scene: THREE.Object3D): BodyTemplate {
  scene.updateMatrixWorld(true);
  const meshes: THREE.SkinnedMesh[] = [];
  scene.traverse((o) => { if ((o as THREE.SkinnedMesh).isSkinnedMesh) meshes.push(o as THREE.SkinnedMesh); });
  const body = meshes.reduce((a, b) => (a.geometry.attributes.position!.count > b.geometry.attributes.position!.count ? a : b));
  const sk = body.skeleton;
  const bones = sk.bones.map((b) => b.name);
  const BI: Record<string, number> = {};
  bones.forEach((n, i) => { BI[n] = i; });
  const bind = sk.boneInverses.map((m) => m.clone().invert());
  const bp = (n: string) => new THREE.Vector3().setFromMatrixPosition(bind[BI[n]!]!);
  const g = body.geometry;
  const P = g.attributes.position!, SI = g.attributes.skinIndex!, SW = g.attributes.skinWeight!;
  const dom = new Int16Array(P.count);
  const head = BI.Head!;
  const hb = new THREE.Box3(), v = new THREE.Vector3();
  for (let i = 0; i < P.count; i++) {
    let best = 0, bw = -1, hw = 0;
    for (let k = 0; k < 4; k++) {
      const b = SI.getComponent(i, k), w = SW.getComponent(i, k);
      if (w > bw) { bw = w; best = b; }
      if (b === head) hw += w;
    }
    dom[i] = best;
    if (hw > 0.6) hb.expandByPoint(v.fromBufferAttribute(P, i));
  }
  const headC = hb.getCenter(new THREE.Vector3());
  headC.y = hb.min.y + (hb.max.y - hb.min.y) * 0.52;
  const yA = (bp("foot_l").y + bp("foot_r").y) / 2, yK = (bp("calf_l").y + bp("calf_r").y) / 2;
  const lm: Landmarks = {
    ankle: yA, knee: yK, bootTop: yA + 0.62 * (yK - yA),
    pelvis: bp("pelvis").y, belt: bp("pelvis").y + 0.075,
    spine3: bp("spine_03").y, neck: bp("neck_01").y, head: headC.y,
  };
  return { scene, body, bones, BI, bind, dom, headC, lm };
}

// ------------------------------------------------------------------ clothes

export type ShellKind = "trousers" | "tunic" | "jerkin" | "boots" | "belt" | "bracer" | "glove";
const shells = new Map<ShellKind, THREE.BufferGeometry>();

/** A horizontal slice through the torso at height y: its centre, half-widths, front and back. */
export function torsoSection(T: BodyTemplate, y: number): { cx: number; cz: number; rx: number; rz: number; zf: number; zb: number } {
  const P = T.body.geometry.attributes.position!, v = new THREE.Vector3();
  let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
  for (let i = 0; i < P.count; i++) {
    v.fromBufferAttribute(P, i);
    if (Math.abs(v.y - y) > 0.012) continue;
    if (!/^(pelvis|spine_0[123])$/.test(T.bones[T.dom[i]!]!)) continue;
    x0 = Math.min(x0, v.x); x1 = Math.max(x1, v.x);
    z0 = Math.min(z0, v.z); z1 = Math.max(z1, v.z);
  }
  return { cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, rx: (x1 - x0) / 2, rz: (z1 - z0) / 2, zf: z1, zb: z0 };
}

/**
 * A garment as an offset copy of part of the body's surface. Vertices are
 * chosen by the bone that drives them and by height; the copy is pushed out
 * along the normals by the garment's thickness and keeps the body's skin
 * weights. Its open edge gets a thin wall so it reads as having thickness.
 */
export function shellGeo(kind: ShellKind): THREE.BufferGeometry {
  const done = shells.get(kind);
  if (done) return done;
  const T = need().T;
  const g = T.body.geometry, P = g.attributes.position!, N = g.attributes.normal!, SI = g.attributes.skinIndex!, SW = g.attributes.skinWeight!;
  const n = P.count, B = T.bones, L = T.lm;
  const bp = (name: string) => new THREE.Vector3().setFromMatrixPosition(T.bind[T.BI[name]!]!);
  const v3 = new THREE.Vector3();
  /** Where a vertex lies along a forearm, 0 at the elbow and 1 at the wrist. */
  const along = (side: "l" | "r") => {
    const a = bp(`lowerarm_${side}`), b = bp(`hand_${side}`), ab = b.clone().sub(a);
    return ((v3.x - a.x) * ab.x + (v3.y - a.y) * ab.y + (v3.z - a.z) * ab.z) / ab.lengthSq();
  };
  let t = 0.01;
  /** Smoothing passes: garments drape over the muscles rather than showing every one. */
  let relax = 0;
  const pick = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    v3.fromBufferAttribute(P, i);
    const d = B[T.dom[i]!]!, y = v3.y;
    const side = d.endsWith("_l") ? "l" : "r";
    let ok = false;
    switch (kind) {
      case "trousers":
        ok = /^(pelvis|thigh_[lr]|calf_[lr]|foot_[lr]|ball_[lr])$/.test(d) && y < L.belt + 0.04;
        t = 0.013;
        relax = 10;
        break;
      case "tunic":
        // Up to a collar round the base of the neck.
        ok = (/^(spine_0[123]|clavicle_[lr]|upperarm_[lr])$/.test(d) && y < L.neck + 0.05) ||
          (/^lowerarm_[lr]$/.test(d) && along(side) < 0.9) ||
          (d === "neck_01" && y < L.neck + 0.025) ||
          (d === "pelvis" && y > L.belt - 0.13);
        t = 0.018;
        relax = 10;
        break;
      case "jerkin":
        ok = /^(spine_0[123]|clavicle_[lr]|pelvis)$/.test(d) && y > L.belt - 0.02 && y < L.neck - 0.01;
        t = 0.032;
        relax = 16;
        break;
      case "boots":
        ok = /^(calf_[lr]|foot_[lr]|ball_[lr])$/.test(d) && y < L.bootTop;
        t = 0.022;
        relax = 4;
        break;
      case "belt":
        ok = /^(pelvis|spine_01|spine_02)$/.test(d) && Math.abs(y - L.belt) < 0.026;
        t = 0.034;
        break;
      case "bracer":
        ok = d === "lowerarm_l" && along("l") > 0.3 && along("l") < 0.9;
        t = 0.024;
        break;
      case "glove":
        ok = /_r$/.test(d) && (/^hand_r$/.test(d) || /^(index|middle|ring|thumb)_0[12]_r$/.test(d) || (d === "lowerarm_r" && along("r") > 0.9));
        t = 0.004;
        break;
    }
    pick[i] = ok ? 1 : 0;
  }
  const I = g.index!.array, tris: number[] = [];
  for (let i = 0; i < I.length; i += 3) if (pick[I[i]!] && pick[I[i + 1]!] && pick[I[i + 2]!]) tris.push(I[i]!, I[i + 1]!, I[i + 2]!);
  // Weld split vertices (UV seams) so the open rim can be found.
  const key = (v: number) => `${Math.round(P.getX(v) * 1e4)},${Math.round(P.getY(v) * 1e4)},${Math.round(P.getZ(v) * 1e4)}`;
  const welded = new Map<string, number>();
  const wof = (v: number) => { const k = key(v); let w = welded.get(k); if (w === undefined) { w = v; welded.set(k, v); } return w; };
  const edges = new Map<string, [number, number, number]>();
  for (let i = 0; i < tris.length; i += 3) {
    for (let e = 0; e < 3; e++) {
      const va = tris[i + e]!, vb = tris[i + ((e + 1) % 3)]!, a = wof(va), b = wof(vb);
      const k = a < b ? `${a}_${b}` : `${b}_${a}`;
      const c = edges.get(k);
      edges.set(k, c ? [c[0] + 1, c[1], c[2]] : [1, va, vb]);
    }
  }
  const pos: number[] = [], nor: number[] = [], si: number[] = [], sw: number[] = [], idx: number[] = [];
  const remap = new Map<number, number>();
  const add = (v: number, off: number) => {
    v3.fromBufferAttribute(P, v);
    const nx = N.getX(v), ny = N.getY(v), nz = N.getZ(v);
    pos.push(v3.x + nx * off, v3.y + ny * off, v3.z + nz * off);
    nor.push(nx, ny, nz);
    for (let k = 0; k < 4; k++) { si.push(SI.getComponent(v, k)); sw.push(SW.getComponent(v, k)); }
    return pos.length / 3 - 1;
  };
  const outer = (v: number) => { let k = remap.get(v); if (k === undefined) { k = add(v, t); remap.set(v, k); } return k; };
  for (const v of tris) idx.push(outer(v));
  if (relax > 0) relaxShell(tris, remap, edges, wof, pos, nor, relax);
  for (const [, c] of edges) {
    if (c[0] !== 1) continue;
    const A = outer(c[1]), Bo = outer(c[2]), ai = add(c[1], 0.001), bi = add(c[2], 0.001);
    idx.push(A, ai, Bo, Bo, ai, bi);
  }
  const o = new THREE.BufferGeometry();
  o.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  o.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
  o.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(si, 4));
  o.setAttribute("skinWeight", new THREE.Float32BufferAttribute(sw, 4));
  o.setIndex(idx);
  shells.set(kind, o);
  return o;
}

/**
 * Taubin smoothing of a shell's outer surface (shrink, then swell back), over
 * welded vertices so seams stay closed. The open rim is held where it is so
 * its wall still meets the body. Normals are rebuilt from the smoothed faces.
 */
function relaxShell(
  tris: number[], remap: Map<number, number>, edges: Map<string, [number, number, number]>,
  wof: (v: number) => number, pos: number[], nor: number[], passes: number,
): void {
  const groups = new Map<number, number[]>();
  for (const [v, k] of remap) {
    const w = wof(v);
    let a = groups.get(w);
    if (!a) groups.set(w, (a = []));
    a.push(k);
  }
  const nb = new Map<number, Set<number>>();
  const link = (a: number, b: number) => { let s = nb.get(a); if (!s) nb.set(a, (s = new Set())); s.add(b); };
  for (let i = 0; i < tris.length; i += 3) {
    for (let e = 0; e < 3; e++) {
      const a = wof(tris[i + e]!), b = wof(tris[i + ((e + 1) % 3)]!);
      link(a, b);
      link(b, a);
    }
  }
  const rim = new Set<number>();
  for (const [, c] of edges) if (c[0] === 1) { rim.add(wof(c[1])); rim.add(wof(c[2])); }
  const at = new Map<number, THREE.Vector3>();
  for (const [w, ks] of groups) at.set(w, new THREE.Vector3(pos[ks[0]! * 3], pos[ks[0]! * 3 + 1], pos[ks[0]! * 3 + 2]));
  const avg = new THREE.Vector3();
  for (let pass = 0; pass < passes; pass++) {
    for (const lambda of [0.55, -0.58]) {
      const next = new Map<number, THREE.Vector3>();
      for (const [w, p] of at) {
        const ns = nb.get(w);
        if (rim.has(w) || !ns || ns.size === 0) { next.set(w, p); continue; }
        avg.set(0, 0, 0);
        for (const o of ns) avg.add(at.get(o)!);
        avg.divideScalar(ns.size);
        next.set(w, p.clone().addScaledVector(avg.sub(p), lambda));
      }
      for (const [w, p] of next) at.set(w, p);
    }
  }
  const normal = new Map<number, THREE.Vector3>();
  const e1 = new THREE.Vector3(), e2 = new THREE.Vector3();
  for (let i = 0; i < tris.length; i += 3) {
    const a = at.get(wof(tris[i]!))!, b = at.get(wof(tris[i + 1]!))!, c = at.get(wof(tris[i + 2]!))!;
    const fn = e1.subVectors(b, a).cross(e2.subVectors(c, a));
    for (let e = 0; e < 3; e++) {
      const w = wof(tris[i + e]!);
      let nn = normal.get(w);
      if (!nn) normal.set(w, (nn = new THREE.Vector3()));
      nn.add(fn);
    }
  }
  for (const [w, ks] of groups) {
    const p = at.get(w)!, nn = normal.get(w)?.normalize();
    for (const k of ks) {
      pos[k * 3] = p.x; pos[k * 3 + 1] = p.y; pos[k * 3 + 2] = p.z;
      if (nn) { nor[k * 3] = nn.x; nor[k * 3 + 1] = nn.y; nor[k * 3 + 2] = nn.z; }
    }
  }
}

// ------------------------------------------------------------------ poses

/** Bone rotations being blended this frame, with how much weight each has had so far. */
class PoseBuf {
  readonly q: Float32Array;
  readonly w: Float32Array;
  readonly p = new Float32Array(3);
  pw = 0;
  constructor(n: number) {
    this.q = new Float32Array(n * 4);
    this.w = new Float32Array(n);
  }
  reset(): void { this.w.fill(0); this.pw = 0; }
}

export type Mask = Float32Array;
const qa = new THREE.Quaternion(), qb = new THREE.Quaternion();
const FINGER = /^(index|middle|ring|pinky|thumb)_/;
const smooth = (t: number) => t * t * (3 - 2 * t);

/** One character, cloned from the template with its own skeleton. */
export class Rig {
  readonly model: THREE.Object3D;
  readonly body: THREE.SkinnedMesh;
  readonly bones: THREE.Bone[];
  readonly B: Record<string, THREE.Bone> = {};
  readonly T: BodyTemplate;
  readonly masks: { lower: Mask; upper: Mask; arms: Mask };
  private readonly bindQ: THREE.Quaternion[];
  private readonly pelvisRest: THREE.Vector3;
  private readonly pose: PoseBuf;
  private readonly from: Float32Array;
  private readonly fromP = new THREE.Vector3();
  private fade = 0;
  private fadeTime = 0.2;
  private readonly clips: Record<string, Clip>;
  private readonly pelvisScale: number;

  constructor(readonly root: THREE.Object3D) {
    const A = need();
    this.T = A.T;
    this.clips = A.clips;
    this.model = cloneSkinned(A.T.scene);
    root.add(this.model);
    let body: THREE.SkinnedMesh | null = null;
    this.model.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (!m.isSkinnedMesh) return;
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      if (m.name === A.T.body.name) body = m;
    });
    if (!body) throw new Error("woodsman body not found");
    this.body = body;
    this.bones = this.body.skeleton.bones;
    for (const b of this.bones) this.B[b.name] = b;
    this.bindQ = this.bones.map((b) => b.quaternion.clone());
    this.pelvisRest = this.B.pelvis!.position.clone();
    this.pelvisScale = this.pelvisRest.z / A.ualPelvisY;
    this.pose = new PoseBuf(this.bones.length);
    this.from = new Float32Array(this.bones.length * 4);
    const mask = (fn: (n: string) => boolean) => { const m = new Float32Array(this.bones.length); this.bones.forEach((b, i) => { m[i] = fn(b.name) ? 1 : 0; }); return m; };
    const lower = (n: string) => /^(root|pelvis|thigh|calf|foot|ball)/.test(n);
    this.masks = { lower: mask(lower), upper: mask((n) => !lower(n)), arms: mask((n) => /^(clavicle|upperarm|lowerarm|hand)_/.test(n)) };
  }

  /** A garment shell worn on this skeleton. */
  wear(kind: ShellKind, material: THREE.Material): THREE.SkinnedMesh {
    const m = new THREE.SkinnedMesh(shellGeo(kind), material);
    m.bind(this.body.skeleton, this.body.bindMatrix);
    m.castShadow = m.receiveShadow = true;
    m.frustumCulled = false;
    this.body.parent!.add(m);
    return m;
  }

  /** Hair or a beard from its own file, bound to this skeleton. */
  wearHair(which: "hair" | "beard", material: THREE.Material): void {
    need()[which].traverse((o) => {
      const src = o as THREE.SkinnedMesh;
      if (!src.isSkinnedMesh) return;
      const m = new THREE.SkinnedMesh(src.geometry, material);
      m.bind(new THREE.Skeleton(src.skeleton.bones.map((b) => this.B[b.name]!), src.skeleton.boneInverses), src.bindMatrix);
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      this.body.parent!.add(m);
    });
  }

  /** A bone's rest position in the body's space. */
  rest(name: string): THREE.Vector3 {
    return new THREE.Vector3().setFromMatrixPosition(this.T.bind[this.T.BI[name]!]!);
  }

  /** Fix an object to a bone, placed by a matrix in the body's rest space. */
  attach(bone: string, obj: THREE.Object3D, restMatrix: THREE.Matrix4): void {
    obj.matrixAutoUpdate = false;
    obj.matrix.copy(this.body.skeleton.boneInverses[this.T.BI[bone]!]!).multiply(restMatrix);
    this.B[bone]!.add(obj);
  }

  /** A rest-space direction carried by a bone into world space as the bone moves. */
  worldDir(bone: string, restDir: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const m = mtmp.multiplyMatrices(this.B[bone]!.matrixWorld, this.body.skeleton.boneInverses[this.T.BI[bone]!]!);
    return out.copy(restDir).transformDirection(m);
  }

  /** A rest-space point carried by a bone into world space. */
  worldPoint(bone: string, restPoint: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const m = mtmp.multiplyMatrices(this.B[bone]!.matrixWorld, this.body.skeleton.boneInverses[this.T.BI[bone]!]!);
    return out.copy(restPoint).applyMatrix4(m);
  }

  clipDuration(name: string): number {
    return this.clips[name]?.dur ?? 1;
  }

  begin(): void { this.pose.reset(); }

  /** Blend a clip into the pose with weight w (only the masked bones). */
  add(name: string, t: number, w: number, mask?: Mask): void {
    const C = this.clips[name], P = this.pose;
    if (!C || w <= 0) return;
    t = t < 0 ? 0 : t > C.dur ? C.dur : t;
    for (const tr of C.tracks) {
      const bw = w * (mask ? mask[tr.bi]! : 1);
      if (bw <= 0) continue;
      const v = tr.interp.evaluate(t);
      if (tr.q) {
        const o = tr.bi * 4, cw = P.w[tr.bi]!;
        if (cw === 0) P.q.set(v, o);
        else { qa.fromArray(P.q, o); qb.fromArray(v); qa.slerp(qb, bw / (cw + bw)); qa.toArray(P.q, o); }
        P.w[tr.bi] = cw + bw;
      } else {
        const cw = P.pw;
        if (cw === 0) P.p.set(v);
        else { const k = bw / (cw + bw); for (let i = 0; i < 3; i++) P.p[i] = P.p[i]! + (v[i]! - P.p[i]!) * k; }
        P.pw = cw + bw;
      }
    }
  }

  /** Remember the pose as it stands, and fade from it to whatever comes next. */
  crossfade(seconds: number): void {
    this.bones.forEach((b, i) => b.quaternion.toArray(this.from, i * 4));
    this.fromP.copy(this.B.pelvis!.position);
    this.fade = 1;
    this.fadeTime = seconds;
  }

  /** Put the blended pose on the bones. */
  apply(dt: number): void {
    const P = this.pose, k = this.fade > 0 ? smooth(this.fade) : 0;
    this.fade = Math.max(0, this.fade - dt / this.fadeTime);
    this.bones.forEach((b, i) => {
      if (FINGER.test(b.name)) return;
      if (P.w[i]! > 0) b.quaternion.fromArray(P.q, i * 4);
      else b.quaternion.copy(this.bindQ[i]!);
      if (k > 0) b.quaternion.slerp(qa.fromArray(this.from, i * 4), k);
    });
    // The root bone is Z-up: pelvis local z is height, x and y are horizontal.
    const pel = this.B.pelvis!;
    if (P.pw > 0) {
      let x = P.p[0]! * this.pelvisScale, y = P.p[1]! * this.pelvisScale;
      const h = Math.hypot(x, y);
      if (h > 0.3) { x *= 0.3 / h; y *= 0.3 / h; }
      pel.position.set(x, y, P.p[2]! * this.pelvisScale);
    } else pel.position.copy(this.pelvisRest);
    if (k > 0) pel.position.lerp(this.fromP, k);
  }

  /** Close a hand's fingers by `amount` (0 open, 1 fist); fingers have no clip tracks. */
  curl(side: "l" | "r", amounts: Partial<Record<"index" | "middle" | "ring" | "pinky" | "thumb", number>>): void {
    const axis = new THREE.Vector3(0, 0, side === "r" ? -1 : 1);
    for (const f of ["index", "middle", "ring", "pinky", "thumb"] as const) {
      const amt = amounts[f] ?? 1;
      for (let j = 1; j <= 3; j++) {
        const b = this.B[`${f}_0${j}_${side}`];
        if (!b) continue;
        b.quaternion.copy(this.bindQ[this.bones.indexOf(b)]!);
        const ang = (f === "thumb" ? (j === 1 ? 0.25 : 0.55) : j === 1 ? 1.25 : 1.35) * amt;
        b.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(f === "thumb" ? new THREE.Vector3(1, 0, 0) : axis, ang));
      }
    }
  }

  // -------------------------------------------------------------- IK

  /** Rotate a bone in world space about `axis` by `ang`. */
  turn(b: THREE.Object3D, axis: THREE.Vector3, ang: number): void {
    if (!ang) return;
    b.updateWorldMatrix(true, false);
    const wq = b.getWorldQuaternion(q1).premultiply(q2.setFromAxisAngle(axis, ang));
    b.quaternion.copy(b.parent!.getWorldQuaternion(q2).invert().multiply(wq));
  }

  /** Turn a bone so a rest-space direction it carries points along `dir`, by weight w. */
  look(bone: string, restDir: THREE.Vector3, dir: THREE.Vector3, w: number): void {
    const b = this.B[bone]!;
    b.updateWorldMatrix(true, false);
    this.worldDir(bone, restDir, v1);
    q1.setFromUnitVectors(v1.normalize(), v2.copy(dir).normalize());
    q2.identity().slerp(q1, w);
    const wq = b.getWorldQuaternion(q1).premultiply(q2);
    b.quaternion.copy(b.parent!.getWorldQuaternion(q2).invert().multiply(wq));
  }

  /** Rotate a bone (world space) so its child lies along dir, by weight w. */
  aim(b: THREE.Object3D, child: THREE.Object3D, dir: THREE.Vector3, w: number): void {
    b.updateWorldMatrix(true, false);
    child.updateWorldMatrix(false, false);
    b.getWorldPosition(v1);
    child.getWorldPosition(v2);
    v2.sub(v1).normalize();
    q1.setFromUnitVectors(v2, v3.copy(dir).normalize());
    q2.identity().slerp(q1, w);
    b.getWorldQuaternion(q1).premultiply(q2);
    b.parent!.getWorldQuaternion(q2).invert();
    b.quaternion.copy(q2.multiply(q1));
  }

  /** Two-bone IK: turn upper and lower so the end reaches target, the middle joint bending toward pole. */
  ik2(up: THREE.Bone, lo: THREE.Bone, end: THREE.Bone, target: THREE.Vector3, pole: THREE.Vector3): void {
    up.updateMatrixWorld(true);
    const a = up.getWorldPosition(new THREE.Vector3()), b = lo.getWorldPosition(new THREE.Vector3()), c = end.getWorldPosition(new THREE.Vector3());
    const la = a.distanceTo(b), lb = b.distanceTo(c), t = target.clone().sub(a);
    const D = THREE.MathUtils.clamp(t.length(), Math.abs(la - lb) + 1e-3, la + lb - 1e-3);
    t.normalize();
    const A = Math.acos(THREE.MathUtils.clamp((la * la + D * D - lb * lb) / (2 * la * D), -1, 1));
    const side = pole.clone().sub(a);
    side.addScaledVector(t, -side.dot(t));
    if (side.lengthSq() < 1e-8) side.set(0, -1, 0);
    side.normalize();
    const elbow = a.clone().addScaledVector(t, Math.cos(A) * la).addScaledVector(side, Math.sin(A) * la);
    this.aim(up, lo, elbow.clone().sub(a), 1);
    this.aim(lo, end, target.clone().sub(elbow), 1);
  }

  /**
   * Point a hand's local +z (the line through the fist, thumb side) along dir
   * without twisting the wrist: the forearm rolls about its own axis and the
   * wrist only bends, at most maxBend.
   */
  alignHand(side: "l" | "r", dir: THREE.Vector3, maxBend = 1.2, maxRoll = 2.8): void {
    const up = this.B[`upperarm_${side}`]!, lo = this.B[`lowerarm_${side}`]!, ha = this.B[`hand_${side}`]!;
    ha.quaternion.copy(this.bindQ[this.bones.indexOf(ha)]!);
    up.updateMatrixWorld(true);
    const d = dir.clone().normalize();
    const zc = new THREE.Vector3(0, 0, 1).applyQuaternion(ha.getWorldQuaternion(q1));
    const axis = ha.getWorldPosition(v1).sub(lo.getWorldPosition(v2)).normalize().clone();
    const pz = zc.clone().addScaledVector(axis, -zc.dot(axis)), pw = d.clone().addScaledVector(axis, -d.dot(axis));
    if (pz.lengthSq() > 1e-6 && pw.lengthSq() > 1e-6) {
      pz.normalize();
      pw.normalize();
      const ang = THREE.MathUtils.clamp(Math.atan2(axis.dot(v3.crossVectors(pz, pw)), pz.dot(pw)), -maxRoll, maxRoll);
      const loW = lo.getWorldQuaternion(new THREE.Quaternion()).premultiply(q2.setFromAxisAngle(axis, ang));
      lo.quaternion.copy(up.getWorldQuaternion(q1).invert().multiply(loW));
      up.updateMatrixWorld(true);
    }
    const z2 = new THREE.Vector3(0, 0, 1).applyQuaternion(ha.getWorldQuaternion(q1));
    let bend = new THREE.Quaternion().setFromUnitVectors(z2, d);
    const ba = 2 * Math.acos(Math.min(1, Math.abs(bend.w)));
    if (ba > maxBend) bend = new THREE.Quaternion().slerp(bend, maxBend / ba);
    const haW = ha.getWorldQuaternion(new THREE.Quaternion()).premultiply(bend);
    ha.quaternion.copy(lo.getWorldQuaternion(q1).invert().multiply(haW));
    up.updateMatrixWorld(true);
  }

  /**
   * Solve an arm from rest so a point held in the hand (gripLocal, hand
   * space) lands on target with the hand's +z along dir.
   */
  placeArm(side: "l" | "r", target: THREE.Vector3, dir: THREE.Vector3, pole: THREE.Vector3, gripLocal: THREE.Vector3, bend = 1.1): number {
    const up = this.B[`upperarm_${side}`]!, lo = this.B[`lowerarm_${side}`]!, ha = this.B[`hand_${side}`]!;
    const wrist = target.clone();
    // The grip sits off the wrist, so solve, see where it landed, and correct once.
    for (let it = 0; it < 2; it++) {
      for (const b of [up, lo, ha]) b.quaternion.copy(this.bindQ[this.bones.indexOf(b)]!);
      up.updateMatrixWorld(true);
      this.ik2(up, lo, ha, wrist, pole);
      up.updateMatrixWorld(true);
      this.alignHand(side, dir, bend);
      wrist.add(target.clone().sub(ha.localToWorld(gripLocal.clone())));
    }
    return ha.localToWorld(gripLocal.clone()).distanceTo(target);
  }

  /**
   * The skeleton has no forearm twist bones, so clips put forearm roll into
   * the hand and the wrist corkscrews. Move most of the hand's twist about the
   * forearm into the forearm; the hand ends up where it was.
   */
  untwistWrist(side: "l" | "r", keep = 0.3): void {
    const lo = this.B[`lowerarm_${side}`]!, ha = this.B[`hand_${side}`]!, bq = this.bindQ[this.bones.indexOf(ha)]!;
    const q = ha.quaternion.clone().multiply(bq.clone().invert());
    const a = ha.position.clone().normalize(), v = new THREE.Vector3(q.x, q.y, q.z).projectOnVector(a);
    const tw = new THREE.Quaternion(v.x, v.y, v.z, q.w);
    if (tw.lengthSq() < 1e-9) return;
    tw.normalize();
    const part = new THREE.Quaternion().slerp(tw, 1 - keep);
    lo.quaternion.multiply(part);
    ha.quaternion.copy(part.clone().invert().multiply(q).multiply(bq));
  }

  /** Arm bone rotations, to blend a solved arm back toward where it was. */
  armState(side: "l" | "r"): THREE.Quaternion[] {
    return ["upperarm", "lowerarm", "hand"].map((n) => this.B[`${n}_${side}`]!.quaternion.clone());
  }

  blendArm(side: "l" | "r", before: THREE.Quaternion[], w: number): void {
    ["upperarm", "lowerarm", "hand"].forEach((n, i) => {
      const b = this.B[`${n}_${side}`]!;
      q1.copy(b.quaternion);
      b.quaternion.copy(before[i]!).slerp(q1, w);
    });
    this.B[`upperarm_${side}`]!.updateMatrixWorld(true);
  }
}

const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), v3 = new THREE.Vector3();
const q1 = new THREE.Quaternion(), q2 = new THREE.Quaternion();
const mtmp = new THREE.Matrix4();
