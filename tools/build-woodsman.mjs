// Packs the woodsman's body, hair and animation clips into public/models/woodsman/.
// They are Quaternius CC0 assets (Universal Base Characters and Universal Animation
// Library 1 and 2), taken from the copy Sworn Steel already packs in assets/fighters.js
// (textures there are already resized and finger tracks removed).
//
// Usage: node tools/build-woodsman.mjs <path to sworn-steel/assets/fighters.js>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = process.argv[2];
if (!SRC) {
  console.error("usage: node tools/build-woodsman.mjs <sworn-steel/assets/fighters.js>");
  process.exit(1);
}
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "models", "woodsman");
mkdirSync(OUT, { recursive: true });

/** Clips the woodsman plays. Everything else in the library is left out. */
const CLIPS = ["Idle_Loop", "Walk_Loop", "Jog_Fwd_Loop", "Crouch_Idle_Loop", "Crouch_Fwd_Loop"];
const PARTS = { body: "male", hair: "Hair_SimpleParted", beard: "Hair_Beard" };

const packed = {};
for (const m of readFileSync(SRC, "utf8").matchAll(/^"([^"]+)":"([A-Za-z0-9+/=]+)",$/gm)) packed[m[1]] = Buffer.from(m[2], "base64");

const pad4 = (n) => (n + 3) & ~3;
function readGlb(b) {
  const jl = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + jl).toString());
  const bo = 20 + jl;
  return { json, bin: b.subarray(bo + 8, bo + 8 + b.readUInt32LE(bo)) };
}
function writeGlb(json, bin) {
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc(pad4(js.length) - js.length, 0x20)]);
  const bn = Buffer.concat([bin, Buffer.alloc(pad4(bin.length) - bin.length)]);
  const h = Buffer.alloc(12);
  h.write("glTF", 0);
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(12 + 8 + js.length + 8 + bn.length, 8);
  const chunk = (len, type) => { const x = Buffer.alloc(8); x.writeUInt32LE(len, 0); x.write(type, 4); return x; };
  return Buffer.concat([h, chunk(js.length, "JSON"), js, chunk(bn.length, "BIN\0"), bn]);
}

/** Keep only the listed clips, and only the data they use. */
function keepClips(glb, keep) {
  const { json, bin } = readGlb(glb);
  const out = { ...json, animations: [], accessors: [], bufferViews: [], buffers: [] };
  const parts = [];
  let off = 0;
  const map = new Map();
  const acc = (i) => {
    if (map.has(i)) return map.get(i);
    const A = json.accessors[i], V = json.bufferViews[A.bufferView];
    const nc = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[A.type];
    const cs = { 5126: 4, 5123: 2, 5121: 1, 5122: 2, 5120: 1 }[A.componentType];
    const len = A.count * nc * cs, start = (V.byteOffset || 0) + (A.byteOffset || 0);
    parts.push(bin.subarray(start, start + len), Buffer.alloc(pad4(len) - len));
    out.bufferViews.push({ buffer: 0, byteOffset: off, byteLength: len });
    off += pad4(len);
    const na = { ...A, bufferView: out.bufferViews.length - 1 };
    delete na.byteOffset;
    out.accessors.push(na);
    map.set(i, out.accessors.length - 1);
    return out.accessors.length - 1;
  };
  for (const a of json.animations) {
    if (!keep.includes(a.name)) continue;
    out.animations.push({ name: a.name, channels: a.channels, samplers: a.samplers.map((s) => ({ ...s, input: acc(s.input), output: acc(s.output) })) });
  }
  const missing = keep.filter((k) => !out.animations.some((a) => a.name === k));
  if (missing.length) throw new Error(`clips not found: ${missing.join(", ")}`);
  out.buffers = [{ byteLength: off }];
  return writeGlb(out, Buffer.concat(parts));
}

const files = { anims: keepClips(packed.anims, CLIPS) };
for (const [file, key] of Object.entries(PARTS)) {
  if (!packed[key]) throw new Error(`${key} is not in ${SRC}`);
  files[file] = packed[key];
}
for (const [name, buf] of Object.entries(files)) {
  writeFileSync(join(OUT, `${name}.glb`), buf);
  console.log(`${name}.glb`.padEnd(12), `${(buf.length / 1024).toFixed(0)} KB`);
}
