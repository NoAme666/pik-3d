// "Site map": a top-down texture baked once at start-up from the scene's own geometry and
// sampled by every material, so lighting and texture respond to what is actually around a point.
//   r  building density (blurred footprints)   -> contact shading on the ground
//   g  street-light irradiance (blurred roads) -> night light spilling onto ground and facades
//   b  shore proximity, ~20 m                  -> surf line and shallows
//   a  land proximity, ~500 m                  -> coastal turbidity gradient
// The un-blurred render is also read back as a CPU occupancy mask (trees must not grow in houses).
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

export const SITE_GLSL = /* glsl */ `
uniform sampler2D uSiteMap; uniform vec4 uSite;
vec4 siteAt(vec2 xz){
  vec2 uv = (xz - uSite.xy) * uSite.zw; vec2 q = step(vec2(0.0), uv) * step(uv, vec2(1.0));
  return texture2D(uSiteMap, vec2(uv.x, 1.0 - uv.y)) * q.x * q.y;
}`;

export function createSite(data, res = 4096) {
  const c = data.meta.core, pad = 700;
  const L = Math.max(c.x1 - c.x0, c.z1 - c.z0) + pad * 2, cx = (c.x0 + c.x1) / 2, cz = (c.z0 + c.z1) / 2;
  const blank = new THREE.DataTexture(new Uint8Array(4), 1, 1); blank.needsUpdate = true;
  const site = {
    res, L, cx, cz, x0: cx - L / 2, z0: cz - L / 2, mask: null,
    uniforms: { uSiteMap: { value: blank }, uSite: { value: new THREE.Vector4(cx - L / 2, cz - L / 2, 1 / L, 1 / L) } },
    /** occupancy bits at a world position: 1 building, 2 road, 4 land */
    maskAt(x, z) {
      const u = Math.floor(((x - this.x0) / L) * res), v = Math.floor((1 - (z - this.z0) / L) * res);
      return u < 0 || v < 0 || u >= res || v >= res ? 0 : this.mask[v * res + u];
    },
  };
  return site;
}

export function bakeSite(renderer, site, { buildings, roads, land, water = [] }) {
  const { res, L, cx, cz } = site;
  const cam = new THREE.OrthographicCamera(-L / 2, L / 2, L / 2, -L / 2, 1, 6000);
  cam.position.set(cx, 3000, cz); cam.up.set(0, 0, -1); cam.lookAt(cx, 0, cz); cam.updateMatrixWorld();
  const rtOpts = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false, generateMipmaps: false };
  let a = new THREE.WebGLRenderTarget(res, res, rtOpts), b = new THREE.WebGLRenderTarget(res, res, rtOpts);

  const add = { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor, depthTest: false, depthWrite: false, side: THREE.DoubleSide };
  const VS = 'void main(){ gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }';
  const solid = (v) => new THREE.ShaderMaterial({ ...add, vertexShader: VS, fragmentShader: `void main(){ gl_FragColor = vec4(${v}); }` });
  const roadMat = new THREE.ShaderMaterial({
    ...add,
    vertexShader: 'attribute vec4 aRoad; varying float vC; void main(){ vC = aRoad.z; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'varying float vC; void main(){ float c = floor(vC); float i = c < 2.5 ? 1.0 : c < 4.5 ? 0.62 : c < 5.5 ? 0.40 : c < 9.5 ? 0.12 : 0.0; gl_FragColor = vec4(0.0, i * 0.55, 0.0, 0.0); }',
  });
  const prev = { target: renderer.getRenderTarget(), autoClear: renderer.autoClear, color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha() };
  renderer.setRenderTarget(a); renderer.setClearColor(0x000000, 0); renderer.clear(); renderer.autoClear = false;
  const draw = (meshes, mat) => {
    for (const m of meshes) {
      const saved = [m.material, m.frustumCulled]; m.material = mat; m.frustumCulled = false;
      renderer.render(m, cam);
      [m.material, m.frustumCulled] = saved;
    }
  };
  draw(land, solid('0.0, 0.0, 1.0, 1.0'));
  // inland water punches the land back out (so b/a and the "land" mask bit mean dry land)
  const clearMat = new THREE.ShaderMaterial({ vertexShader: VS, fragmentShader: 'void main(){ gl_FragColor = vec4(0.0); }', blending: THREE.NoBlending, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
  draw(water, clearMat);
  draw(roads, roadMat);
  draw(buildings, solid('1.0, 0.0, 0.0, 0.0'));

  // CPU occupancy mask from the sharp render
  const px = new Uint8Array(res * res * 4);
  renderer.readRenderTargetPixels(a, 0, 0, res, res, px);
  const mask = (site.mask = new Uint8Array(res * res));
  for (let i = 0, n = res * res; i < n; i++) {
    const row = res - 1 - Math.floor(i / res), col = i % res, o = (row * res + col) * 4; // GL rows start at the bottom
    mask[i] = (px[o] > 100 ? 1 : 0) | (px[o + 1] > 12 ? 2 : 0) | (px[o + 2] > 100 ? 4 : 0);
  }

  // separable 9-tap Gaussian, run a trous with growing step; uMask picks which channels a pass blurs
  const blur = new FullScreenQuad(new THREE.ShaderMaterial({
    uniforms: { tMap: { value: null }, uDir: { value: new THREE.Vector2() }, uMask: { value: new THREE.Vector4() } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D tMap; uniform vec2 uDir; uniform vec4 uMask; varying vec2 vUv;
      void main(){ vec4 c = texture2D(tMap, vUv); vec4 s = c * 0.2270270;
        s += (texture2D(tMap, vUv + uDir * 1.3846) + texture2D(tMap, vUv - uDir * 1.3846)) * 0.3162162;
        s += (texture2D(tMap, vUv + uDir * 3.2308) + texture2D(tMap, vUv - uDir * 3.2308)) * 0.0702703;
        gl_FragColor = mix(c, s, uMask); }`,
    depthTest: false, depthWrite: false,
  }));
  const u = blur.material.uniforms;
  const pass = (mask4, step) => {
    for (const dir of [[1, 0], [0, 1]]) {
      u.tMap.value = a.texture; u.uDir.value.set((dir[0] * step) / res, (dir[1] * step) / res); u.uMask.value.set(...mask4);
      renderer.setRenderTarget(b); blur.render(renderer);
      [a, b] = [b, a];
    }
  };
  pass([1, 1, 1, 1], 1); pass([0, 1, 1, 1], 2.5); pass([0, 1, 0, 1], 5);
  pass([0, 0, 0, 1], 12); pass([0, 0, 0, 1], 30); pass([0, 0, 0, 1], 70);

  renderer.setRenderTarget(prev.target); renderer.autoClear = prev.autoClear; renderer.setClearColor(prev.color, prev.alpha);
  b.dispose(); blur.dispose();
  site.uniforms.uSiteMap.value = a.texture;
  return site;
}
