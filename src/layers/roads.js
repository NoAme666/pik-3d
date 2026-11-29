// Road network as flat ribbons with a procedural surface: kerbs and lane markings up close,
// moving traffic, and at night street-light pools, head/tail lights and runway lighting.
import * as THREE from 'three';
import { NOISE } from '../glsl.js';
import { buildRibbons } from './ribbons.js';
import { ORDER } from './ground.js';

const DAY = { 0: '#5d626e', 1: '#646974', 2: '#6d727c', 3: '#777b84', 4: '#82858c', 5: '#939599', 6: '#a3a3a1', 7: '#cdc5b3', 20: '#50535b', 21: '#6f7279' };
// paint order: minor first, motorways last
const PRIORITY = { 21: 0, 20: 1, 6: 2, 7: 3, 5: 4, 4: 5, 3: 6, 2: 7, 1: 8, 0: 9 };

export function buildRoads(data, env) {
  const U = env.uniforms;
  const lines = { meta: data.get('lineMeta'), xy: data.get('lineXY') };
  const rib = buildRibbons(lines, (cls) => cls <= 7 || cls === 20 || cls === 21, {
    priority: (cls, flags) => PRIORITY[cls] + (flags & 8 ? -20 : 0) + (flags & 1 ? 0.5 : 0),
    width: (cls, flags, w) => (flags & 8 ? Math.max(w * 2.2, 26) : w),
  });
  const nv = rib.xz.length / 2;
  const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Float32Array(nv * 3);
  const lut = {}; for (const k in DAY) lut[k] = new THREE.Color(DAY[k]);
  for (let i = 0; i < nv; i++) {
    pos[i * 3] = rib.xz[i * 2]; pos[i * 3 + 2] = rib.xz[i * 2 + 1]; nor[i * 3 + 1] = 1;
    const c = lut[rib.attr[i * 4 + 2]]; col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aRoad', new THREE.BufferAttribute(rib.attr, 4));
  g.setIndex(new THREE.BufferAttribute(rib.index, 1));

  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0, depthWrite: false });
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, { uNight: U.uNight, uTime: U.uTime, uTraffic: U.uTraffic });
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec4 aRoad; varying vec4 vRoad;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRoad = aRoad;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec4 vRoad; uniform float uNight, uTime, uTraffic;\n${NOISE}`)
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        float along = vRoad.x, side = vRoad.y, cls = vRoad.z;
        float oneway = step(1.5, vRoad.w), rnd = fract(vRoad.w);
        float aS = abs(side), fwS = fwidth(side) + 1e-4, fwA = fwidth(along) + 1e-4;
        float isRoad = step(cls, 9.5), isRunway = step(19.5, cls) * step(cls, 20.5), isTaxi = step(20.5, cls);
        float major = step(cls, 2.5), mid = step(2.5, cls) * step(cls, 4.5), minor = step(4.5, cls) * step(cls, 5.5);
        float markLod = 1.0 - smoothstep(0.5, 2.2, fwA);
        // kerb / pavement edge
        float kerb = smoothstep(0.82 - fwS, 0.82 + fwS, aS) * isRoad * step(cls, 5.5);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.42, 0.41, 0.39), kerb * 0.8);
        // centre line: solid on two-way roads, dashed lane line on carriageways
        float centre = (1.0 - smoothstep(0.03, 0.03 + fwS, aS)) * step(fract(along / 10.0), mix(1.0, 0.5, oneway)) * step(cls, 4.5) * isRoad;
        float rwy = isRunway * ((1.0 - smoothstep(0.025, 0.025 + fwS, aS)) * step(fract(along / 60.0), 0.5) + smoothstep(0.90, 0.92, aS) * (1.0 - smoothstep(0.95, 0.97, aS)));
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.80), (centre * 0.75 + rwy * 0.9) * markLod);
        // traffic
        float density = (major * 0.50 + mid * 0.26 + minor * 0.07) * uTraffic;
        float speed = major * 23.0 + mid * 12.0 + minor * 6.5;
        const float spacing = 24.0;
        float laneSide = step(0.0, side);
        float dirS = mix(laneSide * 2.0 - 1.0, 1.0, oneway);
        float cpos = (along * dirS - uTime * speed) / spacing + rnd * 61.0 + laneSide * 0.43;
        float cidx = floor(cpos), cfr = fract(cpos), fwC = fwA / spacing;
        float has = step(hash12(vec2(cidx, rnd * 113.0 + laneSide * 7.0)), density) * isRoad;
        float carLen = 5.2 / spacing;
        float lane = smoothstep(0.16, 0.16 + fwS, aS) * (1.0 - smoothstep(0.60, 0.60 + fwS, aS));
        float body = smoothstep(0.0, fwC, cfr) * (1.0 - smoothstep(carLen, carLen + fwC, cfr)) * lane * has;
        float carLod = 1.0 - smoothstep(0.10, 0.45, fwC);
        float pr = hash12(vec2(cidx * 3.1, rnd * 17.0));
        vec3 paint = mix(vec3(0.88), mix(vec3(0.07), vec3(0.55, 0.08, 0.06), step(0.86, pr)), step(0.52, pr));
        diffuseColor.rgb = mix(diffuseColor.rgb, paint, body * carLod);`)
      .replace('#include <emissivemap_fragment>', /* glsl */ `#include <emissivemap_fragment>
        if (uNight > 0.001) {
          // street-light pools
          float lampSpacing = mix(46.0, 36.0, major);
          float lp = (fract(along / lampSpacing + rnd) - 0.5) * lampSpacing;
          float pool = exp(-lp * lp / 85.0);
          float lampLod = 1.0 - smoothstep(4.0, 15.0, fwA);
          float lampI = major + mid * 0.62 + minor * 0.36 + step(5.5, cls) * 0.10;
          vec3 lampC = mix(vec3(1.0, 0.80, 0.55), vec3(1.0, 0.60, 0.27), major);
          vec3 e = lampC * lampI * isRoad * mix(0.40, pool * 1.1 + 0.05, lampLod) * 0.42;
          // head / tail lights
          float head = smoothstep(carLen - fwC - 0.01, carLen, cfr) * exp(-max(cfr - carLen, 0.0) * spacing / 6.5);
          float tail = max(1.0 - smoothstep(0.0, 0.06 + fwC, cfr), smoothstep(0.955, 1.0, cfr) * 0.6);
          float wide = smoothstep(0.08, 0.2, aS) * (1.0 - smoothstep(0.62, 0.8, aS));
          e += has * wide * carLod * (vec3(1.0, 0.94, 0.82) * head * 2.6 + vec3(1.0, 0.05, 0.02) * tail * 2.0);
          e += density * isRoad * (1.0 - carLod) * vec3(1.0, 0.55, 0.32) * 0.22;
          // runway edge + centre lights, blue taxiway edges
          float dotLod = 1.0 - smoothstep(6.0, 22.0, fwA);
          float bead = smoothstep(0.42, 0.1, abs(fract(along / 60.0) - 0.5) * 60.0 / 6.0);
          float edge = smoothstep(0.86, 0.9, aS);
          e += isRunway * (edge * vec3(1.0, 0.95, 0.85) * 1.6 + (1.0 - smoothstep(0.03, 0.06, aS)) * vec3(1.0, 0.9, 0.7) * 0.9) * mix(0.16, bead, dotLod);
          e += isTaxi * edge * vec3(0.15, 0.4, 1.0) * mix(0.2, bead, dotLod) * 1.3;
          totalEmissiveRadiance += e * uNight;
        }`);
  };
  const mesh = new THREE.Mesh(g, mat);
  mesh.renderOrder = ORDER.roads; mesh.frustumCulled = false; mesh.receiveShadow = true; mesh.matrixAutoUpdate = false;
  return mesh;
}
