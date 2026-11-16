import * as THREE from "three";

/** A capsule the cloth is kept out of: two world points and a radius. */
export type Capsule = [ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number];

function pushOut(p: Float32Array, i: number, c: Capsule): void {
  const px = p[i]!, py = p[i + 1]!, pz = p[i + 2]!;
  const abx = c[3] - c[0], aby = c[4] - c[1], abz = c[5] - c[2];
  let t = ((px - c[0]) * abx + (py - c[1]) * aby + (pz - c[2]) * abz) / (abx * abx + aby * aby + abz * abz + 1e-9);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = px - (c[0] + abx * t), qy = py - (c[1] + aby * t), qz = pz - (c[2] + abz * t);
  const d2 = qx * qx + qy * qy + qz * qz, r = c[6];
  if (d2 < r * r && d2 > 1e-12) {
    const d = Math.sqrt(d2), k = (r - d) / d;
    p[i] = px + qx * k;
    p[i + 1] = py + qy * k;
    p[i + 2] = pz + qz * k;
  }
}

export interface PanelOptions {
  /** Pinned top row, in the bone's own space. */
  top: THREE.Vector3[];
  /** Which way each column hangs out from the body as it falls, in the bone's space. */
  out: THREE.Vector3[];
  /** Straight down, in the bone's space at rest. */
  down: THREE.Vector3;
  rows: number;
  /** Rest length of each row, metres. */
  seg: number;
  /** How far the panel spreads outward as it falls, per metre. */
  flare?: number;
  /** Join the last column back to the first (a skirt). */
  closed?: boolean;
  damp?: number;
  iterations?: number;
  material: THREE.Material;
}

const tv = new THREE.Vector3();

/**
 * A hanging sheet of cloth after Sworn Steel's: points joined by stretch,
 * shear and bend links, stepped with Verlet and relaxed a few times a frame.
 * The top row rides on a bone; the rest swings, falls and blows, kept out of
 * the legs by capsules. Positions are in world space, so the mesh is drawn
 * with an identity world matrix.
 */
export class Panel {
  readonly mesh: THREE.Mesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly attr: THREE.BufferAttribute;
  private readonly C: number;
  private readonly n: number;
  private readonly p: Float32Array;
  private readonly q: Float32Array;
  private readonly rest: Float32Array;
  private readonly links: Float32Array;
  private readonly pinned: Float32Array;
  private started = false;

  constructor(private readonly o: PanelOptions) {
    const C = o.top.length, R = o.rows, n = C * R;
    this.C = C;
    this.n = n;
    this.p = new Float32Array(n * 3);
    this.q = new Float32Array(n * 3);
    this.rest = new Float32Array(n * 3);
    this.pinned = new Float32Array(C * 3);
    const fl = o.flare ?? 0;
    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        const s = r * o.seg, k = (r * C + c) * 3;
        tv.copy(o.top[c]!).addScaledVector(o.out[c]!, s * fl).addScaledVector(o.down, s);
        this.rest[k] = tv.x;
        this.rest[k + 1] = tv.y;
        this.rest[k + 2] = tv.z;
      }
    }
    const L: number[] = [], rs = this.rest;
    const id = (r: number, c: number) => r * C + ((c + C) % C);
    const link = (a: number, b: number, stiff: number) => {
      L.push(a, b, Math.hypot(rs[a * 3]! - rs[b * 3]!, rs[a * 3 + 1]! - rs[b * 3 + 1]!, rs[a * 3 + 2]! - rs[b * 3 + 2]!), stiff);
    };
    for (let r = 0; r < R; r++) {
      for (let c = 0; c < C; c++) {
        if (r + 1 < R) link(id(r, c), id(r + 1, c), 1);
        if (r + 2 < R) link(id(r, c), id(r + 2, c), 0.35);
        if (c + 1 < C || o.closed) {
          link(id(r, c), id(r, c + 1), 1);
          if (r + 1 < R) {
            link(id(r, c), id(r + 1, c + 1), 0.5);
            link(id(r + 1, c), id(r, c + 1), 0.5);
          }
        }
      }
    }
    this.links = new Float32Array(L);
    const idx: number[] = [];
    for (let r = 0; r + 1 < R; r++) {
      for (let c = 0; c < C; c++) {
        if (!(c + 1 < C || o.closed)) continue;
        const a = id(r, c), b = id(r, c + 1), d = id(r + 1, c), e = id(r + 1, c + 1);
        idx.push(a, d, b, b, d, e);
      }
    }
    this.geo = new THREE.BufferGeometry();
    this.attr = new THREE.BufferAttribute(this.p, 3);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    this.geo.setAttribute("position", this.attr);
    this.geo.setIndex(idx);
    this.mesh = new THREE.Mesh(this.geo, o.material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
    // Drawn in world space wherever it hangs in the scene graph.
    this.mesh.matrixAutoUpdate = false;
    this.mesh.matrixWorldAutoUpdate = false;
    this.mesh.matrixWorld.identity();
  }

  private reset(mw: THREE.Matrix4): void {
    for (let i = 0; i < this.n; i++) {
      tv.fromArray(this.rest, i * 3).applyMatrix4(mw);
      tv.toArray(this.p, i * 3);
      tv.toArray(this.q, i * 3);
    }
    this.started = true;
  }

  /** Step under gravity and wind (m/s² as x, y, z), pinned to the bone's world matrix. */
  step(dt: number, mw: THREE.Matrix4, capsules: Capsule[], wind: THREE.Vector3, time: number, ground: number): void {
    const C = this.C, p = this.p, q = this.q, n = this.n, pw = this.pinned;
    for (let c = 0; c < C; c++) tv.copy(this.o.top[c]!).applyMatrix4(mw).toArray(pw, c * 3);
    if (!this.started) this.reset(mw);
    // Teleported (a respawn, a new game): start again from rest.
    const ex = pw[0]! - p[0]!, ey = pw[1]! - p[1]!, ez = pw[2]! - p[2]!;
    if (ex * ex + ey * ey + ez * ez > 0.3) this.reset(mw);
    const h = Math.min(dt, 1 / 30);
    if (h > 0) {
      const damp = this.o.damp ?? 0.98, g = -9.8 * h * h, ww = h * h;
      for (let i = C; i < n; i++) {
        const k = i * 3;
        const vx = (p[k]! - q[k]!) * damp, vy = (p[k + 1]! - q[k + 1]!) * damp, vz = (p[k + 2]! - q[k + 2]!) * damp;
        q[k] = p[k]!;
        q[k + 1] = p[k + 1]!;
        q[k + 2] = p[k + 2]!;
        const gust = 1 + 0.5 * Math.sin(time * 6.3 + i * 0.83) * Math.sin(time * 2.1 + i * 0.31);
        p[k] = p[k]! + vx + wind.x * ww * gust;
        p[k + 1] = p[k + 1]! + vy + g + wind.y * ww * gust;
        p[k + 2] = p[k + 2]! + vz + wind.z * ww * gust;
      }
    }
    for (let c = 0; c < C * 3; c++) p[c] = q[c] = pw[c]!;
    const L = this.links, iters = this.o.iterations ?? 4;
    for (let s = 0; s < iters; s++) {
      for (let j = 0; j < L.length; j += 4) {
        const ia = L[j]!, ib = L[j + 1]!, a = ia * 3, b = ib * 3;
        const fa = ia < C ? 0 : 1, fb = ib < C ? 0 : 1, sum = fa + fb;
        if (!sum) continue;
        const dx = p[b]! - p[a]!, dy = p[b + 1]! - p[a + 1]!, dz = p[b + 2]! - p[a + 2]!;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6, f = ((d - L[j + 2]!) / d) * L[j + 3]! / sum;
        if (fa) { p[a] = p[a]! + dx * f; p[a + 1] = p[a + 1]! + dy * f; p[a + 2] = p[a + 2]! + dz * f; }
        if (fb) { p[b] = p[b]! - dx * f; p[b + 1] = p[b + 1]! - dy * f; p[b + 2] = p[b + 2]! - dz * f; }
      }
      for (let i = C; i < n; i++) {
        const k = i * 3;
        for (const cc of capsules) pushOut(p, k, cc);
        if (p[k + 1]! < ground + 0.012) p[k + 1] = ground + 0.012;
      }
    }
    this.attr.needsUpdate = true;
    this.geo.computeVertexNormals();
  }
}
