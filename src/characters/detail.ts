import * as THREE from "three";

/**
 * Surface detail without textures or UVs, after Sworn Steel: a procedural
 * height field and colour variation in the mesh's rest space, so it moves
 * with a skinned surface. The height field bends the normal (bump), the
 * colour noise breaks up flat albedo, and roughness varies with it.
 */
export type DetailKind = "skin" | "leather" | "cloth" | "hair" | "fur" | "wood";
const KIND: Record<DetailKind, number> = { skin: 0, leather: 1, cloth: 3, hair: 6, fur: 7, wood: 8 };

const GLSL = /* glsl */ `
varying vec3 vRest;
uniform float uScale, uBump, uColVar, uRoughVar;
float dh3(vec3 p){p=fract(p*0.3183099+vec3(0.11,0.17,0.13));p*=17.0;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float dvn(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.0-2.0*f);
  return mix(mix(mix(dh3(i),dh3(i+vec3(1,0,0)),f.x),mix(dh3(i+vec3(0,1,0)),dh3(i+vec3(1,1,0)),f.x),f.y),
             mix(mix(dh3(i+vec3(0,0,1)),dh3(i+vec3(1,0,1)),f.x),mix(dh3(i+vec3(0,1,1)),dh3(i+vec3(1,1,1)),f.x),f.y),f.z);}
float dLod(float fw){return clamp(1.5-fw*2.5,0.0,1.0);}
float dfbm(vec3 p,float fw){float s=0.0,a=0.5;for(int i=0;i<4;i++){s+=a*(dvn(p)-0.5)*dLod(fw);p=p*2.07+vec3(11.3,7.1,3.7);fw*=2.07;a*=0.5;}return s;}
float dHeight(vec3 p,float fw){
#if DKIND==0
  return dfbm(p*38.0,fw*38.0)*0.0011+dfbm(p*150.0,fw*150.0)*0.0003;
#elif DKIND==1
  return dfbm(p*50.0,fw*50.0)*0.0012+dfbm(p*190.0,fw*190.0)*0.0004;
#elif DKIND==3
  // a woven twill: fine diagonal ribs over a soft lumpy nap
  return dfbm(p*32.0,fw*32.0)*0.0012+sin((p.x+p.y+p.z)*900.0)*0.00018*dLod(fw*150.0)+dfbm(p*130.0,fw*130.0)*0.0004;
#elif DKIND==6
  return (dvn(vec3(p.x*600.0,p.y*28.0,p.z*600.0))-0.5)*0.0007*dLod(fw*600.0)+dfbm(p*70.0,fw*70.0)*0.0012;
#elif DKIND==7
  return dfbm(p*80.0,fw*80.0)*0.003+(dvn(p*350.0)-0.5)*0.0008*dLod(fw*350.0);
#elif DKIND==8
  return sin((p.y*3.0+dfbm(p*vec3(4.0,0.6,4.0),fw*4.0)*2.5)*40.0)*0.0007*dLod(fw*40.0)+dfbm(p*25.0,fw*25.0)*0.0012;
#else
  return 0.0;
#endif
}
float dColor(vec3 p){return dvn(p*8.0)*0.6+dvn(p*33.0)*0.4;}
vec3 dPerturb(vec3 sp,vec3 sn,vec2 dH,float fd){vec3 sx=dFdx(sp),sy=dFdy(sp),r1=cross(sy,sn),r2=cross(sn,sx);float det=dot(sx,r1)*fd;
  vec3 g=sign(det)*(dH.x*r1+dH.y*r2);return normalize(abs(det)*sn-g);}
`;

export interface DetailOptions {
  rough?: number;
  scale?: number;
  bump?: number;
  colVar?: number;
  roughVar?: number;
  side?: THREE.Side;
}

const cache = new Map<string, THREE.MeshStandardMaterial>();

/** A standard material with rest-space detail of the given kind. Shared by colour and options. */
export function detailMat(kind: DetailKind, color: THREE.ColorRepresentation, o: DetailOptions = {}): THREE.MeshStandardMaterial {
  const key = `${kind}|${new THREE.Color(color).getHexString()}|${JSON.stringify(o)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const m = new THREE.MeshStandardMaterial({ color, roughness: o.rough ?? 0.8, metalness: 0, side: o.side ?? THREE.FrontSide });
  addDetail(m, kind, o);
  cache.set(key, m);
  return m;
}

/** Add rest-space detail to an existing material (it keeps its maps). */
export function addDetail(m: THREE.MeshStandardMaterial, kind: DetailKind, o: DetailOptions = {}): void {
  const u = {
    uScale: { value: o.scale ?? 1 },
    uBump: { value: o.bump ?? 1 },
    uColVar: { value: o.colVar ?? 0.12 },
    uRoughVar: { value: o.roughVar ?? 0.25 },
  };
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, u);
    s.vertexShader = s.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vRest;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvRest = position;");
    s.fragmentShader = `#define DKIND ${KIND[kind]}\n` + s.fragmentShader
      .replace("#include <common>", `#include <common>\n${GLSL}`)
      .replace("#include <color_fragment>", `#include <color_fragment>
  float dFW = length(fwidth(vRest)) * uScale;
  float dHgt = dHeight(vRest * uScale, dFW) / uScale;
  float dCV = dColor(vRest * uScale);
  diffuseColor.rgb *= 1.0 + uColVar * (dCV - 0.5) * 2.0;`)
      .replace("#include <roughnessmap_fragment>", "#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor * (1.0 + uRoughVar * (dCV - 0.5) * 2.0), 0.04, 1.0);")
      .replace("#include <normal_fragment_maps>", "#include <normal_fragment_maps>\nnormal = dPerturb(-vViewPosition, normal, vec2(dFdx(dHgt), dFdy(dHgt)) * uBump, faceDirection);");
  };
  m.customProgramCacheKey = () => `detail-${kind}`;
}
