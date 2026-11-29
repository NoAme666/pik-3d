// Headless GPU screenshots for visual verification.
// Usage: node tools/shot.mjs <outDir> "<name>|<query>" ...
//   e.g. node tools/shot.mjs shots "pik1-day|view=pik1&t=10.5" "pik1-night|view=pik1&t=20.5"
// Env: PW_CORE (path to playwright-core), BASE (default http://localhost:5274), W/H viewport.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PW = process.env.PW_CORE || 'D:/Work/val-translator-creator-latest/client-tauri/node_modules/playwright-core/index.js';
const pw = await import(pathToFileURL(PW).href);
const { chromium } = pw.chromium ? pw : pw.default;
const BASE = process.env.BASE || 'http://localhost:5274';
const W = +process.env.W || 1600, H = +process.env.H || 900;
const [outDir, ...jobs] = process.argv.slice(2);
await mkdir(outDir, { recursive: true });

const browser = await chromium.launch({
  executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true,
  args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-swiftshader=false'],
});
const page = await browser.newPage({ viewport: { width: W, height: H } });
const logs = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') logs.push(`[${m.type()}] ${m.text().slice(0, 600)}`); });
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));

let first = true;
for (const job of jobs) {
  const [name, q, js] = job.split('|');
  if (first) {
    await page.goto(`${BASE}/?${q}&clean=1`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.PIK && document.getElementById('loading').classList.contains('done'), null, { timeout: 180000 });
    first = false;
    if (!process.env.LABELS) await page.evaluate(() => { PIK.layers.labels.visible = false; document.getElementById('labels').style.display = 'none'; });
  } else {
    // reuse the loaded scene: jump camera/time through the public API
    await page.evaluate((q) => {
      const p = new URLSearchParams(q);
      const v = PIK.views.find((x) => x.id === p.get('view'));
      const c = p.get('cam')?.split(',').map(Number); const extra = c ? { lon: c[0], lat: c[1], range: c[2], heading: c[3], pitch: c[4] } : {};
      if (v || p.get('cam')) PIK.flyTo({ ...(v || {}), ...extra }, 0);
      if (p.has('t')) PIK.setTime(+p.get('t'));
    }, q);
  }
  if (js) await page.evaluate(js);
  // let shadows / fps settle
  await page.waitForTimeout(1500);
  const fps = await page.evaluate(() => document.getElementById('fps')?.textContent);
  const file = path.join(outDir, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(`${file}  ${fps || ''}`);
}
const gl = await page.evaluate(() => { const r = PIK.renderer.getContext(); const d = r.getExtension('WEBGL_debug_renderer_info'); return d ? r.getParameter(d.UNMASKED_RENDERER_WEBGL) : '?'; });
console.log('GPU:', gl);
console.log(logs.length ? logs.join('\n') : 'console: no errors/warnings');
await browser.close();
