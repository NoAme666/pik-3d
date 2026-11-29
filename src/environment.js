// Time-of-day system: sun / moon light, hemisphere light, fog, procedural sky dome,
// and the uniforms shared by every custom shader in the scene.
import * as THREE from 'three';
import { NOISE } from './glsl.js';

const c = (hex) => new THREE.Color(hex);
// Keyframes over sun elevation e = sin(altitude). Colours are authored in sRGB.
const KEYS = [
  // night: moonlight and sky fill kept low, so the city is read through its own lights (street-light
  // spill from the site map, windows, traffic) instead of a blue-grey wash over everything
  { e: -0.40, top: c('#03060f'), hor: c('#0c1326'), fog: c('#080d1a'), sun: c('#8fa3dc'), sunI: 0.20, hemiSky: c('#22305a'), hemiGnd: c('#06070b'), hemiI: 0.30, cloud: c('#0e1424'), water: c('#040a16'), dens: 2.6e-5, expo: 1.05, glow: 0.0 },
  { e: -0.12, top: c('#0a1232'), hor: c('#2a2d58'), fog: c('#171c3a'), sun: c('#9fb2ee'), sunI: 0.32, hemiSky: c('#3a4677'), hemiGnd: c('#0c0d18'), hemiI: 0.62, cloud: c('#2a2a4e'), water: c('#081224'), dens: 2.8e-5, expo: 1.02, glow: 0.15 },
  { e: -0.01, top: c('#253a78'), hor: c('#f0855a'), fog: c('#a8707a'), sun: c('#ff7f48'), sunI: 1.6, hemiSky: c('#9a8fb8'), hemiGnd: c('#4a3634'), hemiI: 1.7, cloud: c('#ff9f84'), water: c('#15304f'), dens: 3.2e-5, expo: 1.0, glow: 1.0 },
  { e: 0.13, top: c('#3a72c0'), hor: c('#ffcf9c'), fog: c('#e6c4a4'), sun: c('#ffb877'), sunI: 3.9, hemiSky: c('#c4c4de'), hemiGnd: c('#7d6a55'), hemiI: 1.75, cloud: c('#fff0dd'), water: c('#175577'), dens: 2.8e-5, expo: 0.95, glow: 1.0 },
  { e: 0.45, top: c('#2468c8'), hor: c('#b5d6f1'), fog: c('#c3daee'), sun: c('#fff1da'), sunI: 4.1, hemiSky: c('#c0d9ff'), hemiGnd: c('#8d8777'), hemiI: 1.4, cloud: c('#ffffff'), water: c('#14608a'), dens: 2.2e-5, expo: 0.9, glow: 0.7 },
  { e: 1.00, top: c('#1f62c6'), hor: c('#b9d9f3'), fog: c('#c6dcef'), sun: c('#fff6e6'), sunI: 4.2, hemiSky: c('#c4dcff'), hemiGnd: c('#8f8979'), hemiI: 1.45, cloud: c('#ffffff'), water: c('#13628e'), dens: 2.1e-5, expo: 0.9, glow: 0.6 },
];
const COLOR_KEYS = ['top', 'hor', 'fog', 'sun', 'hemiSky', 'hemiGnd', 'cloud', 'water'];
const NUM_KEYS = ['sunI', 'hemiI', 'dens', 'expo', 'glow'];
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main(){ vDir = position; vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0); gl_Position = p.xyww; }`;
const SKY_FRAG = /* glsl */ `
uniform vec3 uSkyTop, uSkyHor, uFogColor, uSunDir, uSunColor, uMoonDir, uCloud;
uniform float uNight, uTime, uSunE, uGlow;
varying vec3 vDir;
${NOISE}
void main(){
  vec3 d = normalize(vDir);
  float h = max(d.y, 0.0);
  vec3 col = mix(uSkyHor, uSkyTop, pow(h, 0.42));
  float sd = max(dot(d, uSunDir), 0.0);
  float sunUp = smoothstep(-0.09, 0.02, uSunE);
  // warm forward scattering around the sun, strongest along the horizon
  col += uSunColor * uGlow * (pow(sd, 5.0) * 0.22 * (1.0 - h * 0.6) + pow(sd, 40.0) * 0.45);
  col += uSunColor * sunUp * (smoothstep(0.99962, 0.99988, sd) * 40.0 + pow(sd, 900.0) * 3.0);
  // moon + halo
  float md = max(dot(d, uMoonDir), 0.0);
  col += vec3(0.80, 0.86, 1.0) * uNight * (smoothstep(0.99972, 0.99988, md) * 6.0 + pow(md, 350.0) * 0.35 + pow(md, 24.0) * 0.035);
  // stars
  vec3 sp = d * 240.0; vec3 id = floor(sp); float r = hash13(id);
  float tw = 0.65 + 0.35 * sin(uTime * 1.7 + r * 90.0);
  float star = step(0.9962, r) * smoothstep(0.42, 0.04, length(fract(sp) - 0.5)) * tw;
  col += vec3(0.85, 0.92, 1.0) * star * uNight * smoothstep(0.03, 0.3, d.y) * 2.2;
  // drifting high clouds
  if (d.y > 0.005) {
    vec2 uv = d.xz / (d.y + 0.14) * 1.25 + vec2(uTime * 0.0035, uTime * 0.0012);
    float n = fbm(uv);
    float cover = smoothstep(0.50, 0.86, n) * smoothstep(0.005, 0.16, d.y);
    vec3 cc = uCloud * (0.72 + 0.4 * smoothstep(0.55, 0.95, n)) + uSunColor * uGlow * pow(sd, 3.0) * 0.35;
    col = mix(col, cc, cover * 0.62);
  }
  col = mix(col, uFogColor, smoothstep(0.03, -0.05, d.y));
  gl_FragColor = vec4(col, 1.0);
}`;

export class Environment {
  constructor(scene, renderer) {
    this.scene = scene;
    this.renderer = renderer;
    this.hour = 16.5;
    this.night = 0;
    this.elevation = 1;
    this.uniforms = {
      uTime: { value: 0 }, uNight: { value: 0 }, uSunE: { value: 1 }, uGlow: { value: 1 },
      uSunDir: { value: new THREE.Vector3(0, 1, 0) }, uMoonDir: { value: new THREE.Vector3(-0.38, 0.42, -0.82).normalize() },
      uLightDir: { value: new THREE.Vector3(0, 1, 0) }, uLightColor: { value: new THREE.Color() },
      uSunColor: { value: new THREE.Color() }, uSkyTop: { value: new THREE.Color() }, uSkyHor: { value: new THREE.Color() },
      uFogColor: { value: new THREE.Color() }, uFogDensity: { value: 5e-5 }, uCloud: { value: new THREE.Color() },
      uWaterDeep: { value: new THREE.Color() }, uLitScale: { value: 1 }, uTraffic: { value: 1 },
    };
    scene.fog = new THREE.FogExp2(0xffffff, 5e-5);

    this.sun = new THREE.DirectionalLight(0xffffff, 3);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(4096, 4096);
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 1.2;
    scene.add(this.sun, this.sun.target);
    this.hemi = new THREE.HemisphereLight(0xffffff, 0x888888, 1);
    scene.add(this.hemi);

    this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(1000, 48, 24),
      new THREE.ShaderMaterial({ vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, uniforms: this.uniforms, side: THREE.BackSide, depthWrite: false, fog: false }),
    );
    this.sky.frustumCulled = false;
    this.sky.renderOrder = 5;
    scene.add(this.sky);

    this._shadowKey = '';
    this.setTime(this.hour);
  }

  /** hour in [0, 24) local solar time */
  setTime(hour) {
    this.hour = ((hour % 24) + 24) % 24;
    const a = ((this.hour - 6) / 12) * Math.PI;
    const U = this.uniforms;
    // sun rises in the east (+X), culminates slightly to the south (+Z) — late-year sun over Jakarta
    U.uSunDir.value.set(Math.cos(a), Math.sin(a), 0.34).normalize();
    const e = (this.elevation = U.uSunDir.value.y);
    U.uSunE.value = e;

    let i = 0;
    while (i < KEYS.length - 2 && e > KEYS[i + 1].e) i++;
    const k0 = KEYS[i], k1 = KEYS[i + 1];
    const t = smooth(k0.e, k1.e, e);
    const s = (this.state ??= Object.fromEntries(COLOR_KEYS.map((k) => [k, new THREE.Color()])));
    for (const k of COLOR_KEYS) s[k].copy(k0[k]).lerp(k1[k], t);
    for (const k of NUM_KEYS) s[k] = k0[k] + (k1[k] - k0[k]) * t;

    this.night = U.uNight.value = 1 - smooth(-0.15, 0.07, e);
    const hh = (this.hour + 12) % 24; // midnight -> 12
    U.uLitScale.value = 1 - 0.5 * smooth(9.5, 13.5, hh) + 0.2 * smooth(16.5, 18, hh);
    U.uTraffic.value = 1 - 0.6 * smooth(10, 14, hh) + 0.5 * smooth(16, 18.5, hh);

    U.uSkyTop.value.copy(s.top); U.uSkyHor.value.copy(s.hor); U.uFogColor.value.copy(s.fog);
    U.uSunColor.value.copy(s.sun); U.uCloud.value.copy(s.cloud); U.uWaterDeep.value.copy(s.water);
    U.uGlow.value = s.glow; U.uFogDensity.value = s.dens;

    // one directional light: the sun by day, the moon at night, cross-faded through twilight
    const moonMix = smooth(-0.02, -0.13, e);
    const sunDir = U.uSunDir.value.clone(); sunDir.y = Math.max(sunDir.y, 0.1); sunDir.normalize();
    U.uLightDir.value.copy(sunDir).lerp(U.uMoonDir.value, moonMix).normalize();
    this.sun.color.copy(s.sun); this.sun.intensity = s.sunI;
    U.uLightColor.value.copy(s.sun).multiplyScalar(s.sunI);
    this.hemi.color.copy(s.hemiSky); this.hemi.groundColor.copy(s.hemiGnd); this.hemi.intensity = s.hemiI;
    this.scene.fog.color.copy(s.fog); this.scene.fog.density = s.dens;
    this.renderer.toneMappingExposure = s.expo;
    this._shadowKey = '';
  }

  /** call every frame; `focus` is the orbit target, `range` the camera distance */
  update(time, camera, focus, range) {
    this.uniforms.uTime.value = time;
    this.sky.position.copy(camera.position);
    const S = THREE.MathUtils.clamp(range * 0.75, 500, 4200);
    const texel = (2 * S) / this.sun.shadow.mapSize.x;
    const fx = Math.round(focus.x / (texel * 8)) * texel * 8, fz = Math.round(focus.z / (texel * 8)) * texel * 8;
    const key = `${fx}|${fz}|${Math.round(S / 40)}`;
    if (key !== this._shadowKey) {
      this._shadowKey = key;
      const cam = this.sun.shadow.camera;
      cam.left = -S; cam.right = S; cam.top = S; cam.bottom = -S; cam.near = 200; cam.far = 16000;
      cam.updateProjectionMatrix();
      this.sun.target.position.set(fx, 0, fz);
      this.sun.position.copy(this.uniforms.uLightDir.value).multiplyScalar(8000).add(this.sun.target.position);
      this.sun.target.updateMatrixWorld();
      this.renderer.shadowMap.needsUpdate = true;
    }
  }
}
