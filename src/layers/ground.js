// Flat layers: sea, land + land-use surfaces, inland water, piers.
// They are all coplanar at y = 0 and never write depth; draw order comes from renderOrder
// (and from triangle order inside the merged land mesh), so there is no z-fighting at any range.
// Every surface samples the baked site map (src/sitemap.js) for contact shading, shorelines and
// street light spilling onto the ground at night.
import * as THREE from 'three';
import { NOISE } from '../glsl.js';
import { SITE_GLSL } from '../sitemap.js';
import { buildRibbons, fixWindingUp } from './ribbons.js';

// day-time albedo per land class, in paint order (bottom -> top). The shader replaces these with
// procedural surfaces; the colours remain as the far-distance average and for the metro fallback.
const LAND_PAINT = [
  ['land', '#a9a38f'], ['residential', '#a8a399'], ['commercial', '#aca79e'], ['industrial', '#9fa0a0'],
  ['construction', '#a79a7c'], ['farmland', '#8c9a64'], ['airport', '#97a184'], ['apron', '#9a9b9c'],
  ['grass', '#6f9152'], ['golf', '#5f8f48'], ['golfgreen', '#62a24c'], ['forest', '#3c6a3a'], ['mangrove', '#36603c'], ['sand', '#cdbd95'],
];
export const ORDER = { sea: 10, land: 11, water: 12, pier: 13, roads: 14 };

// ------------------------------------------------------------------ water
const WATER_VERT = /* glsl */ `
attribute float aRnd;
varying vec3 vW; varying float vRnd;
void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vRnd = aRnd; gl_Position = projectionMatrix * viewMatrix * w; }`;
const WATER_FRAG = /* glsl */ `
uniform vec3 uSkyTop, uSkyHor, uFogColor, uSunDir, uMoonDir, uSunColor, uWaterDeep;
uniform float uTime, uNight, uSunE, uFogDensity, uKind;
varying vec3 vW; varying float vRnd;
${NOISE}
${SITE_GLSL}
void main(){
  vec3 toCam = cameraPosition - vW; float dist = length(toCam); vec3 V = toCam / dist;
  vec2 p = vW.xz; float t = uTime;
  float sea = step(uKind, 0.5), pond = step(1.5, uKind), river = 1.0 - sea - pond;
  vec4 site = siteAt(p);
  vec2 suv = (p - uSite.xy) * uSite.zw;
  float edgeW = smoothstep(0.0, 0.05, min(min(suv.x, 1.0 - suv.x), min(suv.y, 1.0 - suv.y)));
  float landNear = mix(0.25, site.a, edgeW);   // ~0 open sea, ~0.5 at the coast
  float shore = site.b * edgeW;                 // narrow: 0.5 at the waterline, 0 ~20 m out

  // ripples: fine, short-crested, fading with distance (no large colour blotches)
  float fwP = length(fwidth(p));
  vec2 g = vnoised(p * 0.011 + vec2(t * 0.030, t * 0.018)).yz * 0.55;
  g += vnoised(p * 0.037 + vec2(-t * 0.060, t * 0.045)).yz * 0.70;
  g += vnoised(p * 0.110 + vec2(t * 0.110, -t * 0.085)).yz * 0.60 * (1.0 - smoothstep(0.6, 3.0, fwP));
  g += vnoised(p * 0.330 + vec2(-t * 0.230, -t * 0.170)).yz * 0.45 * (1.0 - smoothstep(0.2, 1.0, fwP));
  float amp = mix(mix(0.11, 0.045, river), 0.018, pond) * mix(1.0, 0.35, smoothstep(1500.0, 16000.0, dist));
  vec3 N = normalize(vec3(-g.x * amp, 1.0, -g.y * amp));
  vec3 R = reflect(-V, N); R.y = abs(R.y);
  float fres = 0.02 + 0.98 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  vec3 sky = mix(uSkyHor, uSkyTop, pow(R.y, 0.45));

  // body colour. Daylight scale follows the time-of-day water key.
  float dayL = dot(uWaterDeep, vec3(0.3, 0.55, 0.15)) / 0.075;
  // sea: Jakarta Bay is turbid - olive/brown-green along the coast, clearing to teal-blue offshore
  float turb = smoothstep(0.015, 0.42, landNear);
  vec3 deep = uWaterDeep * (0.92 + 0.08 * vnoise(p * 0.0011));
  vec3 coastal = vec3(0.060, 0.085, 0.060) * dayL;
  vec3 seaBody = mix(deep, coastal, turb);
  seaBody = mix(seaBody, vec3(0.105, 0.110, 0.075) * dayL, smoothstep(0.18, 0.48, shore) * 0.7); // silty shallows
  // rivers, canals and lakes: murky green-brown
  vec3 riverBody = mix(vec3(0.085, 0.125, 0.060), vec3(0.115, 0.125, 0.065), vRnd) * dayL;
  // fish ponds: each pond its own colour
  vec3 pc0 = vec3(0.030, 0.060, 0.032), pc1 = vec3(0.070, 0.066, 0.040), pc2 = vec3(0.028, 0.058, 0.060), pc3 = vec3(0.060, 0.085, 0.030);
  float r = vRnd * 4.0;
  vec3 pondBody = (r < 1.0 ? pc0 : r < 2.0 ? pc1 : r < 3.0 ? pc2 : pc3) * (0.8 + 0.4 * fract(vRnd * 7.31)) * dayL;
  pondBody *= 0.92 + 0.12 * vnoise(p * 0.08);
  vec3 body = seaBody * sea + riverBody * river + pondBody * pond;
  float skyK = mix(mix(0.80, 0.55, river), 0.40, pond);
  vec3 col = mix(body, sky, min(fres * skyK + 0.06, 1.0));

  // surf: a broken white line at the waterline and foam streaks just off it (sea only)
  float bands = sin(shore * 46.0 - t * 1.4 + vnoise(p * 0.05) * 5.0);
  float foamN = vnoise(p * 0.21 + vec2(t * 0.05, -t * 0.04));
  float foam = smoothstep(0.30, 0.46, shore) * smoothstep(0.3, 0.6, foamN + 0.15)
             + smoothstep(0.08, 0.30, shore) * smoothstep(0.55, 1.0, bands) * smoothstep(0.45, 0.8, foamN) * 0.55;
  vec3 foamC = vec3(0.70, 0.72, 0.70) * (dayL * 0.85 + 0.03);
  col = mix(col, foamC, clamp(foam, 0.0, 1.0) * sea * 0.85);

  // sun glitter path / moon glitter
  float sunUp = smoothstep(-0.06, 0.04, uSunE);
  float sd = max(dot(R, uSunDir), 0.0);
  col += uSunColor * sunUp * (pow(sd, 420.0) * 9.0 + pow(sd, 48.0) * 0.45 + pow(sd, 7.0) * 0.06) * mix(1.0, 0.55, pond);
  float md = max(dot(R, uMoonDir), 0.0);
  col += vec3(0.62, 0.72, 1.0) * uNight * (pow(md, 320.0) * 0.45 + pow(md, 40.0) * 0.012);
  // night: street lights reflected in canals and along the waterfront, broken by the ripples
  float glint = 0.55 + 0.45 * sin(dot(g, vec2(3.1, 2.3)) * 2.0 + p.x * 0.4);
  col += vec3(1.0, 0.70, 0.40) * site.g * site.g * glint * uNight * mix(0.9, 0.5, sea) * (0.4 + fres);

  float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
  gl_FragColor = vec4(mix(col, uFogColor, fog), 1.0);
}`;

function flatGeometry(xy, idx, colors) {
  const g = new THREE.BufferGeometry();
  fixWindingUp(xy, idx);
  const pos = new Float32Array((xy.length / 2) * 3);
  for (let i = 0, j = 0; i < xy.length; i += 2, j += 3) { pos[j] = xy[i]; pos[j + 2] = xy[i + 1]; }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  if (colors) g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  return g;
}
function upNormals(g) {
  const n = new Float32Array(g.attributes.position.count * 3);
  for (let i = 1; i < n.length; i += 3) n[i] = 1;
  g.setAttribute('normal', new THREE.BufferAttribute(n, 3));
  return g;
}
function flat(mesh, order) {
  mesh.renderOrder = order; mesh.material.depthWrite = false; mesh.frustumCulled = false; mesh.matrixAutoUpdate = false;
  return mesh;
}
/** one random value per connected polygon (polygons never share vertices in the packed data) */
function polygonRandom(nVerts, idx, seed) {
  const parent = new Int32Array(nVerts); for (let i = 0; i < nVerts; i++) parent[i] = i;
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  for (let i = 0; i < idx.length; i += 3) { const a = find(idx[i]), b = find(idx[i + 1]), c = find(idx[i + 2]); parent[b] = a; parent[c] = a; }
  const out = new Float32Array(nVerts);
  for (let i = 0; i < nVerts; i++) { const r = find(i); out[i] = ((Math.imul(r + seed, 2654435761) >>> 0) % 10007) / 10007; }
  return out;
}

// ------------------------------------------------------------------ land surface
const LAND_GLSL = /* glsl */ `
vec3 S(vec3 c){ return c * c; } // authoring sRGB -> linear (gamma 2)
mat2 rot2(float a){ float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
// stripes of width w with anti-aliasing; returns 0..1 (1 = stripe)
float aaLine(float x, float w, float fw){ return 1.0 - smoothstep(w * 0.5 - fw, w * 0.5 + fw, abs(x)); }
`;

export function buildGround(data, env, site) {
  const group = new THREE.Group();
  const U = env.uniforms;
  const core = data.meta.core;

  // ---- sea
  const waterMat = (kind) => new THREE.ShaderMaterial({
    vertexShader: WATER_VERT, fragmentShader: WATER_FRAG, fog: false,
    uniforms: { ...U, ...site.uniforms, uKind: { value: kind } },
  });
  const seaGeo = new THREE.PlaneGeometry(900000, 900000).rotateX(-Math.PI / 2);
  seaGeo.setAttribute('aRnd', new THREE.BufferAttribute(new Float32Array(seaGeo.attributes.position.count), 1));
  group.add(flat(new THREE.Mesh(seaGeo, waterMat(0)), ORDER.sea));

  // ---- land + land-use, merged into one mesh in paint order, with a per-vertex class id
  let nv = 0, ni = 0;
  for (const [cls] of LAND_PAINT) { nv += data.get(`area_${cls}_xy`).length / 2; ni += data.get(`area_${cls}_idx`).length; }
  const xy = new Float32Array(nv * 2), idx = new Uint32Array(ni), col = new Float32Array(nv * 3), cid = new Float32Array(nv);
  let vo = 0, io = 0; const tmp = new THREE.Color();
  LAND_PAINT.forEach(([cls, hex], ci) => {
    const cxy = data.get(`area_${cls}_xy`), cidx = data.get(`area_${cls}_idx`);
    xy.set(cxy, vo * 2); tmp.set(hex);
    for (let i = 0; i < cxy.length / 2; i++) { col[(vo + i) * 3] = tmp.r; col[(vo + i) * 3 + 1] = tmp.g; col[(vo + i) * 3 + 2] = tmp.b; cid[vo + i] = ci; }
    for (let i = 0; i < cidx.length; i++) idx[io + i] = cidx[i] + vo;
    vo += cxy.length / 2; io += cidx.length;
  });
  const landGeo = upNormals(flatGeometry(xy, idx, col));
  landGeo.setAttribute('aCls', new THREE.BufferAttribute(cid, 1));
  const landMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0 });
  landMat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, site.uniforms, { uNight: U.uNight, uCore: { value: new THREE.Vector4(core.x0, core.z0, core.x1, core.z1) } });
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float aCls; varying vec3 vWPos; varying float vCls;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz; vCls = aCls;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWPos; varying float vCls; uniform float uNight; uniform vec4 uCore;\n${NOISE}\n${SITE_GLSL}\n${LAND_GLSL}`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        vec2 gp = vWPos.xz;
        vec4 site = siteAt(gp);
        float cls = floor(vCls + 0.5);
        float fw = length(fwidth(gp));                 // metres per pixel
        float lodF = 1.0 - smoothstep(0.5, 2.2, fw);   // sub-metre detail
        float lodM = 1.0 - smoothstep(3.0, 14.0, fw);  // ~5 m detail
        float macro = fbm(gp * 0.0021);
        float n1 = mix(0.5, vnoise(gp * 0.11), lodM), n2 = mix(0.5, vnoise(gp * 0.53 + 3.1), lodF), n3 = vnoise(gp * 0.017 + 7.0);
        float built = clamp(site.r * 2.4 + site.g * 0.9, 0.0, 1.0);
        vec3 avg = diffuseColor.rgb;
        vec3 c = avg;

        // --- bare reclaimed land / scrub / dirt (also the fill between unclassified buildings)
        vec3 dirt = S(vec3(0.60, 0.53, 0.42)), dry = S(vec3(0.63, 0.61, 0.46)), scrub = S(vec3(0.37, 0.45, 0.27)), sandc = S(vec3(0.74, 0.69, 0.58));
        // natural ground at three scales: ~80 m patches, ~10 m clumps, sub-metre grain (all smooth, no blocks)
        float d1 = fbm(gp * 0.012 + 1.3);
        float d2 = mix(0.5, fbm(gp * 0.09 + 5.0), lodM);
        float d3 = mix(0.5, vnoise(gp * 0.7 + 2.0) * 0.5 + vnoise(gp * 2.3 + 8.0) * 0.5, lodF);
        float vegF = d1 * 0.62 + d2 * 0.38 + (d3 - 0.5) * 0.10;
        float veg = smoothstep(0.46, 0.60, vegF);
        vec3 soil = mix(sandc, dirt, smoothstep(0.35, 0.70, n3));
        soil = mix(soil, dry, smoothstep(0.40, 0.75, d2) * 0.5) * (0.86 + 0.24 * d3);
        vec3 grassC = mix(S(vec3(0.42, 0.48, 0.28)), S(vec3(0.56, 0.56, 0.37)), smoothstep(0.30, 0.70, d2)); // green <-> dry grass
        grassC *= 0.80 + 0.32 * d3;
        grassC = mix(grassC, scrub * (0.85 + 0.25 * d3), smoothstep(0.62, 0.80, vegF) * 0.7);              // shrubs
        vec3 bare = mix(soil, grassC, veg);
        float tq = abs(fract((dot(gp, vec2(0.83, 0.55)) + vnoise(gp * 0.012) * 70.0) / 19.0) - 0.5) * 19.0;
        bare *= 1.0 - 0.13 * lodF * aaLine(tq - 0.9, 0.5, fw) * step(0.6, vnoise(gp * 0.004 + 9.0)) * (1.0 - veg); // tyre tracks

        // --- urban hardstanding: concrete slabs, small garden patches between houses
        vec3 pave = S(vec3(0.56, 0.55, 0.52)) * (0.90 + 0.14 * n2) * (0.94 + 0.1 * n1);
        vec2 sg = abs(fract(gp / 3.0) - 0.5) * 3.0;
        pave *= 1.0 - 0.14 * lodF * (1.0 - smoothstep(0.0, 0.05 + fw * 0.6, min(sg.x, sg.y)));
        float yard = smoothstep(0.56, 0.74, vnoise(gp * 0.075 + 11.0)) * (1.0 - smoothstep(0.35, 0.8, site.r));
        pave = mix(pave, S(vec3(0.36, 0.47, 0.28)) * (0.8 + 0.35 * n1), yard * 0.75 * mix(0.6, 1.0, lodM));

        if (cls < 0.5) {            // land: natural unless surrounded by buildings / streets
          c = mix(bare, pave, smoothstep(0.25, 0.75, built));
        } else if (cls < 1.5) {     // residential
          c = mix(bare, pave, 0.55 + 0.45 * smoothstep(0.05, 0.5, built));
        } else if (cls < 2.5) {     // commercial: paving + car parks with bay markings
          vec3 lot = S(vec3(0.42, 0.42, 0.42)) * (0.9 + 0.15 * n2);
          vec2 bay = gp * rot2(0.0) / vec2(2.6, 11.0);
          float bayLine = aaLine(fract(bay.x) - 0.5, 0.12 / 2.6, fw / 2.6) * step(0.12, fract(bay.y)) * step(fract(bay.y), 0.45);
          lot = mix(lot, S(vec3(0.85)), bayLine * lodF * 0.8);
          c = mix(pave * 1.04, lot, smoothstep(0.5, 0.65, vnoise(gp * 0.012 + 4.0)) * (1.0 - smoothstep(0.2, 0.6, site.r)));
        } else if (cls < 3.5) {     // industrial: dark concrete, oil and rust stains
          c = S(vec3(0.55, 0.55, 0.54)) * (0.86 + 0.2 * n2) * (1.0 - 0.18 * smoothstep(0.55, 0.8, vnoise(gp * 0.05 + 2.0)));
          c = mix(c, S(vec3(0.52, 0.46, 0.38)), smoothstep(0.6, 0.85, n3) * 0.35);
        } else if (cls < 4.5) {     // construction: raw earth, graded pads, puddles of standing water
          c = mix(dirt * (0.9 + 0.2 * n2), sandc, smoothstep(0.3, 0.7, macro));
          c *= 1.0 - 0.1 * lodF * aaLine(tq - 0.9, 0.6, fw);
          c = mix(c, S(vec3(0.30, 0.33, 0.30)), smoothstep(0.72, 0.8, vnoise(gp * 0.02 + 5.0)) * 0.7);
        } else if (cls < 5.5) {     // farmland: rectangular plots with furrows
          vec2 q = gp * rot2(0.35 + 0.4 * step(0.5, hash12(floor(gp / 600.0))));
          vec2 plot = floor(q / vec2(70.0, 34.0)); float pr = hash12(plot);
          vec3 crop = pr < 0.35 ? S(vec3(0.42, 0.55, 0.28)) : pr < 0.6 ? S(vec3(0.58, 0.60, 0.38)) : pr < 0.8 ? S(vec3(0.55, 0.47, 0.35)) : S(vec3(0.33, 0.48, 0.25));
          float furrow = 0.5 + 0.5 * sin(q.y * 6.2832 / 1.3);
          crop *= 1.0 - 0.10 * furrow * lodF;
          vec2 pf = abs(fract(q / vec2(70.0, 34.0)) - 0.5) * vec2(70.0, 34.0);
          float bund = 1.0 - smoothstep(34.0, 34.6 + fw, max(pf.x * 2.0 - 36.0, pf.y * 2.0));
          c = mix(S(vec3(0.45, 0.50, 0.32)), crop * (0.9 + 0.15 * n1), bund);
        } else if (cls < 6.5) {     // airport infield: mown grass
          c = S(vec3(0.50, 0.58, 0.38)) * (0.9 + 0.15 * n1);
        } else if (cls < 7.5) {     // apron: 7.5 m concrete slabs
          vec2 sl = abs(fract(gp / 7.5) - 0.5) * 7.5;
          c = S(vec3(0.68, 0.68, 0.66)) * (0.92 + 0.1 * n2) * (1.0 - 0.2 * lodF * (1.0 - smoothstep(0.0, 0.08 + fw * 0.6, min(sl.x, sl.y))));
          c *= 1.0 - 0.15 * smoothstep(0.6, 0.85, vnoise(gp * 0.03));
        } else if (cls < 8.5) {     // parks / grass
          c = mix(S(vec3(0.38, 0.47, 0.27)), S(vec3(0.48, 0.52, 0.32)), smoothstep(0.3, 0.7, d2)) * (0.84 + 0.28 * d3) * (0.92 + 0.12 * n1);
          c = mix(c, S(vec3(0.56, 0.53, 0.42)) * (0.9 + 0.2 * d3), smoothstep(0.66, 0.8, vnoise(gp * 0.04 + 8.0)) * 0.45); // worn patches
        } else if (cls < 9.5) {     // golf rough
          c = S(vec3(0.33, 0.42, 0.24)) * (0.84 + 0.24 * d2) * (0.9 + 0.2 * d3);
        } else if (cls < 10.5) {    // fairways / greens: mowing stripes
          float stripe = step(0.5, fract(dot(gp, vec2(0.6, 0.8)) / 16.0));
          c = S(vec3(0.38, 0.50, 0.27)) * (0.95 + 0.08 * stripe * lodM) * (0.94 + 0.1 * d3);
        } else if (cls < 12.5) {    // forest / mangrove canopy: clumped crowns with dark gaps
          vec2 cc = gp / 6.5 + vnoise(gp * 0.05) * 1.2; vec2 ci = floor(cc), cf = fract(cc) - 0.5;
          float crownSh = 1.0 - smoothstep(0.15, 0.55, length(cf - vec2(0.08, -0.08)));
          vec3 leaf = cls < 11.5 ? S(vec3(0.27, 0.42, 0.22)) : S(vec3(0.24, 0.37, 0.22));
          leaf *= 0.75 + 0.35 * hash12(ci);
          c = leaf * mix(0.85, 0.62 + 0.48 * crownSh, lodM);
        } else {                    // sand: beaches and bunkers
          c = S(vec3(0.80, 0.75, 0.62)) * (0.92 + 0.1 * n2);
        }
        // contact shading around buildings (blurred footprints)
        c *= 1.0 - 0.30 * smoothstep(0.04, 0.55, site.r);
        // fall back to the average far away to keep large areas calm
        c = mix(c, avg * (0.9 + 0.2 * macro), smoothstep(30.0, 90.0, fw) * 0.6);

        // distant metro area beyond the modelled core: patchwork of roofs and green
        vec2 dOut = max(max(uCore.xy - gp, gp - uCore.zw), 0.0);
        float outside = smoothstep(0.0, 900.0, length(dOut));
        vec3 metro = mix(S(vec3(0.66, 0.62, 0.57)), S(vec3(0.50, 0.58, 0.44)), smoothstep(0.42, 0.62, fbm(gp * 0.0011 + 7.0)));
        diffuseColor.rgb = mix(c, metro * (0.85 + 0.3 * vnoise(gp * 0.012)), outside * 0.85);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = 0.95;')
      .replace('#include <emissivemap_fragment>', /* glsl */ `#include <emissivemap_fragment>
        // night: street light spilling onto the ground (site map g) - sodium near arterials, whiter on side streets
        vec3 lampC = mix(vec3(1.0, 0.78, 0.52), vec3(1.0, 0.62, 0.32), smoothstep(0.25, 0.55, site.g));
        totalEmissiveRadiance += diffuseColor.rgb * lampC * (site.g * 2.4 + site.g * site.g * 3.0) * uNight;
        // night: procedural city lights for the metro area beyond the modelled core
        float urban = smoothstep(0.34, 0.62, fbm(gp * 0.0011 + 7.0) * 0.6 + fbm(gp * 0.00028 + 3.0) * 0.5);
        vec2 lc = gp / 38.0 + vnoise(gp * 0.02) * 0.9; vec2 lf = fwidth(gp / 38.0);
        float lod = 1.0 - smoothstep(0.35, 1.2, max(lf.x, lf.y));
        float lr = hash12(floor(lc));
        float dot_ = smoothstep(0.30, 0.04, length(fract(lc) - 0.5)) * step(0.70, lr);
        vec3 lcol = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.86, 0.66), hash12(floor(lc) + 5.0));
        totalEmissiveRadiance += lcol * urban * outside * uNight * mix(0.035, dot_ * 0.9, lod);`);
  };
  const land = flat(new THREE.Mesh(landGeo, landMat), ORDER.land);
  land.receiveShadow = true;
  group.add(land);

  // ---- inland water: lakes / rivers / canals, and fish ponds - each with its own water colour
  const lines = { meta: data.get('lineMeta'), xy: data.get('lineXY') };
  const riverRibbon = buildRibbons(lines, (cls) => cls >= 10 && cls <= 12, {});
  const wxy = data.get('area_water_xy'), widx = data.get('area_water_idx');
  const allXY = new Float32Array(wxy.length + riverRibbon.xz.length), allIdx = new Uint32Array(widx.length + riverRibbon.index.length);
  allXY.set(wxy); allXY.set(riverRibbon.xz, wxy.length); allIdx.set(widx);
  for (let i = 0; i < riverRibbon.index.length; i++) allIdx[widx.length + i] = riverRibbon.index[i] + wxy.length / 2;
  const waterGeo = flatGeometry(allXY, allIdx);
  waterGeo.setAttribute('aRnd', new THREE.BufferAttribute(polygonRandom(allXY.length / 2, allIdx, 11), 1));
  const water = flat(new THREE.Mesh(waterGeo, waterMat(1)), ORDER.water);
  group.add(water);
  const pxy0 = data.get('area_pond_xy'), pidx0 = data.get('area_pond_idx');
  const pondGeo = flatGeometry(pxy0, pidx0);
  pondGeo.setAttribute('aRnd', new THREE.BufferAttribute(polygonRandom(pxy0.length / 2, pidx0, 3), 1));
  const ponds = flat(new THREE.Mesh(pondGeo, waterMat(2)), ORDER.water);
  group.add(ponds);

  // ---- piers / breakwaters / bridge decks
  const pierRibbon = buildRibbons(lines, (cls) => cls === 30, {});
  const pxy = data.get('area_pier_xy'), pidx = data.get('area_pier_idx');
  const pAllXY = new Float32Array(pxy.length + pierRibbon.xz.length), pAllIdx = new Uint32Array(pidx.length + pierRibbon.index.length);
  pAllXY.set(pxy); pAllXY.set(pierRibbon.xz, pxy.length); pAllIdx.set(pidx);
  for (let i = 0; i < pierRibbon.index.length; i++) pAllIdx[pidx.length + i] = pierRibbon.index[i] + pxy.length / 2;
  const pier = flat(new THREE.Mesh(upNormals(flatGeometry(pAllXY, pAllIdx)), new THREE.MeshStandardMaterial({ color: '#a9a69e', roughness: 0.95 })), ORDER.pier);
  pier.receiveShadow = true;
  group.add(pier);

  group.userData = { land, water: [water, ponds] };
  return group;
}
