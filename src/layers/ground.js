// Flat layers: sea, land + land-use tints, inland water, piers.
// They are all coplanar at y = 0 and never write depth; draw order comes from renderOrder
// (and from triangle order inside the merged land mesh), so there is no z-fighting at any range.
import * as THREE from 'three';
import { NOISE } from '../glsl.js';
import { buildRibbons, fixWindingUp } from './ribbons.js';

// day-time albedo per land class, in paint order (bottom -> top)
const LAND_PAINT = [
  ['land', '#bcb7a3'], ['residential', '#c6c0ae'], ['commercial', '#cac2b5'], ['industrial', '#b6b7b9'],
  ['construction', '#c6b792'], ['farmland', '#a9bb7c'], ['airport', '#b5bfa6'], ['apron', '#a6a9ae'],
  ['grass', '#8fbb6c'], ['golf', '#7fb863'], ['golfgreen', '#6cc765'], ['forest', '#52914f'], ['mangrove', '#418052'], ['sand', '#e6d5a4'],
];
export const ORDER = { sea: 10, land: 11, water: 12, pier: 13, roads: 14 };

const WATER_VERT = /* glsl */ `
varying vec3 vW;
void main(){ vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }`;
const WATER_FRAG = /* glsl */ `
uniform vec3 uSkyTop, uSkyHor, uFogColor, uSunDir, uMoonDir, uSunColor, uWaterDeep, uTint;
uniform float uTime, uNight, uSunE, uFogDensity, uCalm;
varying vec3 vW;
${NOISE}
void main(){
  vec3 toCam = cameraPosition - vW; float dist = length(toCam); vec3 V = toCam / dist;
  vec2 p = vW.xz; float t = uTime;
  // layered moving swell; flattened with distance so the horizon stays clean
  vec2 g = vnoised(p * 0.0045 + vec2(t * 0.020, t * 0.012)).yz * 0.8;
  g += vnoised(p * 0.013 + vec2(-t * 0.045, t * 0.030)).yz * 0.9;
  g += vnoised(p * 0.041 + vec2(t * 0.080, -t * 0.060)).yz * 0.7 * (1.0 - smoothstep(3000.0, 14000.0, dist));
  g += vnoised(p * 0.130 + vec2(-t * 0.150, -t * 0.110)).yz * 0.55 * (1.0 - smoothstep(800.0, 5000.0, dist));
  float amp = 0.13 * uCalm * mix(1.0, 0.3, smoothstep(1500.0, 16000.0, dist));
  vec3 N = normalize(vec3(-g.x * amp, 1.0, -g.y * amp));
  vec3 R = reflect(-V, N); R.y = abs(R.y);
  float fres = 0.025 + 0.975 * pow(1.0 - max(dot(N, V), 0.0), 5.0);
  vec3 sky = mix(uSkyHor, uSkyTop, pow(R.y, 0.45));
  float depthTone = 0.75 + 0.5 * vnoise(p * 0.0007);
  vec3 body = uWaterDeep * uTint * depthTone;
  vec3 col = mix(body, sky, min(fres * 0.85 + 0.14, 1.0)); // rough-sea sky diffuse keeps the water in key with the sky
  // sun glitter path / moon glitter
  float sunUp = smoothstep(-0.06, 0.04, uSunE);
  float sd = max(dot(R, uSunDir), 0.0);
  col += uSunColor * sunUp * (pow(sd, 420.0) * 9.0 + pow(sd, 48.0) * 0.45 + pow(sd, 7.0) * 0.06);
  float md = max(dot(R, uMoonDir), 0.0);
  col += vec3(0.62, 0.72, 1.0) * uNight * (pow(md, 320.0) * 0.55 + pow(md, 40.0) * 0.022);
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

export function buildGround(data, env) {
  const group = new THREE.Group();
  const U = env.uniforms;
  const core = data.meta.core;

  // ---- sea
  const waterMat = (tint, calm) => new THREE.ShaderMaterial({
    vertexShader: WATER_VERT, fragmentShader: WATER_FRAG, fog: false,
    uniforms: { ...U, uTint: { value: new THREE.Color(...tint) }, uCalm: { value: calm } },
  });
  const seaGeo = new THREE.PlaneGeometry(900000, 900000).rotateX(-Math.PI / 2);
  group.add(flat(new THREE.Mesh(seaGeo, waterMat([1, 1, 1], 1)), ORDER.sea));

  // ---- land + land-use, merged into one mesh in paint order
  let nv = 0, ni = 0;
  for (const [cls] of LAND_PAINT) { nv += data.get(`area_${cls}_xy`).length / 2; ni += data.get(`area_${cls}_idx`).length; }
  const xy = new Float32Array(nv * 2), idx = new Uint32Array(ni), col = new Float32Array(nv * 3);
  let vo = 0, io = 0; const tmp = new THREE.Color();
  for (const [cls, hex] of LAND_PAINT) {
    const cxy = data.get(`area_${cls}_xy`), cidx = data.get(`area_${cls}_idx`);
    xy.set(cxy, vo * 2); tmp.set(hex);
    for (let i = 0; i < cxy.length / 2; i++) { col[(vo + i) * 3] = tmp.r; col[(vo + i) * 3 + 1] = tmp.g; col[(vo + i) * 3 + 2] = tmp.b; }
    for (let i = 0; i < cidx.length; i++) idx[io + i] = cidx[i] + vo;
    vo += cxy.length / 2; io += cidx.length;
  }
  const landMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.96, metalness: 0 });
  landMat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, { uNight: U.uNight, uCore: { value: new THREE.Vector4(core.x0, core.z0, core.x1, core.z1) } });
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWPos;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWPos; uniform float uNight; uniform vec4 uCore;\n${NOISE}`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        vec2 gp = vWPos.xz;
        // 0 inside the detailed core, 1 in the surrounding metropolitan area
        vec2 dOut = max(max(uCore.xy - gp, gp - uCore.zw), 0.0);
        float outside = smoothstep(0.0, 900.0, length(dOut));
        float macro = fbm(gp * 0.00035);
        float grain = vnoise(gp * 0.06);
        diffuseColor.rgb *= 0.84 + 0.24 * macro + 0.07 * grain;
        // distant metro area: patchwork of roofs and green
        vec3 metro = mix(vec3(0.60, 0.57, 0.52), vec3(0.45, 0.56, 0.40), smoothstep(0.42, 0.62, fbm(gp * 0.0011 + 7.0)));
        diffuseColor.rgb = mix(diffuseColor.rgb, metro * (0.85 + 0.3 * vnoise(gp * 0.012)), outside * 0.85);`)
      .replace('#include <emissivemap_fragment>', /* glsl */ `#include <emissivemap_fragment>
        // night: procedural city lights for the metro area beyond the modelled core
        float urban = smoothstep(0.34, 0.62, fbm(gp * 0.0011 + 7.0) * 0.6 + fbm(gp * 0.00028 + 3.0) * 0.5);
        vec2 lc = gp / 38.0 + vnoise(gp * 0.02) * 0.9; vec2 lf = fwidth(gp / 38.0);
        float lod = 1.0 - smoothstep(0.35, 1.2, max(lf.x, lf.y));
        float lr = hash12(floor(lc));
        float dot_ = smoothstep(0.30, 0.04, length(fract(lc) - 0.5)) * step(0.70, lr);
        vec3 lcol = mix(vec3(1.0, 0.62, 0.28), vec3(1.0, 0.86, 0.66), hash12(floor(lc) + 5.0));
        totalEmissiveRadiance += lcol * urban * outside * uNight * mix(0.035, dot_ * 0.9, lod);`);
  };
  const land = flat(new THREE.Mesh(upNormals(flatGeometry(xy, idx, col)), landMat), ORDER.land);
  land.receiveShadow = true;
  group.add(land);

  // ---- inland water: lakes / rivers / canals (+ fish ponds, greener)
  const lines = { meta: data.get('lineMeta'), xy: data.get('lineXY') };
  const riverRibbon = buildRibbons(lines, (cls) => cls >= 10 && cls <= 12, {});
  const wxy = data.get('area_water_xy'), widx = data.get('area_water_idx');
  const allXY = new Float32Array(wxy.length + riverRibbon.xz.length), allIdx = new Uint32Array(widx.length + riverRibbon.index.length);
  allXY.set(wxy); allXY.set(riverRibbon.xz, wxy.length); allIdx.set(widx);
  for (let i = 0; i < riverRibbon.index.length; i++) allIdx[widx.length + i] = riverRibbon.index[i] + wxy.length / 2;
  group.add(flat(new THREE.Mesh(flatGeometry(allXY, allIdx), waterMat([0.85, 1.12, 1.0], 0.55)), ORDER.water));
  group.add(flat(new THREE.Mesh(flatGeometry(data.get('area_pond_xy'), data.get('area_pond_idx')), waterMat([0.75, 1.25, 0.85], 0.3)), ORDER.water));

  // ---- piers / breakwaters / bridge decks
  const pierRibbon = buildRibbons(lines, (cls) => cls === 30, {});
  const pxy = data.get('area_pier_xy'), pidx = data.get('area_pier_idx');
  const pAllXY = new Float32Array(pxy.length + pierRibbon.xz.length), pAllIdx = new Uint32Array(pidx.length + pierRibbon.index.length);
  pAllXY.set(pxy); pAllXY.set(pierRibbon.xz, pxy.length); pAllIdx.set(pidx);
  for (let i = 0; i < pierRibbon.index.length; i++) pAllIdx[pidx.length + i] = pierRibbon.index[i] + pxy.length / 2;
  const pier = flat(new THREE.Mesh(upNormals(flatGeometry(pAllXY, pAllIdx)), new THREE.MeshStandardMaterial({ color: '#c9c3b4', roughness: 0.95 })), ORDER.pier);
  pier.receiveShadow = true;
  group.add(pier);

  return group;
}
