/* TrackMan screen reader — finds each labelled number on the TrackMan app screen once,
   remembers where it sits, then re-reads just those spots and sends new pitches/hits to the board.
   Exposes window.CageReader = {start(stream), stop(), relocate(), state, found, onEvent}. */
(function () {
  const base = new URL('lib/tess/', document.currentScript ? document.currentScript.src : location.href).href;
  // keyed by the Pitch Board's own reading names; values are the labels the TrackMan app may use (lower-case, letters only)
  const FIELDS = {
    speed: ['p', ['pitchspeed', 'relspeed', 'releasespeed', 'pitchvelocity', 'velocity', 'velo', 'speed', 'pitchvelo']],
    effVelo: ['p', ['effectivevelocity', 'effvelocity', 'effectivevelo', 'effvelo', 'effectivespeed', 'effspeed']],
    spin: ['p', ['pitchspin', 'spinrate', 'spin']],
    spinAxis: ['p', ['spinaxis', 'axis']],
    tilt: ['p', ['tilt']],
    ivb: ['p', ['inducedverticalbreak', 'inducedvertbreak', 'indvertbreak', 'inducedvert', 'indvert', 'ivb', 'ivbreak']],
    vb: ['p', ['verticalbreak', 'vertbreak', 'vbreak', 'vb']],
    hb: ['p', ['horizontalbreak', 'horzbreak', 'horizbreak', 'horzbrk', 'hbreak', 'hb']],
    ext: ['p', ['extension', 'ext']],
    relH: ['p', ['releaseheight', 'relheight', 'relht']],
    relSide: ['p', ['releaseside', 'relside']],
    vaa: ['p', ['verticalapproachangle', 'vertapproachangle', 'vertapprangle', 'vertapproach', 'vaa']],
    haa: ['p', ['horizontalapproachangle', 'horzapproachangle', 'horzapprangle', 'horzapproach', 'haa']],
    plateH: ['p', ['plateheight', 'platelocheight', 'locationheight', 'locheight', 'height']],
    plateSide: ['p', ['plateside', 'platelocside', 'locationside', 'locside', 'side']],
    type: ['p', ['pitchtype', 'taggedpitchtype', 'autopitchtype', 'type']],
    exitVelo: ['h', ['exitspeed', 'exitvelocity', 'exitvelo', 'exitspd', 'ev']],
    launch: ['h', ['launchangle', 'exitangle', 'launchang', 'angle', 'la']],
    bearing: ['h', ['exitdirection', 'launchdirection', 'direction', 'bearing', 'spray']],
    dist: ['h', ['distance', 'dist', 'carry', 'carrydistance']],
    hitSpin: ['h', ['hitspinrate', 'hitspin']],
    contactDepth: ['h', ['contactdepth']], contactHeight: ['h', ['contactheight']], contactSide: ['h', ['contactside']],
    maxHeight: ['h', ['maxheight', 'apex', 'peakheight']],
    hang: ['h', ['hangtime', 'hang']],
  };
  const TEXT = { type: 'word', tilt: 'clock' };
  const DEC = { speed: 1, effVelo: 1, exitVelo: 1, launch: 1, ivb: 1, hb: 1, vb: 1 };   // TrackMan always shows these with one decimal
  const FTIN = { contactDepth: 1, contactHeight: 1, contactSide: 1, dist: 1, ext: 1, relH: 1, relSide: 1, plateH: 1, plateSide: 1, maxHeight: 1 };   // may read like 352' 6"
  // feet & inches as TrackMan shows them: 242'3"  1'10"  0"  -3"  (feet left off when 0). Marks are often misread or dropped,
  // so fall back to splitting the digits in the way that fits the field's range.
  function ftinParse(t, k) {
    const s = String(t || '').replace(/[’`´‘]/g, "'").replace(/[”“″]/g, '"').replace(/[—–~_]/g, '-').replace(/\s+/g, '');
    const rg = RANGE[k] || [-1e9, 1e9], ok = v => v != null && isFinite(v) && v >= rg[0] && v <= rg[1];
    const neg = /^-/.test(s) ? -1 : 1, body = s.replace(/^-/, '');
    let m = body.match(/^(\d+)'(\d{1,2}(?:\.\d+)?)?"?$/); if (m && (+m[2] || 0) < 12) { const v = neg * (+m[1] + (+m[2] || 0) / 12); if (ok(v)) return +v.toFixed(3); }
    m = body.match(/^(\d{1,2}(?:\.\d+)?)"$/); if (m && +m[1] < 12) { const v = neg * +m[1] / 12; if (ok(v)) return +v.toFixed(3); }
    m = body.match(/^(\d+)["'](\d{1,2})["']?$/); if (m && +m[2] < 12) { const v = neg * (+m[1] + +m[2] / 12); if (ok(v)) return +v.toFixed(3); }   // ' read as "
    const marks = (body.match(/['"]/g) || []).length, d = body.replace(/\D/g, ''); if (!d) return null;
    const tries = [];
    const splits = str => { const o = []; for (const n of [2, 1]) if (str.length > n) { const f = +str.slice(0, -n), i = +str.slice(-n); if (i < 12 && !(n === 2 && str.slice(-2)[0] === '0')) o.push(f + i / 12); } return o; };
    if (marks <= 1 && d.length <= 2 && +d < 12) tries.push(+d / 12);          // inches only
    tries.push(...splits(d));
    if (/[17]$/.test(d)) { const c = d.slice(0, -1); tries.push(...splits(c)); if (c.length <= 2 && +c < 12) tries.push(+c / 12); }   // a mark read as 1 or 7
    for (const v of tries) if (ok(neg * v)) return +(neg * v).toFixed(3);
    return null;
  }
  const ftin = t => { const m = String(t || '').replace(/[’`´‘]/g, "'").replace(/[”“″]/g, '"').match(/(-?\d+)\s*(?:'|ft)\s*(\d+(?:\.\d+)?)?/i);
    if (!m) return null; const f = +m[1], i = m[2] != null ? +m[2] : 0; return +(f + Math.sign(f || 1) * i / 12).toFixed(2); };
  const SKIP = ['spineff', 'spinefficiency', 'zonetime', 'speeddrop'];
  const RANGE = { contactDepth: [-4, 7], contactHeight: [-0.5, 6], contactSide: [-4, 4], speed: [30, 112], effVelo: [30, 115], spin: [0, 4000], spinAxis: [0, 360], ivb: [-40, 40], vb: [-90, 20], hb: [-40, 40], ext: [3, 9], relH: [1, 8], relSide: [-5, 5],
    vaa: [-15, 5], haa: [-8, 8], plateH: [-1, 6], plateSide: [-4, 4], exitVelo: [10, 125], launch: [-90, 90], bearing: [-90, 90], dist: [0, 620], hitSpin: [0, 9000], maxHeight: [0, 250], hang: [0, 10] };
  const PITCHES = ['Fastball', 'Four-Seam', 'Sinker', 'Two-Seam', 'Cutter', 'Slider', 'Sweeper', 'Slurve', 'Curveball', 'Knuckle Curve', 'Changeup', 'Splitter', 'Knuckleball'];
  const pitchName = t => { const n = String(t).toLowerCase().replace(/[^a-z]/g, ''); if (n.length < 3) return t;
    const hit = PITCHES.find(p => { const q = p.toLowerCase().replace(/[^a-z]/g, ''); return q === n || (n.length >= 5 && (q.startsWith(n) || n.startsWith(q.slice(0, 6)))); });
    return hit || t[0].toUpperCase() + t.slice(1).toLowerCase(); };
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z]/g, '');
  const numOf = t => { const m = String(t || '').replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, '0').match(/^[^\d-]*(-?\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : null; };

  const R = {
    state: 'off', found: [], layout: null, stream: null, vid: document.createElement('video'), onEvent: null, msg: '',
    raw: {}, hist: {}, count: { p: 0, h: 0 }, sentSpeed: null, sentEV: null, cv: document.createElement('canvas'), cc: null, wFull: null, wNum: null, run: 0, miss: 0, last: {}, prev: {}, sent: { p: '', h: '' },
  };
  R.vid.muted = true; R.vid.playsInline = true; R.cc = R.cv.getContext('2d', { willReadFrequently: true });
  try { R.layout = JSON.parse(localStorage.getItem('tmLayout') || 'null'); localStorage.removeItem('tmFlip'); localStorage.removeItem('tmFlipManual'); } catch (e) {}
  R.flip = false;
  R.setFlip = on => { R.flip = !!on; R.manualFlip = true; try { localStorage.setItem('tmFlip', on ? '1' : ''); localStorage.setItem('tmFlipManual', '1'); } catch (e) {} R.layout = null; R.hist = {}; };
  const saveLayout = () => { try { localStorage.setItem('tmLayout', JSON.stringify(R.layout)); } catch (e) {} };

  function loadLib() {
    if (window.Tesseract) return Promise.resolve();
    return new Promise((ok, bad) => { const s = document.createElement('script'); s.src = base + 'tesseract.min.js'; s.onload = ok; s.onerror = () => bad(new Error('reader engine failed to load')); document.head.appendChild(s); });
  }
  async function workers() {
    await loadLib();
    const opt = { workerPath: base + 'worker.min.js', corePath: base + 'core', langPath: base + 'lang', gzip: true };
    if (!R.wFull) { R.wFull = await Tesseract.createWorker('eng', 1, opt); await R.wFull.setParameters({ tessedit_pageseg_mode: '11' }); }   // sparse text: labels and numbers scattered in tiles
    if (!R.wNum) { R.wNum = await Tesseract.createWorker('eng', 1, opt); await R.wNum.setParameters({ tessedit_char_whitelist: '0123456789.-', tessedit_pageseg_mode: '7' }); }
    if (!R.wNum10) { R.wNum10 = await Tesseract.createWorker('eng', 1, opt); await R.wNum10.setParameters({ tessedit_char_whitelist: '0123456789', tessedit_pageseg_mode: '10' }); }
    if (!R.wNum8) { R.wNum8 = await Tesseract.createWorker('eng', 1, opt); await R.wNum8.setParameters({ tessedit_char_whitelist: '0123456789.-', tessedit_pageseg_mode: '8' }); }
    if (!R.wFt) { R.wFt = await Tesseract.createWorker('eng', 1, opt); await R.wFt.setParameters({ tessedit_char_whitelist: "0123456789.-'\"ftin ", tessedit_pageseg_mode: '7' }); }
  }
  // grab a frame, grayscale, dark text on light background (TrackMan is usually light-on-dark)
  function frame(scale, fl = R.flip) {
    const v = R.vid, w = v.videoWidth, h = v.videoHeight; if (!w || !h) return null;
    const W = Math.round(w * scale), H = Math.round(h * scale);
    R.cv.width = W; R.cv.height = H; R.cc.save(); if (fl) { R.cc.translate(W, 0); R.cc.scale(-1, 1); } R.cc.drawImage(v, 0, 0, W, H); R.cc.restore();
    const im = R.cc.getImageData(0, 0, W, H), d = im.data; let sum = 0;
    for (let i = 0; i < d.length; i += 64) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const light = sum / (d.length / 64) >= 120;
    // light screen: darkest channel, so colored labels (TrackMan's orange) read as dark as black text; dark screen: brightness, flipped
    for (let i = 0; i < d.length; i += 4) { const g = light ? Math.min(d[i], d[i + 1], d[i + 2]) : 255 - (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]); d[i] = d[i + 1] = d[i + 2] = g; }
    R.cc.putImageData(im, 0, 0); return { W, H, w, h };
  }
  function crop(r, f) {
    const pad = r.exact ? { x: 2, y: 2 } : { x: r.w * f.W * 0.6 + 10, y: r.h * f.H * 0.3 + 6 };
    const x = Math.max(0, (r.x * f.W) - pad.x), y = Math.max(0, (r.y * f.H) - pad.y), w = Math.min(f.W - x, r.w * f.W + 2 * pad.x), h = Math.min(f.H - y, r.h * f.H + 2 * pad.y);
    const c = document.createElement('canvas'), k = Math.max(0.25, Math.min(6, (r.exact ? 110 : 80) / (r.h * f.H || 1))), M = 28;
    c.width = Math.round(w * k) + 2 * M; c.height = Math.round(h * k) + 2 * M;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high'; g.drawImage(R.cv, x, y, w, h, M, M, c.width - 2 * M, c.height - 2 * M);
    const im = g.getImageData(0, 0, c.width, c.height), d = im.data, hist = new Array(256).fill(0);
    for (let i = 0; i < d.length; i += 4) hist[d[i] | 0]++;
    let tot = d.length / 4, sum = 0, sB = 0, wB = 0, best = -1, th = 128; for (let t = 0; t < 256; t++) sum += t * hist[t];
    for (let t = 0; t < 256; t++) { wB += hist[t]; if (!wB) continue; const wF = tot - wB; if (!wF) break; sB += t * hist[t]; const v = wB * wF * (sB / wB - (sum - sB) / wF) ** 2; if (v > best) { best = v; th = t; } }   // Otsu
    for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = d[i] <= th ? 0 : 255;
    if (true) {   // keep only the group of characters nearest the middle, blank out bits of the neighbours / card edge
      const W = c.width, H = c.height, col = new Array(W).fill(0); let top = H, bot = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!d[(y * W + x) * 4]) { col[x]++; if (y < top) top = y; if (y > bot) bot = y; }
      const gap = Math.max(6, (bot - top) * 0.3), runs = []; let x0 = -1, last = -1e9;
      for (let x = 0; x < W; x++) if (col[x]) { if (x - last > gap) { if (x0 >= 0) runs.push([x0, last]); x0 = x; } last = x; }
      if (x0 >= 0) runs.push([x0, last]);
      if (runs.length > 1) { const mid = W / 2, keep = runs.reduce((a, b) => Math.abs((b[0] + b[1]) / 2 - mid) < Math.abs((a[0] + a[1]) / 2 - mid) ? b : a);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (x < keep[0] || x > keep[1]) { const i = (y * W + x) * 4; d[i] = d[i + 1] = d[i + 2] = 255; } }
    }
    g.putImageData(im, 0, 0); return c;
  }

  // ---- the small strike-zone card on the Trajectory view: 3×3 dots mark the zone, a colored tag marks where the ball crossed ----
  const zc = document.createElement('canvas'), zx = zc.getContext('2d', { willReadFrequently: true });
  function colorFrame() {
    const v = R.vid, w = v.videoWidth, h = v.videoHeight; if (!w || !h) return null;
    const k = Math.min(1, 1920 / w); zc.width = Math.round(w * k); zc.height = Math.round(h * k);
    zx.drawImage(v, 0, 0, zc.width, zc.height); return zx.getImageData(0, 0, zc.width, zc.height);
  }
  function findMiniZone(img) {
    const { width: W, height: H, data: d } = img, lum = i => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const dark = new Uint8Array(W * H); for (let p = 0; p < W * H; p++) { const i = p * 4, sat = Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]); dark[p] = lum(i) < 130 && sat < 40 ? 1 : 0; }
    const seen = new Uint8Array(W * H), dots = [], lim = Math.max(12, W / 80);
    for (let p = 0; p < W * H; p++) {
      if (!dark[p] || seen[p]) continue;
      const st = [p]; seen[p] = 1; let n = 0, x0 = W, x1 = 0, y0 = H, y1 = 0, big = false;
      while (st.length) { const q = st.pop(), x = q % W, y = (q / W) | 0; n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x1 - x0 > lim || y1 - y0 > lim) big = true;
        for (const r of [q - 1, q + 1, q - W, q + W]) if (r >= 0 && r < W * H && dark[r] && !seen[r]) { seen[r] = 1; st.push(r); } }
      if (big || n < 3 || x1 - x0 > 3 * (y1 - y0 + 1) + 2 || y1 - y0 > 2 * (x1 - x0 + 1) + 1) continue;
      // a dot sits on white: check a ring around it
      const pad = Math.max(3, (x1 - x0) * 1.5); let wsum = 0, wn = 0;
      for (const [x, y] of [[x0 - pad, (y0 + y1) / 2], [x1 + pad, (y0 + y1) / 2], [(x0 + x1) / 2, y0 - pad], [(x0 + x1) / 2, y1 + pad]]) { const xi = Math.round(x), yi = Math.round(y); if (xi < 0 || yi < 0 || xi >= W || yi >= H) continue; wsum += lum((yi * W + xi) * 4); wn++; }
      if (wn === 4 && wsum / wn > 215) dots.push({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 });
    }
    if (dots.length < 6 || dots.length > 400) return null;
    let best = null;
    for (const a of dots) for (const b of dots) {
      const sx = b.x - a.x; if (sx < 6 || sx > W / 8 || Math.abs(b.y - a.y) > 2) continue;
      for (const c of dots) {
        const sy = c.y - a.y; if (sy < 6 || sy > H / 6 || Math.abs(c.x - a.x) > 2 || sy > sx * 2.5 || sy < sx * 0.6) continue;
        for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {   // a is at column i, row j of the 3×3
          const ox = a.x - i * sx, oy = a.y - j * sy, tol = Math.min(sx, sy) * 0.15; let hit = 0;
          for (let gi = 0; gi < 3; gi++) for (let gj = 0; gj < 3; gj++) if (dots.some(q => Math.abs(q.x - (ox + gi * sx)) < tol && Math.abs(q.y - (oy + gj * sy)) < tol)) hit++;
          if (hit >= 6 && (!best || hit > best.hit)) best = { hit, ox, oy, sx, sy };
        }
      }
    }
    if (!best) return null;
    // zone edges are half a cell outside the outer dots; normalized to the frame
    return { x: (best.ox - best.sx / 2) / W, y: (best.oy - best.sy / 2) / H, w: 3 * best.sx / W, h: 3 * best.sy / H };
  }
  function readTag(img, z) {
    const { width: W, height: H, data: d } = img;
    const X0 = Math.max(0, Math.round((z.x - z.w * 0.38) * W)), X1 = Math.min(W - 1, Math.round((z.x + z.w * 1.38) * W)), Y0 = Math.max(0, Math.round((z.y - z.h * 0.27) * H)), Y1 = Math.min(H - 1, Math.round((z.y + z.h * 1.27) * H));
    let n = 0, sx = 0, sy = 0;
    for (let y = Y0; y <= Y1; y++) for (let x = X0; x <= X1; x++) { const i = (y * W + x) * 4, mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      if (mx - mn > 90 && mx > 120) { n++; sx += x; sy += y; } }
    if (n < (z.w * W) * (z.h * H) * 0.02) return null;
    return { zu: +((sx / n / W - z.x) / z.w).toFixed(3), zv: +((sy / n / H - z.y) / z.h).toFixed(3) };   // 0–1 across (catcher's view) and down the zone
  }

  // ---- the big 3D strike zone in the middle of the Trajectory view: thin black 3×3 grid; the ball is a colored circle with a white ring ----
  function findBigZone(img) {
    const { width: W, height: H, data: d } = img;
    const isDark = p => { const i = p * 4, mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]); return mx < 85 && mx - mn < 60; };
    // horizontal dark runs (allow 2-px breaks)
    const runs = [], minL = Math.max(30, W / 45);
    for (let y = 0; y < H; y++) { let x0 = -1, last = -9;
      for (let x = 0; x <= W; x++) { const dk = x < W && isDark(y * W + x);
        if (dk) { if (x - last > 3) { if (x0 >= 0 && last - x0 >= minL) runs.push({ y, x0, x1: last }); x0 = x; } last = x; } }
      if (x0 >= 0 && last - x0 >= minL) runs.push({ y, x0, x1: last }); }
    // group runs by their left end; a zone = ≥3 of its 4 lines (top, two inner, bottom) evenly spaced, same left end
    let best = null; const tol = Math.max(3, W / 500);
    const byX = []; for (const r of runs) { let g = byX.find(g => Math.abs(g.x0 - r.x0) <= tol); if (!g) byX.push(g = { x0: r.x0, rs: [] }); g.rs.push(r); }
    for (const g of byX) {
      const w = g.rs.map(r => r.x1 - r.x0).sort((a, b) => b - a)[0]; if (w < minL) continue;
      const ys = []; for (const r of g.rs.sort((a, b) => a.y - b.y)) { if (r.x1 - r.x0 < w * 0.45) continue; const l = ys[ys.length - 1]; if (l && r.y - l.y1 <= 2) l.y1 = r.y; else ys.push({ y0: r.y, y1: r.y }); }
      const L = ys.map(q => (q.y0 + q.y1) / 2); if (L.length < 3) continue;
      for (let a = 0; a < L.length; a++) for (let b = a + 1; b < L.length; b++) for (const steps of [1, 2, 3]) {
        const sp = (L[b] - L[a]) / steps; if (sp < w * 0.25 || sp > w * 0.7) continue;
        for (let off = 0; off + steps <= 3; off++) {   // L[a] is line number off (0 = top)
          const top = L[a] - off * sp; let hit = 0; for (let k = 0; k < 4; k++) if (L.some(y => Math.abs(y - (top + k * sp)) < sp * 0.08)) hit++;
          if (hit >= 3 && (!best || hit > best.hit || (hit === best.hit && w > best.w))) best = { hit, x0: g.x0, w, top, h: 3 * sp };
        }
      }
    }
    if (!best) return null;
    return { x: best.x0 / W, y: best.top / H, w: best.w / W, h: best.h / H };
  }
  function readBall(img, z) {
    const { width: W, height: H, data: d } = img;
    const X0 = Math.max(0, Math.round((z.x - z.w * 1.2) * W)), X1 = Math.min(W - 1, Math.round((z.x + z.w * 2.2) * W)), Y0 = Math.max(0, Math.round((z.y - z.h * 1.0) * H)), Y1 = Math.min(H - 1, Math.round((z.y + z.h * 1.6) * H));
    const BW = X1 - X0 + 1, BH = Y1 - Y0 + 1, wh = new Uint8Array(BW * BH), col = new Uint8Array(BW * BH);
    for (let y = 0; y < BH; y++) for (let x = 0; x < BW; x++) { const i = ((y + Y0) * W + x + X0) * 4, mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
      if (mx > 225 && mx - mn < 40) wh[y * BW + x] = 1; else if (mx - mn > 70) col[y * BW + x] = 1; }
    // white pixels with colored pixels close on both sides = the ring
    const zw = z.w * W, rr = Math.max(2, Math.round(zw * 0.04)), ring = new Uint8Array(BW * BH);
    for (let y = rr; y < BH - rr; y++) for (let x = rr; x < BW - rr; x++) { const p = y * BW + x; if (!wh[p]) continue;
      let n = 0; for (const [dx, dy] of [[rr, 0], [-rr, 0], [0, rr], [0, -rr], [rr, rr], [-rr, -rr], [rr, -rr], [-rr, rr]]) if (col[p + dy * BW + dx]) n++;
      if (n >= 3) ring[p] = 1; }
    const seen = new Uint8Array(BW * BH); let best = null;
    for (let p = 0; p < BW * BH; p++) { if (!ring[p] || seen[p]) continue;
      const st = [p], pts = []; seen[p] = 1;
      while (st.length) { const q = st.pop(); pts.push(q); const x = q % BW, y = (q / BW) | 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const r = q + dy * BW + dx; if (x + dx >= 0 && x + dx < BW && y + dy >= 0 && y + dy < BH && ring[r] && !seen[r]) { seen[r] = 1; st.push(r); } } }
      if (pts.length < 8) continue;
      // fit a circle (least squares)
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0; const n = pts.length;
      for (const q of pts) { const x = q % BW, y = (q / BW) | 0, zz = x * x + y * y; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sxz += x * zz; syz += y * zz; sz += zz; }
      const A = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]], B = [-sxz, -syz, -sz];
      const det = m => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
      const D = det(A); if (!D) continue; const sol = [0, 1, 2].map(c => det(A.map((row, i) => row.map((v, j) => j === c ? B[i] : v))) / D);
      const cx = -sol[0] / 2, cy = -sol[1] / 2, r = Math.sqrt(Math.max(0, cx * cx + cy * cy - sol[2]));
      if (r < zw * 0.03 || r > zw * 0.25) continue;
      let err = 0; for (const q of pts) err += Math.abs(Math.hypot(q % BW - cx, ((q / BW) | 0) - cy) - r); err /= n;
      if (err > r * 0.15) continue;   // not round: a chalk line or plate edge
      const sc = n / (1 + err); if (!best || sc > best.sc) best = { sc, cx: cx + X0, cy: cy + Y0 };
    }
    if (!best) return null;
    return { zu: +((best.cx / W - z.x) / z.w).toFixed(3), zv: +((best.cy / H - z.y) / z.h).toFixed(3) };
  }

  // split a binarized value crop into digit groups and tick marks (' or "), left to right
  function splitFtIn(c) {
    const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data, lab = new Int32Array(W * H), comps = [];
    for (let p = 0; p < W * H; p++) {
      if (d[p * 4] > 127 || lab[p]) continue;
      const st = [p], id = comps.length + 1; lab[p] = id; let x0 = W, x1 = 0, y0 = H, y1 = 0, n = 0;
      while (st.length) { const q = st.pop(), x = q % W, y = (q / W) | 0; n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const r of [x > 0 ? q - 1 : -1, x < W - 1 ? q + 1 : -1, q - W, q + W]) if (r >= 0 && r < W * H && !lab[r] && d[r * 4] <= 127) { lab[r] = id; st.push(r); } }
      if (n >= 6) comps.push({ x0, x1, y0, y1, n });
    }
    if (!comps.length) return null;
    const tall = comps.reduce((a, b) => (b.y1 - b.y0) > (a.y1 - a.y0) ? b : a), top = tall.y0, bot = tall.y1, th = bot - top + 1;
    for (let i = comps.length - 1; i >= 0; i--) if (comps[i].y1 < top + th * 0.05 || comps[i].y0 > bot - th * 0.05) comps.splice(i, 1);   // wholly above / below the digits
    comps.sort((a, b) => a.x0 - b.x0);
    const items = [];   // {kind:'d'|'m'|'neg', x0,x1,y0,y1}
    for (const cp of comps) {
      const h = cp.y1 - cp.y0 + 1, w = cp.x1 - cp.x0 + 1;
      const kind = h >= th * 0.55 ? 'd' : (cp.y0 <= top + th * 0.2 ? 'm' : (w > h * 1.5 && Math.abs((cp.y0 + cp.y1) / 2 - (top + bot) / 2) < th * 0.25 ? 'neg' : 'x'));
      if (kind === 'x') continue;   // a dot or speck
      const last = items[items.length - 1];
      if (last && last.kind === kind && kind === 'm' && cp.x0 - last.x1 < th * 0.35) { if (kind === 'm') last.ticks++; Object.assign(last, { x1: Math.max(last.x1, cp.x1), y0: Math.min(last.y0, cp.y0), y1: Math.max(last.y1, cp.y1) }); }
      else if (last && kind === 'd' && last.kind === 'd' && cp.x0 <= last.x1) Object.assign(last, { x1: Math.max(last.x1, cp.x1), y0: Math.min(last.y0, cp.y0), y1: Math.max(last.y1, cp.y1) });
      else items.push({ kind, ticks: 1, x0: cp.x0, x1: cp.x1, y0: cp.y0, y1: cp.y1 });
    }
    const neg = items.length && items[0].kind === 'neg'; if (neg) items.shift();
    // shape of each digit: TrackMan's 1 is narrow (~0.35 of its height); its 7 is a full-width bar on top and narrower than other digits
    for (const it of items) if (it.kind === 'd') {
      const w = it.x1 - it.x0 + 1, h = it.y1 - it.y0 + 1, rows = Math.max(2, Math.round(h * 0.1)); let cov = 0;
      for (let x = it.x0; x <= it.x1; x++) { for (let y = it.y0; y < it.y0 + rows; y++) if (d[(y * W + x) * 4] <= 127) { cov++; break; } }
      cov /= w; it.cls = w / h < 0.42 ? '1' : (cov >= 0.95 && w / h < 0.52 ? '7' : null);
    }
    // digit groups are runs of 'd' between marks
    const groups = [], marks = []; let cur = null;
    for (const it of items) {
      if (it.kind === 'd') { if (!cur) groups.push(cur = { x0: it.x0, x1: it.x1, y0: it.y0, y1: it.y1, gl: [] }); else Object.assign(cur, { x1: it.x1, y0: Math.min(cur.y0, it.y0), y1: Math.max(cur.y1, it.y1) }); cur.gl.push(it); }
      else if (it.kind === 'm') { marks.push({ after: groups.length - 1, ticks: it.ticks }); cur = null; }
    }
    const out = groups.map(g => { const sc = 64 / th, gw = g.x1 - g.x0 + 1, gh = g.y1 - g.y0 + 1, m = 32, cv = document.createElement('canvas');   // digits ~64 px tall read best
      cv.width = Math.round(gw * sc) + 2 * m; cv.height = Math.round(gh * sc) + 2 * m;
      const gx = cv.getContext('2d'); gx.fillStyle = '#fff'; gx.fillRect(0, 0, cv.width, cv.height); gx.imageSmoothingQuality = 'high'; gx.drawImage(c, g.x0, g.y0, gw, gh, m, m, cv.width - 2 * m, cv.height - 2 * m);
      const id = gx.getImageData(0, 0, cv.width, cv.height), dd = id.data; for (let i = 0; i < dd.length; i += 4) dd[i] = dd[i + 1] = dd[i + 2] = dd[i] < 128 ? 0 : 255; gx.putImageData(id, 0, 0);
      cv.glyphs = g.gl.map(it => { const gc = document.createElement('canvas'), M = 30, k = 64 / (it.y1 - it.y0 + 1); gc.width = Math.round((it.x1 - it.x0 + 1) * k) + 2 * M; gc.height = 64 + 2 * M;
        const q = gc.getContext('2d'); q.fillStyle = '#fff'; q.fillRect(0, 0, gc.width, gc.height); q.drawImage(c, it.x0, it.y0, it.x1 - it.x0 + 1, it.y1 - it.y0 + 1, M, M, gc.width - 2 * M, 64); gc.cls = it.cls; return gc; });
      return cv; });
    return { neg, groups: out, marks, glyphs: out.flatMap(g => g.glyphs) };
  }
  // make a digit string agree with the glyphs actually on screen: right count of digits, 1 and 7 by shape
  async function reconcile(str, glyphs) {
    if (!glyphs || !glyphs.length) return str;
    let dg = String(str || '').replace(/\D/g, '');
    if (dg.length !== glyphs.length) { let o = ''; for (const gc of glyphs) { let t = gc.cls || ''; for (const w of [R.wNum10, R.wNum8, R.wNum]) { if (t) break; t = ((await w.recognize(gc)).data.text || '').replace(/\D/g, ''); } o += t[0] || '?'; } if (o.includes('?')) return str; dg = o; }
    else { let o = ''; for (let i = 0; i < dg.length; i++) { const g = glyphs[i], ch = dg[i];
        if (g.cls) o += g.cls;                                   // shape says 1 or 7
        else if (ch === '1') { const t = ((await R.wNum10.recognize(g)).data.text || '').replace(/\D/g, ''); o += t && t[0] !== '1' ? t[0] : '7'; }   // a "1" that isn't narrow: look again
        else o += ch; }
      dg = o; }
    return dg;
  }

  async function locate(fl = R.flip) {
    R.state = 'finding'; R.msg = 'Finding the numbers on the TrackMan screen…';
    const base = Math.min(1, 1800 / (R.vid.videoWidth || 1800));
    // read the screen at several sizes (big numbers read better small, small labels better big) and pool what's found,
    // in 0–1 screen coordinates
    const labels = [], numsAll = [], textsAll = [], clocksAll = [];
    const ingest = (res, nb) => {
      for (const ln of (res.data.lines || [])) {
        const ws = (ln.words || []).map(w => ({ t: w.text, b: nb(w.bbox) })), used = new Set();
        for (let i = 0; i < ws.length; i++) {
          for (let n = Math.min(4, ws.length - i); n >= 1; n--) {
            const grp = ws.slice(i, i + n), key = norm(grp.map(w => w.t).join(''));
            if (!key) continue;
            if (SKIP.includes(key)) { grp.forEach(w => used.add(w)); i += n - 1; break; }
            const hits = Object.keys(FIELDS).filter(k => FIELDS[k][1].includes(key));
            if (hits.length) {
              const b = { x0: Math.min(...grp.map(w => w.b.x0)), y0: Math.min(...grp.map(w => w.b.y0)), x1: Math.max(...grp.map(w => w.b.x1)), y1: Math.max(...grp.map(w => w.b.y1)) };
              labels.push({ key, fields: key === 'spinrate' || key === 'spin' ? ['spin', 'hitSpin'] : key === 'speed' || key === 'velocity' ? ['speed', 'exitVelo'] : hits, b });
              grp.forEach(w => used.add(w)); i += n - 1; break;
            }
          }
        }
        for (const w of ws) {
          if (used.has(w)) continue;
          if (/^\d{1,2}:\d{2}$/.test(w.t)) clocksAll.push({ w, b: w.b });
          else if (numOf(w.t) != null && /\d/.test(w.t)) numsAll.push({ w, b: w.b });
          else if (/^[A-Za-z][A-Za-z-]{2,}$/.test(w.t)) textsAll.push({ w, b: w.b });
        }
      }
    };
    let f0 = null;
    // 1) the whole screen at several sizes (big numbers read better small)
    for (const sc of [1, 0.85, 0.65, 0.45, 0.3]) {
      const f = frame(base * sc, fl); if (!f) { R.state = 'waiting'; return false; } f0 = f0 || f;
      ingest(await R.wFull.recognize(R.cv), b => ({ x0: b.x0 / f.W, y0: b.y0 / f.H, x1: b.x1 / f.W, y1: b.y1 / f.H }));
    }
    // 2) thin horizontal strips, so small labels aren't drowned out by the big numbers beside them
    {
      const f = frame(base, fl); const strip = document.createElement('canvas'), sg = strip.getContext('2d');
      const SH = 0.12, STEP = 0.06, M = 16;
      for (let y = 0; y < 1 - SH / 2; y += STEP) {
        const y0 = Math.round(y * f.H), h = Math.round(Math.min(SH, 1 - y) * f.H);
        strip.width = f.W + 2 * M; strip.height = h + 2 * M; sg.fillStyle = '#fff'; sg.fillRect(0, 0, strip.width, strip.height);
        sg.drawImage(R.cv, 0, y0, f.W, h, M, M, f.W, h);
        ingest(await R.wFull.recognize(strip), b => ({ x0: (b.x0 - M) / f.W, y0: (b.y0 - M + y0) / f.H, x1: (b.x1 - M) / f.W, y1: (b.y1 - M + y0) / f.H }));
      }
    }
    // the same thing seen at several sizes: keep one (labels by name, values by place; prefer a reading with a decimal point)
    const overlap = (a, b) => { const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0), iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
      if (ix <= 0 || iy <= 0) return 0; return ix * iy / Math.min((a.x1 - a.x0) * (a.y1 - a.y0), (b.x1 - b.x0) * (b.y1 - b.y0)); };
    const dedupe = (arr, same) => { const out = []; for (const x of arr) { const j = out.findIndex(y => same(x, y)); if (j < 0) out.push(x); else if (/\./.test(x.w ? x.w.t : '') && !/\./.test(out[j].w ? out[j].w.t : '')) out[j] = x; } return out; };
    const L = dedupe(labels, (a, b) => a.key === b.key && overlap(a.b, b.b) > 0.3);
    const nums = dedupe(numsAll, (a, b) => overlap(a.b, b.b) > 0.4), texts = dedupe(textsAll, (a, b) => overlap(a.b, b.b) > 0.4), clocks = dedupe(clocksAll, (a, b) => overlap(a.b, b.b) > 0.4);
    // ambiguous labels (Spin Rate, Speed) go to whichever group's labels they sit closest to
    const cen = g => { const Q = L.filter(l => l.fields.length === 1 && FIELDS[l.fields[0]][0] === g); if (!Q.length) return null; return { x: Q.reduce((a, l) => a + (l.b.x0 + l.b.x1) / 2, 0) / Q.length, y: Q.reduce((a, l) => a + (l.b.y0 + l.b.y1) / 2, 0) / Q.length }; };
    const cp = cen('p'), ch = cen('h');
    for (const l of L) if (l.fields.length > 1) {
      const c = { x: (l.b.x0 + l.b.x1) / 2, y: (l.b.y0 + l.b.y1) / 2 }, d = q => q ? Math.hypot(q.x - c.x, q.y - c.y) : 1e9;
      const g = (cp || ch) ? (d(cp) <= d(ch) ? 'p' : 'h') : FIELDS[l.fields[0]][0]; l.fields = l.fields.filter(k => FIELDS[k][0] === g).slice(0, 1);
    }
    // pair each label with the nearest value below it or to its right
    const pairs = [];
    for (const l of L) {
      const k = l.fields[0]; if (!k) continue;
      const lh = l.b.y1 - l.b.y0, lcx = (l.b.x0 + l.b.x1) / 2;
      for (const n of (TEXT[k] === 'word' ? texts : TEXT[k] === 'clock' ? clocks : nums)) {
        const ncx = (n.b.x0 + n.b.x1) / 2, nh = n.b.y1 - n.b.y0, dy = n.b.y0 - l.b.y1, dx = n.b.x0 - l.b.x1;
        let sc = null, box = null;
        if (overlap(l.b, n.b) > 0.5 && n.b.y1 > l.b.y1 + lh) { sc = 0.001; box = { x0: n.b.x0, y0: l.b.y1, x1: n.b.x1, y1: n.b.y1 }; }   // the value's box swallowed its label: the digits sit below the label
        else if (dy > -lh * 0.3 && dy < Math.max(lh * 6, nh * 1.5) && Math.abs(ncx - lcx) < Math.max(l.b.x1 - l.b.x0, n.b.x1 - n.b.x0) * 1.2) sc = Math.max(0, dy) + Math.abs(ncx - lcx) * 0.5;
        else if (Math.abs((n.b.y0 + n.b.y1) / 2 - (l.b.y0 + l.b.y1) / 2) < Math.max(lh, nh) * 0.8 && dx > -lh * 0.2 && dx < lh * 10) sc = dx * 0.8 + lh;
        if (sc != null) pairs.push({ k, l, n, s: sc, box });
      }
    }
    for (const p of pairs) { const nh = p.n.b.y1 - p.n.b.y0, lh = p.l.b.y1 - p.l.b.y0; p.s = p.s * Math.min(1, lh / nh); }   // bigger value → better match
    pairs.sort((a, b) => a.s - b.s);
    R.dbg = { raw: labels.map(l => l.key + '@' + l.b.y0.toFixed(2) + ':' + l.fields.join('/')), labels: L.map(l => l.key + ':' + l.fields.join('/') + JSON.stringify(l.b)), nums: nums.map(n => n.w.t + JSON.stringify(n.b)), pairs: pairs.length };
    const layout = {}, taken = new Set(), found = [];
    const rel = [];   // how far below its label, and how tall, each value sits (relative to label height)
    for (const p of pairs) { if (p.box) continue; const lh = p.l.b.y1 - p.l.b.y0, dy = p.n.b.y0 - p.l.b.y1; if (dy > 0 && dy < lh * 8) rel.push({ dy: dy / lh, h: (p.n.b.y1 - p.n.b.y0) / lh }); }
    const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1], RD = rel.length >= 3 ? { dy: med(rel.map(r => r.dy)), h: Math.max(...rel.map(r => r.h)) } : null;
    for (const p of pairs) {
      if (layout[p.k] || taken.has(p.n)) continue;
      taken.add(p.n);
      let vb = p.box || p.n.b;
      if (FTIN[p.k]) { const nh = vb.y1 - vb.y0, cy = (vb.y0 + vb.y1) / 2;
        for (const q of nums) { if (q === p.n || taken.has(q)) continue; const qy = (q.b.y0 + q.b.y1) / 2, gap = q.b.x0 - vb.x1;
          if (Math.abs(qy - cy) < nh * 0.6 && gap > -nh * 0.2 && gap < nh * 0.5 && (q.b.x1 - q.b.x0) < (vb.x1 - vb.x0) * 1.2) { vb = { x0: vb.x0, y0: Math.min(vb.y0, q.b.y0), x1: q.b.x1, y1: Math.max(vb.y1, q.b.y1) }; taken.add(q); } } }
      if (RD && p.n.b.y0 >= p.l.b.y1 - 0.002) { const lh = p.l.b.y1 - p.l.b.y0; vb = { x0: vb.x0, x1: vb.x1, y0: p.l.b.y1 + RD.dy * lh, y1: p.l.b.y1 + (RD.dy + RD.h) * lh }; }
      if (p.l && p.n.b.y0 >= p.l.b.y1 - 0.002) { const lc = (p.l.b.x0 + p.l.b.x1) / 2, hw = Math.max((vb.x1 - vb.x0) / 2, (p.l.b.x1 - p.l.b.x0) * 1.0, Math.abs(vb.x1 - lc), Math.abs(lc - vb.x0)); vb = { x0: lc - hw, y0: vb.y0, x1: lc + hw, y1: vb.y1 }; }   // values sit centered under their label
      layout[p.k] = { parts: FTIN[p.k] && (vb !== (p.box || p.n.b) || /['’"”]/.test(p.n.w.t)) ? 2 : 1, dec: ((p.n.w.t.match(/\.(\d+)/) || [, ''])[1] || '').length || DEC[p.k] || 0, x: vb.x0, y: vb.y0, w: vb.x1 - vb.x0, h: vb.y1 - vb.y0,
        label: p.l.key, lb: { x: p.l.b.x0, y: p.l.b.y0, w: p.l.b.x1 - p.l.b.x0, h: p.l.b.y1 - p.l.b.y0 } };
      found.push(p.k);
    }
    // TrackMan Trajectory view: one row of small labels, always Exit Speed · Spin Rate · L. Angle · Direction · Distance, value right under each
    {
      const ORDER = ['exitVelo', 'hitSpin', 'launch', 'bearing', 'dist'];
      const row = L.filter(l => ORDER.includes(l.fields[0]));
      const groups = row.map(a => row.filter(b => Math.abs((b.b.y0 + b.b.y1) / 2 - (a.b.y0 + a.b.y1) / 2) < (a.b.y1 - a.b.y0) * 0.6));
      const best = groups.sort((a, b) => new Set(b.map(l => l.fields[0])).size - new Set(a.map(l => l.fields[0])).size)[0] || [];
      const pts = []; for (const k of ORDER) { const l = best.find(l => l.fields[0] === k); if (l) pts.push({ i: ORDER.indexOf(k), x: (l.b.x0 + l.b.x1) / 2, l }); }
      if (pts.length >= 4) {
        const n = pts.length, mi = pts.reduce((a, p) => a + p.i, 0) / n, mx = pts.reduce((a, p) => a + p.x, 0) / n;
        const sl = pts.reduce((a, p) => a + (p.i - mi) * (p.x - mx), 0) / pts.reduce((a, p) => a + (p.i - mi) ** 2, 0);
        const lh = pts.reduce((a, p) => a + p.l.b.y1 - p.l.b.y0, 0) / n, ly1 = Math.max(...pts.map(p => p.l.b.y1));
        for (const k of ['exitVelo', 'hitSpin', 'launch', 'dist']) {
          const i = ORDER.indexOf(k), cx = mx + sl * (i - mi), hw = sl * 0.75;   // generous cell; the reader keeps only the middle value
          layout[k] = { exact: 1, parts: k === 'dist' ? 2 : 1, dec: k === 'exitVelo' || k === 'launch' ? 1 : 0, x: cx - hw, y: ly1 + lh * 0.45, w: hw * 2, h: lh * 4.3, label: 'row' };
          if (!found.includes(k)) found.push(k);
        }
        delete layout.bearing; R.view = 'trajectory';
        const img = colorFrame(); R.big = img ? findBigZone(img) : null; R.mini = !R.big && img ? findMiniZone(img) : null;
      } else { R.view = 'numbers'; R.mini = null; R.big = null; }
    }
    // TrackMan Numerical view (fixed order): Exit Speed · Launch Angle · Distance / Spin Rate · Contact Depth · Contact Height / Contact Side
    if (R.view !== 'trajectory') {
      const GRID = [['exitspeed', 'launchangle', 'distance'], ['spinrate', 'contactdepth', 'contactheight'], ['contactside']];
      const KEY = { exitspeed: 'exitVelo', launchangle: 'launch', distance: 'dist', spinrate: 'hitSpin', contactdepth: 'contactDepth', contactheight: 'contactHeight', contactside: 'contactSide' };
      const at = []; for (let r = 0; r < 3; r++) for (let c = 0; c < GRID[r].length; c++) {
        const ls = L.filter(l => l.key === GRID[r][c] || (GRID[r][c] === 'spinrate' && l.key === 'spin'));
        // a label in the tile grid (not the little "Exit speed" menu on the left): pick the one lined up with the others
        if (ls.length) at.push({ r, c, ls });
      }
      if (at.length >= 4 && new Set(at.map(a => a.r)).size >= 2) {
        // label height & row/column positions from the labels found (largest label of each name = the tile title)
        for (const a of at) a.l = a.ls.sort((x, y) => (y.b.y1 - y.b.y0) - (x.b.y1 - x.b.y0))[0];
        const lh = med(at.map(a => a.l.b.y1 - a.l.b.y0));
        const colX = [0, 1, 2].map(c => { const q = at.filter(a => a.c === c).map(a => (a.l.b.x0 + a.l.b.x1) / 2); return q.length ? med(q) : null; });
        const rowY = [0, 1, 2].map(r => { const q = at.filter(a => a.r === r).map(a => a.l.b.y1); return q.length ? med(q) : null; });
        const fill = arr => { const k = arr.map((v, i) => v == null ? null : [i, v]).filter(Boolean); if (k.length < 2) return null;
          const sp = (k[k.length - 1][1] - k[0][1]) / (k[k.length - 1][0] - k[0][0]); return arr.map((v, i) => v ?? k[0][1] + sp * (i - k[0][0])); };
        const cx = fill(colX), ry = fill(rowY);
        if (cx && ry) {
          const cw = Math.abs(cx[1] - cx[0]);
          for (const k of Object.keys(layout)) if (Object.values(KEY).includes(k)) delete layout[k];
          for (let r = 0; r < 3; r++) for (let c = 0; c < GRID[r].length; c++) {
            const k = KEY[GRID[r][c]];
            layout[k] = { exact: 1, parts: FTIN[k] ? 2 : 1, dec: DEC[k] || 0, x: cx[c] - cw * 0.46, y: ry[r] + lh * 1.2, w: cw * 0.92, h: lh * 6.4, label: 'grid' };
            if (!found.includes(k)) found.push(k);
          }
          R.view = 'numerical';
        }
      }
    }
    if (!found.some(k => k === 'speed' || k === 'exitVelo')) { R.state = 'notfound'; R.msg = 'Couldn’t find Pitch Speed or Exit Velo on that screen — show the TrackMan screen with those numbers and press Re-find.'; return false; }
    R.layout = { fields: layout, aspect: f0.w / f0.h, at: Date.now() }; saveLayout(); R.miss = 0; R.state = 'reading'; R.msg = ''; return true;
  }

  async function readPass() {
    const f = frame(Math.min(1, 1920 / (R.vid.videoWidth || 1920))); if (!f) return;
    if (R.layout.aspect && Math.abs(R.layout.aspect - f.w / f.h) > 0.05) { R.layout = null; return; }
    const vals = {}; let ok = 0, tried = 0;
    for (const [k, r] of Object.entries(R.layout.fields)) {
      tried++;
      if (TEXT[k]) { const res = await R.wFull.recognize(crop(r, f)); const raw = (res.data.text || '').trim();
        const t = TEXT[k] === 'clock' ? (raw.match(/\d{1,2}:\d{2}/) || [])[0] : (raw.split(/\s+/)[0] || '').replace(/[^A-Za-z-]/g, '');
        if (t && (TEXT[k] === 'clock' || t.length > 1)) { vals[k] = TEXT[k] === 'word' ? pitchName(t) : t; ok++; } continue; }
      const cimg = crop(r, f);
      let v = null;
      if (FTIN[k]) {
        // tell ' from " by shape, not by OCR: split the value into digit groups and tick marks (short marks at the top)
        const sg = splitFtIn(cimg); let t = '';
        if (sg && sg.groups.length && sg.groups.length <= 2 && sg.marks.length >= 1) {
          // each digit group read three ways (line, word, whole value); majority wins
          const whole = ((await R.wFt.recognize(cimg)).data.text || '').split(/\D+/).filter(Boolean), nums = [];
          for (let gi = 0; gi < sg.groups.length; gi++) { const gc = sg.groups[gi];
            const one = gc.width < gc.height * 0.75, A = ((await R.wNum.recognize(gc)).data.text || '').replace(/\D/g, ''), B = ((await (one ? R.wNum10 : R.wNum8).recognize(gc)).data.text || '').replace(/\D/g, ''), C = whole.length === sg.groups.length ? whole[gi] : '';
            const vs = [A, B, C].filter(Boolean), cnt = x => vs.filter(y => y === x).length; nums.push(await reconcile(vs.sort((a, b) => cnt(b) - cnt(a))[0] || '', gc.glyphs)); }
          if (nums.every(Boolean)) {
            const sign = sg.neg ? -1 : 1;
            if (nums.length === 2 && +nums[1] < 12) v = sign * (+nums[0] + +nums[1] / 12);          // F' I"
            else if (nums.length === 1 && sg.marks[0].after === 0 && sg.marks.length === 1 && sg.marks[0].ticks === 1) v = sign * +nums[0];   // F' only
            else if (nums.length === 1 && +nums[0] < 12) v = sign * +nums[0] / 12;                   // I" only (TrackMan drops 0')
            else if (nums.length === 1) v = ftinParse((sg.neg ? '-' : '') + nums[0], k);           // the ' mark ran into a digit: split by what fits
            if (v != null && nums.length === 1 && +nums[0] >= 12 && !(sg.marks[0].after === 0 && sg.marks[0].ticks === 1)) t = 'split ' + nums[0] + ' → ' + v;
            else if (v != null) { v = +v.toFixed(3); t = (sg.neg ? '-' : '') + nums[0] + (nums.length === 2 ? "'" + nums[1] + '"' : sg.marks[0].ticks === 1 ? "'" : '"'); }
          }
        }
        const res = t ? null : await R.wFt.recognize(cimg); if (!t) { t = (res.data.text || '').replace(/[—–~_]/g, '-').trim(); v = ftinParse(t, k); } R.raw[k] = t;
        if (v == null && res) { const ws = (res.data.words || []).map(w => w.text).join(''); v = ftinParse(ws, k); }
        if (v == null) { const r2 = await R.wFull.recognize(cimg); const t2 = (r2.data.text || '').trim(); if (t2) { R.raw[k] = t + ' / ' + t2; v = ftinParse(t2.replace(/[oO]/g, '0'), k); } }
      } else {
        const fix = t => { t = (t || '').replace(/[—–~_]/g, '-').replace(/\s+/g, ''); if (r.dec && !t.includes('.') && /^-?\d+$/.test(t) && t.replace('-', '').length > r.dec) t = t.slice(0, t.length - r.dec) + '.' + t.slice(-r.dec); return t; };
        const a = await R.wNum.recognize(cimg), b = await R.wNum8.recognize(cimg);   // two reads; keep the one Tesseract is surer of
        const ta = fix(a.data.text), tb = fix(b.data.text), va = numOf(ta), vb = numOf(tb);
        const okA = va != null && (!RANGE[k] || (va >= RANGE[k][0] && va <= RANGE[k][1])), okB = vb != null && (!RANGE[k] || (vb >= RANGE[k][0] && vb <= RANGE[k][1]));
        if (okA && okB && va !== vb) {
          const big = document.createElement('canvas'); big.width = cimg.width * 1.6; big.height = cimg.height * 1.6; const bg = big.getContext('2d'); bg.imageSmoothingQuality = 'high'; bg.drawImage(cimg, 0, 0, big.width, big.height);
          const c3 = await R.wNum.recognize(big), vc = numOf(fix(c3.data.text));
          v = vc === va ? va : vc === vb ? vb : (a.data.confidence >= b.data.confidence ? va : vb);
        } else v = okA ? va : okB ? vb : null;
        R.raw[k] = ta === tb ? ta : ta + ' / ' + tb;
        { const sg = splitFtIn(cimg); if (sg && sg.glyphs.length && sg.groups.length === 1) {   // check the digits against their shapes
            const fixed = await reconcile(v != null ? String(Math.abs(v)).replace('.', '') : '', sg.glyphs);
            if (/^\d+$/.test(fixed)) { const dec = r.dec || 0; let nv = dec && fixed.length > dec ? +(fixed.slice(0, -dec) + '.' + fixed.slice(-dec)) : +fixed; if ((v != null && v < 0) || sg.neg) nv = -nv;
              if (!RANGE[k] || (nv >= RANGE[k][0] && nv <= RANGE[k][1])) { if (nv !== v) R.raw[k] += ' → ' + nv; v = nv; } } } }
      }
      if (v != null && (!RANGE[k] || (v >= RANGE[k][0] && v <= RANGE[k][1]))) { vals[k] = v; ok++; }
    }
    R.miss = ok < Math.max(1, tried * 0.4) ? R.miss + 1 : 0;
    if (R.miss > 15) { R.layout = null; return; } // screen changed: find the numbers again
    if (R.big || R.mini) { const img = colorFrame(), t = img && (R.big ? readBall(img, R.big) : readTag(img, R.mini)); if (t) { R.loc = t; R.raw.zone = t.zu + ', ' + t.zv; } }
    // show every reading the moment it's read; small wobbles just correct the tile, a real change is a new pitch / swing
    Object.assign(R.last, vals);
    const P = Object.keys(FIELDS).filter(k => FIELDS[k][0] === 'p'), H = Object.keys(FIELDS).filter(k => FIELDS[k][0] === 'h');
    const pick = ks => { const o = {}; ks.forEach(k => { if (R.last[k] != null) o[k] = R.last[k]; }); return o; };
    const sig = ks => ks.map(k => R.last[k] ?? '').join('|');
    const changed = (ks, before) => { const b = before.split('|'), o = {}; ks.forEach((k, i) => { if (R.last[k] != null && String(R.last[k]) !== b[i]) o[k] = R.last[k]; }); return o; };
    if (vals.speed != null && (R.sentSpeed == null || Math.abs(vals.speed - R.sentSpeed) >= 0.5)) {
      R.sentSpeed = vals.speed; R.sent.p = sig(P); R.count.p++; R.onEvent && R.onEvent('pitch', pick(P));
    } else if (sig(P) !== R.sent.p) { const ch = changed(P, R.sent.p); R.sent.p = sig(P); if (Object.keys(ch).length) R.onEvent && R.onEvent('update', ch); }
    if (vals.exitVelo != null && (R.sentEV == null || Math.abs(vals.exitVelo - R.sentEV) >= 1)) {
      R.sentEV = vals.exitVelo; R.sent.h = sig(H); R.count.h++; R.sentLoc = R.loc ? R.loc.zu + ',' + R.loc.zv : ''; R.onEvent && R.onEvent('hit', Object.assign(pick(H), (R.big || R.mini) && R.loc ? R.loc : {}));
    } else if ((R.big || R.mini) && R.loc && R.loc.zu + ',' + R.loc.zv !== R.sentLoc && R.count.h) { R.onEvent && R.onEvent('update', Object.assign(changed(H, R.sent.h), R.loc)); R.sent.h = sig(H); R.sentLoc = R.loc.zu + ',' + R.loc.zv; }
    else if (sig(H) !== R.sent.h) { const ch = changed(H, R.sent.h); R.sent.h = sig(H); if (Object.keys(ch).length) R.onEvent && R.onEvent('update', ch); }
  }

  async function loop(id) {
    try { await workers(); } catch (e) { R.state = 'error'; R.msg = e.message; return; }
    while (R.run === id) {
      try {
        if (!R.vid.videoWidth) { R.state = 'waiting'; await new Promise(r => setTimeout(r, 400)); continue; }
        if (!R.layout || !R.layout.fields) {
          if (!(await locate(false))) await new Promise(r => setTimeout(r, 1500));
          continue;
        }
        R.state = 'reading'; await readPass();
      } catch (e) { console.warn('reader', e); await new Promise(r => setTimeout(r, 1000)); }
    }
  }

  R.start = stream => { R.stop(); R.stream = stream; R.vid.srcObject = stream; R.vid.play().catch(() => {}); R.sent = { p: '', h: '' }; R.prev = {}; R.hist = {}; R.sentSpeed = null; R.sentEV = null; R.run++; loop(R.run);
    stream.getVideoTracks().forEach(t => t.addEventListener('ended', () => { if (R.stream === stream) R.stop(); })); };
  R.stop = () => { R.run++; if (R.stream) R.stream.getTracks().forEach(t => t.stop()); R.stream = null; R.vid.srcObject = null; R.state = 'off'; };
  R.relocate = () => { R.layout = null; R.sent = { p: '', h: '' }; R.hist = {}; R.sentSpeed = null; R.sentEV = null; };
  R._split = c => splitFtIn(c);
  R._crop = k => { const f = frame(Math.min(1, 1800 / (R.vid.videoWidth || 1800)), R.flip); return crop(R.layout.fields[k], f); };
  window.CageReader = R;
})();
