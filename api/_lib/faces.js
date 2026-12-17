// Finds the faces in a photo once, when it is uploaded, so the site can frame each photo around them.
// Returns the box around all faces as shares of the photo's width and height: [x0, y0, x1, y1], or null.
import fs from 'node:fs';
import vm from 'node:vm';
import jpeg from 'jpeg-js';

let pico = null, classify = null;
function load() {
  if (classify) return;
  const ctx = {};
  vm.runInNewContext(fs.readFileSync(new URL('./pico.js', import.meta.url), 'utf8') + ';this.pico = pico;', ctx);
  pico = ctx.pico;
  const buf = fs.readFileSync(new URL('./facefinder', import.meta.url));
  classify = pico.unpack_cascade(new Int8Array(buf.buffer, buf.byteOffset, buf.length));
}

export function facesIn(bytes) {
  try {
    load();
    const img = jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 60 });
    const w0 = img.width, h0 = img.height, d = img.data;
    const W = Math.min(480, w0), H = Math.max(1, Math.round(h0 * W / w0));
    const sx = w0 / W, sy = h0 / H, gray = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      const ya = Math.floor(y * sy), yb = Math.max(ya + 1, Math.floor((y + 1) * sy));
      for (let x = 0; x < W; x++) {
        const xa = Math.floor(x * sx), xb = Math.max(xa + 1, Math.floor((x + 1) * sx));
        let sum = 0, n = 0;
        for (let yy = ya; yy < yb; yy += 2) for (let xx = xa; xx < xb; xx += 2) {
          const i = (yy * w0 + xx) * 4;
          sum += (2 * d[i] + 7 * d[i + 1] + d[i + 2]) / 10; n++;
        }
        gray[y * W + x] = n ? sum / n : 0;
      }
    }
    let dets = pico.run_cascade({ pixels: gray, nrows: H, ncols: W, ldim: W }, classify,
      { shiftfactor: 0.1, minsize: Math.max(20, Math.round(Math.min(W, H) * 0.07)), maxsize: 1000, scalefactor: 1.1 });
    dets = pico.cluster_detections(dets, 0.2);
    const best = dets.reduce((m, q) => Math.max(m, q[3]), 0);
    dets = dets.filter((q) => q[3] >= Math.max(10, best * 0.25));
    if (!dets.length) return null;
    let x0 = 1, y0 = 1, x1 = 0, y1 = 0;
    for (const [r, c, s] of dets) {
      x0 = Math.min(x0, (c - s / 2) / W); x1 = Math.max(x1, (c + s / 2) / W);
      y0 = Math.min(y0, (r - s / 2) / H); y1 = Math.max(y1, (r + s / 2) / H);
    }
    const f = (v) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
    return [f(x0), f(y0), f(x1), f(y1)];
  } catch (e) {
    return null;
  }
}
