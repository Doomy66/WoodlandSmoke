import * as THREE from "three";
import { clamp, damp, dampAngle, wrapAngle } from "../core/math";
import { limb, path } from "../core/shapes";
import { type Capsule, Panel } from "../characters/cloth";
import { detailMat } from "../characters/detail";
import { Rig, torsoSection } from "../characters/rig";

export interface WoodsmanPose {
  /** Metres per second along the way the hunter faces; negative stepping backward. */
  speed: number;
  /** Metres per second to his right; negative stepping left. */
  side?: number;
  /** 0 standing to 1 fully crouched. */
  crouch: number;
  /** 0 bow down to 1 bow raised and ready. */
  raise: number;
  /** 0 string at rest to 1 full draw. */
  draw: number;
  /** Radians up (+) or down (-) the hunter is looking. */
  pitch: number;
  /** An arrow on the string. */
  nocked: boolean;
  /** The wind, metres per second, world x and z. */
  wind?: { x: number; z: number };
}

// ------------------------------------------------------------------ props

const props = new Map<string, THREE.Material>();
function propMat(key: string, make: () => THREE.Material): THREE.Material {
  let m = props.get(key);
  if (!m) { m = make(); props.set(key, m); }
  return m;
}
const WOOD = () => propMat("wood", () => detailMat("wood", 0xb08a5a, { rough: 0.55 }));
const STEEL = () => propMat("steel", () => new THREE.MeshStandardMaterial({ color: 0x5a5a5a, metalness: 0.8, roughness: 0.35 }));
const NOCK = () => propMat("nock", () => new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 0.6 }));
const FLETCH = (c: number) => propMat(`fletch-${c}`, () => new THREE.MeshStandardMaterial({ color: c, roughness: 0.9, side: THREE.DoubleSide }));

function mesh(geo: THREE.BufferGeometry, m: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const o = new THREE.Mesh(geo, m);
  o.position.set(x, y, z);
  o.castShadow = true;
  o.receiveShadow = true;
  return o;
}

/** An arrow pointing along -Z from its nock at the origin. Shared with the arrows in flight. */
export function arrowMesh(): THREE.Group {
  const g = new THREE.Group();
  g.add(
    mesh(new THREE.CylinderGeometry(0.0045, 0.0045, 0.74, 6).rotateX(Math.PI / 2), WOOD(), 0, 0, -0.38),
    mesh(new THREE.ConeGeometry(0.012, 0.055, 4).rotateX(-Math.PI / 2).scale(1, 0.25, 1), STEEL(), 0, 0, -0.775),
    mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.02, 6).rotateX(Math.PI / 2), NOCK(), 0, 0, -0.01),
  );
  const feather = new THREE.Shape();
  feather.moveTo(0, 0);
  feather.quadraticCurveTo(0.012, 0.03, 0.02, 0.1);
  feather.lineTo(0, 0.1);
  feather.lineTo(0, 0);
  const fGeo = new THREE.ShapeGeometry(feather).rotateX(Math.PI / 2).rotateZ(Math.PI / 2);
  [0xd8d0c0, 0x9a9080, 0x9a9080].forEach((c, i) => {
    const holder = new THREE.Group();
    holder.add(mesh(fGeo, FLETCH(c), 0, 0.004, -0.13));
    holder.rotation.z = (i / 3) * Math.PI * 2;
    g.add(holder);
  });
  return g;
}

// ------------------------------------------------------------------ gait

interface Gait {
  /** Ground speed the clip was captured at, m/s. */
  speed: number;
  /** Where in the cycle (0..1) the left foot is furthest forward. */
  offset: number;
  dur: number;
}

/**
 * How fast a looping walk carries the body, and where its cycle starts, from
 * the feet: whichever foot is lower is planted, and it slides back under the
 * body at the speed the body moves.
 */
function measureGait(rig: Rig, clip: string): Gait {
  const dur = rig.clipDuration(clip), N = 60;
  const lz: number[] = [], low: { z: number; foot: number }[] = [];
  const v = new THREE.Vector3();
  for (let i = 0; i < N; i++) {
    rig.begin();
    rig.add(clip, (i / N) * dur, 1);
    rig.apply(0);
    rig.root.updateMatrixWorld(true);
    const feet = ["foot_l", "foot_r"].map((f) => rig.model.worldToLocal(rig.B[f]!.getWorldPosition(v)).clone());
    lz.push(feet[0]!.z);
    const foot = feet[0]!.y < feet[1]!.y ? 0 : 1;
    low.push({ z: feet[foot]!.z, foot });
  }
  let sum = 0, count = 0;
  for (let i = 0; i < N; i++) {
    const a = low[i]!, b = low[(i + 1) % N]!;
    if (a.foot !== b.foot) continue;
    sum += -(b.z - a.z) / (dur / N);
    count++;
  }
  const max = lz.indexOf(Math.max(...lz));
  return { speed: count ? Math.max(0.3, sum / count) : 1, offset: max / N, dur };
}

const CLIP = { idle: "Idle_Loop", walk: "Walk_Loop", jog: "Jog_Fwd_Loop", crouch: "Crouch_Idle_Loop", creep: "Crouch_Fwd_Loop" } as const;

// ------------------------------------------------------------------ the woodsman

const up = new THREE.Vector3(0, 1, 0);
const REST_FORWARD = new THREE.Vector3(0, 0, 1);

/**
 * The hunter: a hard-faced woodsman in a black leather jerkin over dark wool,
 * a Quaternius body with captured walks, runs and crouches layered by Sworn
 * Steel's methods, and the bow worked by hand with IK. At a walk he stalks on
 * bent knees with the bow held low and ready; raised, he turns side-on, the
 * bow arm goes out to the mark and the string hand draws to the jaw.
 */
export class Woodsman {
  readonly root = new THREE.Group();
  private readonly rig: Rig;
  private readonly bow = new THREE.Group();
  private readonly string: THREE.Line;
  private readonly stringRest = new THREE.Vector3(0, 0.04, 0.15);
  private readonly nockedArrow: THREE.Group;
  private readonly skirt: Panel;
  private readonly capsules: Capsule[] = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0, 0, 0] as Capsule);
  private readonly ponytail: Ponytail;
  private readonly hairBack: THREE.Vector3;
  private readonly headCentre: THREE.Vector3;
  private readonly gaits: Record<"walk" | "jog" | "creep", Gait>;
  private readonly wind = new THREE.Vector3();
  private gait = 0;
  private clock = 0;
  private legsYaw = 0;
  private backward = false;
  private current = { speed: 0, side: 0, crouch: 0, raise: 0, draw: 0, pitch: 0, nocked: true };

  constructor() {
    const rig = (this.rig = new Rig(this.root));
    const T = rig.T, L = T.lm;
    rig.model.rotation.y = Math.PI;

    // The body: tinted to a weathered face and hands; everything else is clothed.
    const skin = (rig.body.material as THREE.MeshStandardMaterial).clone();
    // The texture is the darker skin; lift it to a wind-burnt, outdoor tan.
    skin.color = new THREE.Color().setRGB(1.45, 1.12, 0.95);
    rig.body.material = skin;
    rig.model.traverse((o) => {
      const m = o as THREE.SkinnedMesh;
      if (m.isSkinnedMesh && m !== rig.body && /brow/i.test(m.name)) {
        m.material = (m.material as THREE.MeshStandardMaterial).clone();
        (m.material as THREE.MeshStandardMaterial).color = new THREE.Color(0x2a1c14);
      }
    });

    // Clothes cut from the body's own surface, layered inside out.
    const wool = (c: number) => detailMat("cloth", c, { rough: 0.97, colVar: 0.16, side: THREE.DoubleSide });
    const leather = (c: number, rough = 0.75) => detailMat("leather", c, { rough, colVar: 0.14, side: THREE.DoubleSide });
    rig.wear("trousers", wool(0x2c2620));
    rig.wear("tunic", wool(0x30352c));
    rig.wear("jerkin", leather(0x1f1915, 0.7));
    rig.wear("boots", leather(0x1c1612, 0.72));
    rig.wear("belt", leather(0x4a3120, 0.6));
    rig.wear("bracer", leather(0x4a3120, 0.65));
    rig.wear("glove", leather(0x3a2618, 0.7));
    const hair = detailMat("hair", 0x17120e, { rough: 0.85, colVar: 0.2 });
    rig.wearHair("hair", hair);
    rig.wearHair("beard", hair);

    // The hem of the tunic hangs below the belt as cloth.
    const pin = L.belt - 0.035;
    const sect = torsoSection(T, pin);
    const inv = rig.body.skeleton.boneInverses[T.BI.pelvis!]!;
    const rot = new THREE.Matrix3().setFromMatrix4(inv);
    const top: THREE.Vector3[] = [], out: THREE.Vector3[] = [];
    const COLS = 22;
    for (let i = 0; i < COLS; i++) {
      const a = (i / COLS) * Math.PI * 2;
      const x = Math.cos(a), z = Math.sin(a);
      top.push(new THREE.Vector3(sect.cx + x * (sect.rx + 0.04), pin, sect.cz + z * (sect.rz + 0.04)).applyMatrix4(inv));
      out.push(new THREE.Vector3(x, 0, z).applyMatrix3(rot).normalize());
    }
    this.skirt = new Panel({
      top, out, down: new THREE.Vector3(0, -1, 0).applyMatrix3(rot).normalize(),
      rows: 6, seg: 0.052, flare: 0.32, closed: true, damp: 0.97,
      material: wool(0x30352c),
    });
    this.root.add(this.skirt.mesh);

    // Gear on the bones: quiver on the back, pouch and knife on the belt.
    const back = torsoSection(T, L.spine3);
    const quiver = new THREE.Group();
    const qLeather = leather(0x4a3120);
    quiver.add(mesh(new THREE.CylinderGeometry(0.052, 0.042, 0.56, 12, 1, true), qLeather));
    quiver.add(mesh(new THREE.TorusGeometry(0.052, 0.008, 5, 16).rotateX(Math.PI / 2), leather(0x3a2616), 0, 0.28, 0));
    for (let i = 0; i < 6; i++) {
      const a = mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.2, 5), WOOD(), Math.cos(i * 2.1) * 0.025, 0.36, Math.sin(i * 2.1) * 0.025);
      a.rotation.z = (i - 2.5) * 0.04;
      quiver.add(a);
      const f = mesh(new THREE.PlaneGeometry(0.018, 0.08), FLETCH(i % 2 ? 0xd8d0c0 : 0x8a8272), a.position.x, 0.42, a.position.z);
      f.rotation.y = i;
      quiver.add(f);
    }
    rig.attach("spine_03", quiver, new THREE.Matrix4().compose(
      new THREE.Vector3(-0.07, L.spine3 - 0.04, back.zb - 0.075),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.12, 0, 0.35)),
      new THREE.Vector3(1, 1, 1),
    ));
    const belt = torsoSection(T, L.belt);
    const pouch = mesh(new THREE.SphereGeometry(1, 10, 8).scale(0.035, 0.06, 0.055), leather(0x4a3120));
    rig.attach("pelvis", pouch, new THREE.Matrix4().makeTranslation(belt.cx + belt.rx + 0.03, L.belt - 0.07, belt.cz));
    const knife = mesh(new THREE.CylinderGeometry(0.014, 0.01, 0.2, 6), leather(0x2a1c12));
    rig.attach("pelvis", knife, new THREE.Matrix4().compose(
      new THREE.Vector3(belt.cx - belt.rx - 0.03, L.belt - 0.1, belt.cz - 0.03),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -0.2)),
      new THREE.Vector3(1, 1, 1),
    ));
    const buckle = mesh(new THREE.BoxGeometry(0.045, 0.04, 0.012), propMat("brass", () => new THREE.MeshStandardMaterial({ color: 0x8a7a5a, metalness: 0.7, roughness: 0.4 })));
    rig.attach("pelvis", buckle, new THREE.Matrix4().makeTranslation(belt.cx, L.belt, belt.zf + 0.036));

    // The longbow: yew, thickest at the grip, tips curving back toward the archer (+Z).
    const yew = propMat("yew", () => detailMat("wood", 0x94602f, { rough: 0.5 }));
    const limbCurve = path([[0, -0.84, 0.15], [0, -0.45, 0.035], [0, 0, 0], [0, 0.45, 0.035], [0, 0.84, 0.15]]);
    this.bow.add(mesh(limb(limbCurve, (t) => 0.009 + 0.014 * Math.sin(t * Math.PI), 8, 32, 1, true), yew));
    this.bow.add(mesh(new THREE.CylinderGeometry(0.026, 0.026, 0.12, 10), leather(0x3a2618)));
    const stringGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0.83, 0.15), this.stringRest.clone(), new THREE.Vector3(0, -0.83, 0.15),
    ]);
    this.string = new THREE.Line(stringGeo, new THREE.LineBasicMaterial({ color: 0xd8d0bc }));
    this.string.frustumCulled = false;
    this.bow.add(this.string);
    this.nockedArrow = arrowMesh();
    this.bow.add(this.nockedArrow);
    // In the left fist: the limbs run through it along hand +z (thumb side),
    // the arrow points along hand +y (the knuckles), the string is behind.
    const grip = new THREE.Object3D();
    grip.position.copy(GRIP_L);
    grip.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, -1, 0)));
    grip.add(this.bow);
    rig.B.hand_l!.add(grip);
    rig.curl("l", { thumb: 0.9 });
    rig.curl("r", { index: 0.75, middle: 0.75, ring: 0.8, pinky: 1, thumb: 0.6 });

    // A ponytail tied at the back of the head.
    this.headCentre = T.headC.clone();
    this.hairBack = T.headC.clone().add(new THREE.Vector3(0, 0.02, -0.105));
    this.ponytail = new Ponytail(hair);
    this.root.add(this.ponytail.group);

    this.gaits = { walk: measureGait(rig, CLIP.walk), jog: measureGait(rig, CLIP.jog), creep: measureGait(rig, CLIP.creep) };
  }

  update(dt: number, target: WoodsmanPose): void {
    const c = this.current, rig = this.rig, B = rig.B;
    this.clock += dt;
    c.speed = damp(c.speed, target.speed, 10, dt);
    c.side = damp(c.side, target.side ?? 0, 10, dt);
    c.crouch = damp(c.crouch, target.crouch, 7, dt);
    c.raise = damp(c.raise, target.raise, 10, dt);
    c.draw = target.draw < c.draw ? damp(c.draw, target.draw, 30, dt) : target.draw;
    c.pitch = damp(c.pitch, target.pitch, 15, dt);
    c.nocked = target.nocked;
    if (target.wind) this.wind.set(target.wind.x, 0, target.wind.z).multiplyScalar(0.5);

    const crouch = c.crouch, raise = c.raise;
    const speed = Math.hypot(c.speed, c.side);
    const moving = clamp((speed - 0.08) / 0.5, 0, 1);
    const run = clamp((speed - 3.6) / 1.4, 0, 1) * (1 - crouch);
    // At a walk he stalks, partway down into a crouch.
    const stalk = moving * (1 - run) * (1 - crouch);
    const STALK_DEPTH = 0.42;

    // Legs go the way he moves; walking backward runs the cycle in reverse.
    // Standing with the bow up, his feet turn side-on to the mark.
    const yawRel = Math.atan2(-c.side, c.speed);
    const backward = moving > 0.2 ? Math.abs(yawRel) > 1.75 : this.backward;
    if (backward !== this.backward) {
      this.rig.crossfade(0.25);
      this.backward = backward;
      this.legsYaw = backward ? wrapAngle(yawRel + Math.PI) : yawRel;
    }
    const stance = -0.8 * raise;
    const legsTarget = moving > 0.05 ? clamp(backward ? wrapAngle(yawRel + Math.PI) : yawRel, -1.6, 1.6) * moving + stance * (1 - moving) : stance;
    this.legsYaw = dampAngle(this.legsYaw, legsTarget, 8, dt);

    // One cycle phase drives every gait, each clip lined up on its own left
    // footfall, and it advances by ground covered so the feet don't slide.
    const wWalk = (1 - crouch) * (1 - run) * (1 - STALK_DEPTH);
    const wCreep = crouch + (1 - crouch) * (1 - run) * STALK_DEPTH;
    const wJog = run;
    const sumW = wWalk + wCreep + wJog || 1;
    const G = this.gaits;
    const stride = (wWalk * G.walk.speed * G.walk.dur + wCreep * G.creep.speed * G.creep.dur + wJog * G.jog.speed * G.jog.dur) / sumW;
    this.gait += (dt * speed * (backward ? -1 : 1)) / Math.max(0.3, stride) * moving;
    const at = (g: Gait) => (((this.gait + g.offset) % 1) + 1) % 1 * g.dur;

    rig.begin();
    const still = 1 - moving;
    rig.add(CLIP.idle, this.clock % rig.clipDuration(CLIP.idle), still * (1 - crouch));
    rig.add(CLIP.crouch, this.clock % rig.clipDuration(CLIP.crouch), still * crouch);
    rig.add(CLIP.walk, at(G.walk), moving * wWalk);
    rig.add(CLIP.creep, at(G.creep), moving * wCreep);
    rig.add(CLIP.jog, at(G.jog), moving * wJog);
    rig.apply(dt);
    rig.model.rotation.y = Math.PI + this.legsYaw;
    this.root.updateMatrixWorld(true);

    // The aim: where the camera looks, from the hunter's own facing.
    const yaw = this.root.rotation.y;
    const cp = Math.cos(c.pitch);
    const D = new THREE.Vector3(-Math.sin(yaw) * cp, Math.sin(c.pitch), -Math.cos(yaw) * cp);
    const R = new THREE.Vector3().crossVectors(D, up).normalize();

    // Shoulders come round to face the way he looks, or side-on to the mark.
    const shoulders = -1.3 * raise;
    const twist = clamp(wrapAngle(shoulders - this.legsYaw), -1.2, 1.2);
    const lean = c.pitch * 0.55 * raise;
    for (const b of [B.spine_01!, B.spine_02!, B.spine_03!]) {
      rig.turn(b, up, twist / 3);
      rig.turn(b, R, lean / 3);
    }
    // Only the chest up has moved since the full update above.
    B.spine_01!.updateMatrixWorld(true);
    // Head and neck find the line of sight.
    rig.look("neck_01", REST_FORWARD, D, 0.4);
    B.neck_01!.updateMatrixWorld(true);
    rig.look("Head", REST_FORWARD, D, 0.85 + 0.15 * raise);
    B.Head!.updateMatrixWorld(true);

    const pelvis = B.pelvis!.getWorldPosition(new THREE.Vector3());
    const Fu = rig.worldDir("spine_03", REST_FORWARD, new THREE.Vector3()).setY(0).normalize();
    const Ru = new THREE.Vector3().crossVectors(Fu, up);

    // Bow raised: the bow hand goes out along the line, the string hand draws to the jaw.
    const head = rig.worldPoint("Head", this.headCentre, new THREE.Vector3());
    const anchor = head.clone().addScaledVector(D, 0.06).addScaledVector(up, -0.11);
    const gripAt = anchor.clone().addScaledVector(D, 0.7).addScaledVector(up, -0.04);
    const nock = gripAt.clone().addScaledVector(D, -0.16).addScaledVector(up, 0.04).lerp(anchor, c.draw);
    // Not raised, but stalking or crouched: the bow is held low and ready across the body.
    const ready = (1 - raise) * clamp(stalk * 0.85 + crouch * 0.7, 0, 1);

    if (raise > 0.01 || ready > 0.01) {
      const bowUp = up.clone().addScaledVector(R, -0.12).normalize();
      const lowHand = pelvis.clone().addScaledVector(Fu, 0.34).addScaledVector(Ru, -0.12).addScaledVector(up, 0.12);
      const lowBow = Fu.clone().multiplyScalar(0.55).addScaledVector(up, 0.75).addScaledVector(Ru, -0.3).normalize();
      const w = Math.max(raise, ready);
      const k = raise / w;
      const sL = B.upperarm_l!.getWorldPosition(new THREE.Vector3());
      const beforeL = rig.armState("l");
      rig.placeArm("l", lowHand.clone().lerp(gripAt, k), lowBow.clone().lerp(bowUp, k).normalize(),
        sL.clone().addScaledVector(up, -0.5).addScaledVector(Ru, -0.25).addScaledVector(Fu, -0.1), GRIP_L);
      rig.blendArm("l", beforeL, w);

      const sR = B.upperarm_r!.getWorldPosition(new THREE.Vector3());
      const lowString = pelvis.clone().addScaledVector(Fu, 0.24).addScaledVector(Ru, 0.06).addScaledVector(up, 0.1);
      const beforeR = rig.armState("r");
      const hookTarget = lowString.clone().lerp(nock, k);
      rig.placeArm("r", hookTarget, up.clone().addScaledVector(D, 0.2 * k).normalize(),
        sR.clone().addScaledVector(D, -0.6 * k).addScaledVector(up, -0.4 + 0.45 * k).addScaledVector(Ru, 0.25), HOOK_R, 1.0);
      rig.blendArm("r", beforeR, w);
    }
    rig.untwistWrist("r");
    rig.untwistWrist("l");
    B.upperarm_l!.updateMatrixWorld(true);
    B.upperarm_r!.updateMatrixWorld(true);

    // The string follows the drawing fingers once the bow is up.
    const p = this.string.geometry.getAttribute("position") as THREE.BufferAttribute;
    const mid = this.stringRest.clone();
    if (raise > 0.3 && c.nocked) {
      const hand = B.hand_r!.localToWorld(HOOK_R.clone());
      const local = this.bow.worldToLocal(hand);
      local.x = 0;
      local.z = Math.max(this.stringRest.z, local.z);
      mid.lerp(local, clamp((raise - 0.3) / 0.5, 0, 1));
    }
    p.setXYZ(1, mid.x, mid.y, mid.z);
    p.needsUpdate = true;
    this.nockedArrow.visible = c.nocked && raise > 0.3;
    this.nockedArrow.position.set(0.012, mid.y, mid.z);
    this.nockedArrow.rotation.x = Math.atan2(-(mid.y - 0.04), mid.z);

    // The hem swings and blows, kept out of the legs.
    const wp = (n: string) => B[n]!.getWorldPosition(new THREE.Vector3());
    const cap = (i: number, a: THREE.Vector3, b: THREE.Vector3, r: number) => {
      const cc = this.capsules[i]!;
      cc[0] = a.x; cc[1] = a.y; cc[2] = a.z; cc[3] = b.x; cc[4] = b.y; cc[5] = b.z; cc[6] = r;
    };
    const hipL = wp("thigh_l"), hipR = wp("thigh_r");
    cap(0, hipL, wp("calf_l"), 0.12);
    cap(1, hipR, wp("calf_r"), 0.12);
    cap(2, wp("calf_l"), wp("foot_l"), 0.08);
    cap(3, wp("calf_r"), wp("foot_r"), 0.08);
    // Across the seat, which pushes back when he crouches.
    cap(4, hipL, hipR, 0.17);
    this.skirt.step(dt, B.pelvis!.matrixWorld, this.capsules, this.wind, this.clock, this.root.position.y);

    this.ponytail.update(dt, rig.worldPoint("Head", this.hairBack, new THREE.Vector3()), head, this.root);
  }

  get crouchAmount(): number {
    return this.current.crouch;
  }
}

/** Where the bow sits in the left fist, hand space. */
const GRIP_L = new THREE.Vector3(0.032, 0.085, 0);
/** Where the string sits on the drawing fingers, hand space. */
const HOOK_R = new THREE.Vector3(-0.022, 0.1, 0);

/**
 * A ponytail as a short chain of points, simulated in world space: it hangs
 * under gravity, swings as the head moves and turns, bounces with each
 * stride and streams out behind at a run. Each point is kept a fixed
 * distance from the last, and out of the head and neck.
 */
class Ponytail {
  readonly group = new THREE.Group();
  private readonly points: THREE.Vector3[] = [];
  private readonly prev: THREE.Vector3[] = [];
  private readonly segments: THREE.Mesh[] = [];
  private readonly lengths = [0.05, 0.07, 0.07, 0.065, 0.055];
  private started = false;
  private readonly tmp = new THREE.Vector3();
  private readonly inv = new THREE.Matrix4();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);

  constructor(material: THREE.Material) {
    for (let i = 0; i <= this.lengths.length; i++) {
      this.points.push(new THREE.Vector3());
      this.prev.push(new THREE.Vector3());
    }
    this.lengths.forEach((len, i) => {
      const r = 0.022 - i * 0.0035;
      const seg = new THREE.Mesh(new THREE.CapsuleGeometry(r, len, 4, 10).translate(0, -len / 2, 0), material);
      seg.castShadow = true;
      this.segments.push(seg);
      this.group.add(seg);
    });
  }

  update(dt: number, anchor: THREE.Vector3, headCentre: THREE.Vector3, root: THREE.Object3D): void {
    if (!this.started) {
      this.started = true;
      this.points.forEach((p, i) => { p.copy(anchor).y -= i * 0.07; this.prev[i]!.copy(p); });
    }
    // A teleport (new game): start hanging again.
    if (this.points[0]!.distanceToSquared(anchor) > 1) this.started = false;
    const step = Math.min(dt, 1 / 30);
    const drag = Math.pow(0.25, step);
    this.points[0]!.copy(anchor);
    this.prev[0]!.copy(anchor);
    for (let i = 1; i < this.points.length; i++) {
      const p = this.points[i]!, q = this.prev[i]!;
      const vx = (p.x - q.x) * drag, vy = (p.y - q.y) * drag, vz = (p.z - q.z) * drag;
      q.copy(p);
      p.x += vx;
      p.y += vy - 9.8 * step * step;
      p.z += vz;
    }
    for (let iter = 0; iter < 4; iter++) {
      for (let i = 1; i < this.points.length; i++) {
        const p = this.points[i]!, parent = this.points[i - 1]!;
        this.tmp.subVectors(p, parent);
        const d = this.tmp.length() || 1e-4;
        p.copy(parent).addScaledVector(this.tmp, this.lengths[i - 1]! / d);
        this.tmp.subVectors(p, headCentre);
        const hd = this.tmp.length();
        if (hd < 0.125) p.copy(headCentre).addScaledVector(this.tmp, 0.125 / (hd || 1));
      }
    }
    this.inv.copy(root.matrixWorld).invert();
    for (let i = 0; i < this.segments.length; i++) {
      const from = this.points[i]!.clone().applyMatrix4(this.inv);
      const to = this.points[i + 1]!.clone().applyMatrix4(this.inv);
      const seg = this.segments[i]!;
      seg.position.copy(from);
      seg.quaternion.setFromUnitVectors(this.yAxis, to.sub(from).normalize().negate());
    }
  }
}
