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
    maxHeight: ['h', ['maxheight', 'apex', 'peakheight']],
    hang: ['h', ['hangtime', 'hang']],
  };
  const TEXT = { type: 'word', tilt: 'clock' };
  const SKIP = ['spineff', 'spinefficiency', 'zonetime', 'speeddrop'];
  const RANGE = { speed: [30, 112], effVelo: [30, 115], spin: [0, 4000], spinAxis: [0, 360], ivb: [-40, 40], vb: [-90, 20], hb: [-40, 40], ext: [3, 9], relH: [1, 8], relSide: [-5, 5],
    vaa: [-15, 5], haa: [-8, 8], plateH: [-1, 6], plateSide: [-4, 4], exitVelo: [10, 125], launch: [-90, 90], bearing: [-90, 90], dist: [0, 620], hitSpin: [0, 9000], maxHeight: [0, 250], hang: [0, 10] };
  const PITCHES = ['Fastball', 'Four-Seam', 'Sinker', 'Two-Seam', 'Cutter', 'Slider', 'Sweeper', 'Slurve', 'Curveball', 'Knuckle Curve', 'Changeup', 'Splitter', 'Knuckleball'];
  const pitchName = t => { const n = String(t).toLowerCase().replace(/[^a-z]/g, ''); if (n.length < 3) return t;
    const hit = PITCHES.find(p => { const q = p.toLowerCase().replace(/[^a-z]/g, ''); return q === n || (n.length >= 5 && (q.startsWith(n) || n.startsWith(q.slice(0, 6)))); });
    return hit || t[0].toUpperCase() + t.slice(1).toLowerCase(); };
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z]/g, '');
  const numOf = t => { const m = String(t || '').replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, '0').match(/^[^\d-]*(-?\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : null; };

  const R = {
    state: 'off', found: [], layout: null, stream: null, vid: document.createElement('video'), onEvent: null, msg: '',
    raw: {}, cv: document.createElement('canvas'), cc: null, wFull: null, wNum: null, run: 0, miss: 0, last: {}, prev: {}, sent: { p: '', h: '' },
  };
  R.vid.muted = true; R.vid.playsInline = true; R.cc = R.cv.getContext('2d', { willReadFrequently: true });
  try { R.layout = JSON.parse(localStorage.getItem('tmLayout') || 'null'); R.flip = localStorage.getItem('tmFlip') === '1'; } catch (e) {}
  R.setFlip = on => { R.flip = !!on; try { localStorage.setItem('tmFlip', on ? '1' : ''); } catch (e) {} R.layout = null; };
  const saveLayout = () => { try { localStorage.setItem('tmLayout', JSON.stringify(R.layout)); } catch (e) {} };

  function loadLib() {
    if (window.Tesseract) return Promise.resolve();
    return new Promise((ok, bad) => { const s = document.createElement('script'); s.src = base + 'tesseract.min.js'; s.onload = ok; s.onerror = () => bad(new Error('reader engine failed to load')); document.head.appendChild(s); });
  }
  async function workers() {
    await loadLib();
    const opt = { workerPath: base + 'worker.min.js', corePath: base + 'core', langPath: base + 'lang', gzip: true };
    if (!R.wFull) R.wFull = await Tesseract.createWorker('eng', 1, opt);
    if (!R.wNum) { R.wNum = await Tesseract.createWorker('eng', 1, opt); await R.wNum.setParameters({ tessedit_char_whitelist: '0123456789.-', tessedit_pageseg_mode: '7' }); }
  }
  // grab a frame, grayscale, dark text on light background (TrackMan is usually light-on-dark)
  function frame(scale) {
    const v = R.vid, w = v.videoWidth, h = v.videoHeight; if (!w || !h) return null;
    const W = Math.round(w * scale), H = Math.round(h * scale);
    R.cv.width = W; R.cv.height = H; R.cc.save(); if (R.flip) { R.cc.translate(W, 0); R.cc.scale(-1, 1); } R.cc.drawImage(v, 0, 0, W, H); R.cc.restore();
    const im = R.cc.getImageData(0, 0, W, H), d = im.data; let sum = 0;
    for (let i = 0; i < d.length; i += 4) { const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; d[i] = d[i + 1] = d[i + 2] = g; sum += g; }
    if (sum / (d.length / 4) < 120) for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = 255 - d[i];
    R.cc.putImageData(im, 0, 0); return { W, H, w, h };
  }
  function crop(r, f) {
    const pad = { x: r.w * f.W * 0.6 + 10, y: r.h * f.H * 0.3 + 6 };
    const x = Math.max(0, (r.x * f.W) - pad.x), y = Math.max(0, (r.y * f.H) - pad.y), w = Math.min(f.W - x, r.w * f.W + 2 * pad.x), h = Math.min(f.H - y, r.h * f.H + 2 * pad.y);
    const c = document.createElement('canvas'), k = Math.max(1, Math.min(5, 70 / (r.h * f.H || 1))), M = 24;
    c.width = Math.round(w * k) + 2 * M; c.height = Math.round(h * k) + 2 * M;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high'; g.drawImage(R.cv, x, y, w, h, M, M, c.width - 2 * M, c.height - 2 * M);
    const im = g.getImageData(0, 0, c.width, c.height), d = im.data; let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) { lo = Math.min(lo, d[i]); hi = Math.max(hi, d[i]); }
    const mid = (lo + hi) / 2; for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = d[i] < mid ? 0 : 255;
    g.putImageData(im, 0, 0); return c;
  }

  async function locate() {
    R.state = 'finding'; R.msg = 'Finding the numbers on the TrackMan screen…';
    const f = frame(Math.min(1, 1800 / (R.vid.videoWidth || 1800))); if (!f) { R.state = 'waiting'; return false; }
    const res = await R.wFull.recognize(R.cv);
    const words = []; for (const ln of (res.data.lines || [])) for (const w of ln.words || []) words.push({ t: w.text, b: w.bbox, line: ln });
    // label matches: longest run of up to 4 words on one line that equals a known label
    const labels = [], used = new Set();
    for (const ln of (res.data.lines || [])) {
      const ws = (ln.words || []);
      for (let i = 0; i < ws.length; i++) {
        for (let n = Math.min(4, ws.length - i); n >= 1; n--) {
          const grp = ws.slice(i, i + n), key = norm(grp.map(w => w.text).join(''));
          if (!key || SKIP.includes(key)) { if (SKIP.includes(key)) { grp.forEach(w => used.add(w)); i += n - 1; break; } continue; }
          const hits = Object.keys(FIELDS).filter(k => FIELDS[k][1].includes(key));
          if (hits.length) {
            const b = { x0: Math.min(...grp.map(w => w.bbox.x0)), y0: Math.min(...grp.map(w => w.bbox.y0)), x1: Math.max(...grp.map(w => w.bbox.x1)), y1: Math.max(...grp.map(w => w.bbox.y1)) };
            labels.push({ key, fields: key === 'spinrate' || key === 'spin' ? ['spin', 'hitSpin'] : key === 'speed' || key === 'velocity' ? ['speed', 'exitVelo'] : hits, b });
            grp.forEach(w => used.add(w)); i += n - 1; break;
          }
        }
      }
    }
    // ambiguous labels (Spin Rate, Speed) go to whichever group's labels they sit closest to
    const cen = g => { const L = labels.filter(l => l.fields.length === 1 && FIELDS[l.fields[0]][0] === g); if (!L.length) return null; return { x: L.reduce((a, l) => a + (l.b.x0 + l.b.x1) / 2, 0) / L.length, y: L.reduce((a, l) => a + (l.b.y0 + l.b.y1) / 2, 0) / L.length }; };
    const cp = cen('p'), ch = cen('h');
    for (const l of labels) if (l.fields.length > 1) {
      const c = { x: (l.b.x0 + l.b.x1) / 2, y: (l.b.y0 + l.b.y1) / 2 }, d = q => q ? Math.hypot(q.x - c.x, q.y - c.y) : 1e9;
      const g = d(cp) <= d(ch) ? 'p' : 'h'; l.fields = l.fields.filter(k => FIELDS[k][0] === g).slice(0, 1);
    }
    // pair each label with the nearest number below it or to its right
    const nums = words.filter(w => !used.has(w) && numOf(w.t) != null && /\d/.test(w.t) && !/^\d{1,2}:\d{2}$/.test(w.t)).map(w => ({ w, b: w.b }));
    const texts = words.filter(w => !used.has(w) && /^[A-Za-z][A-Za-z-]{2,}$/.test(w.t)).map(w => ({ w, b: w.b }));
    const clocks = words.filter(w => !used.has(w) && /^\d{1,2}:\d{2}$/.test(w.t)).map(w => ({ w, b: w.b }));
    const pairs = [];
    for (const l of labels) {
      const k = l.fields[0]; if (!k) continue;
      const lh = l.b.y1 - l.b.y0, lcx = (l.b.x0 + l.b.x1) / 2;
      for (const n of (TEXT[k] === 'word' ? texts : TEXT[k] === 'clock' ? clocks : nums)) {
        const ncx = (n.b.x0 + n.b.x1) / 2, dy = n.b.y0 - l.b.y1, dx = n.b.x0 - l.b.x1;
        let s = null;
        if (dy > -lh * 0.3 && dy < lh * 5 && Math.abs(ncx - lcx) < Math.max(l.b.x1 - l.b.x0, n.b.x1 - n.b.x0) * 1.2) s = Math.max(0, dy) + Math.abs(ncx - lcx) * 0.5;
        else if (Math.abs((n.b.y0 + n.b.y1) / 2 - (l.b.y0 + l.b.y1) / 2) < lh * 0.8 && dx > -2 && dx < lh * 10) s = dx * 0.8 + lh;
        if (s != null) pairs.push({ k, l, n, s });
      }
    }
    pairs.sort((a, b) => a.s - b.s);
    const layout = {}, taken = new Set(), found = [];
    for (const p of pairs) {
      if (layout[p.k] || taken.has(p.n.w)) continue;
      taken.add(p.n.w);
      layout[p.k] = { dec: ((p.n.w.t.match(/\.(\d+)/) || [, ''])[1] || '').length, x: p.n.b.x0 / f.W, y: p.n.b.y0 / f.H, w: (p.n.b.x1 - p.n.b.x0) / f.W, h: (p.n.b.y1 - p.n.b.y0) / f.H, label: p.l.key, lb: { x: p.l.b.x0 / f.W, y: p.l.b.y0 / f.H, w: (p.l.b.x1 - p.l.b.x0) / f.W, h: (p.l.b.y1 - p.l.b.y0) / f.H } };
      found.push(p.k);
    }
    if (!found.some(k => k === 'speed' || k === 'exitVelo')) { R.state = 'notfound'; R.msg = 'Couldn’t find Pitch Speed or Exit Speed on that screen — show the TrackMan pitch screen and press Re-find.'; return false; }
    R.layout = { fields: layout, aspect: f.w / f.h, at: Date.now() }; saveLayout(); R.miss = 0; R.state = 'reading'; R.msg = ''; return true;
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
      const res = await R.wNum.recognize(crop(r, f)); let txt = (res.data.text || '').replace(/[—–~_]/g, '-').replace(/\s+/g, '');
      R.raw[k] = txt;
      if (r.dec && !txt.includes('.') && /^-?\d+$/.test(txt) && txt.replace('-', '').length > r.dec) txt = txt.slice(0, txt.length - r.dec) + '.' + txt.slice(-r.dec);
      const v = numOf(txt);
      if (v != null && (!RANGE[k] || (v >= RANGE[k][0] && v <= RANGE[k][1]))) { vals[k] = v; ok++; }
    }
    R.miss = ok < Math.max(1, tried * 0.4) ? R.miss + 1 : 0;
    if (R.miss > 15) { R.layout = null; return; } // screen changed: find the numbers again
    // accept a value once it reads the same twice in a row
    const stable = {}; for (const k in vals) if (R.prev[k] === vals[k]) stable[k] = vals[k];
    R.prev = vals; Object.assign(R.last, stable);
    const P = Object.keys(FIELDS).filter(k => FIELDS[k][0] === 'p'), H = Object.keys(FIELDS).filter(k => FIELDS[k][0] === 'h');
    const pick = ks => { const o = {}; ks.forEach(k => { if (stable[k] != null) o[k] = stable[k]; }); return o; };
    const sig = ks => ks.map(k => stable[k] ?? '').join('|');
    const ps = sig(P.filter(k => k !== 'type')), hs = sig(H);
    if (stable.speed != null && ps !== R.sent.p) { R.sent.p = ps; R.onEvent && R.onEvent('pitch', pick(P)); }
    if (stable.exitVelo != null && hs !== R.sent.h) { R.sent.h = hs; R.onEvent && R.onEvent('hit', pick(H)); }
  }

  async function loop(id) {
    try { await workers(); } catch (e) { R.state = 'error'; R.msg = e.message; return; }
    while (R.run === id) {
      try {
        if (!R.vid.videoWidth) { R.state = 'waiting'; await new Promise(r => setTimeout(r, 400)); continue; }
        if (!R.layout || !R.layout.fields) {
          if (await locate()) continue;
          R.flip = !R.flip;                                   // maybe the camera mirrors the picture: try it the other way round
          if (await locate()) { try { localStorage.setItem('tmFlip', R.flip ? '1' : ''); } catch (e) {} continue; }
          R.flip = !R.flip; await new Promise(r => setTimeout(r, 2500)); continue;
        }
        R.state = 'reading'; await readPass();
      } catch (e) { console.warn('reader', e); await new Promise(r => setTimeout(r, 1000)); }
    }
  }

  R.start = stream => { R.stop(); R.stream = stream; R.vid.srcObject = stream; R.vid.play().catch(() => {}); R.sent = { p: '', h: '' }; R.prev = {}; R.run++; loop(R.run);
    stream.getVideoTracks().forEach(t => t.addEventListener('ended', () => { if (R.stream === stream) R.stop(); })); };
  R.stop = () => { R.run++; if (R.stream) R.stream.getTracks().forEach(t => t.stop()); R.stream = null; R.vid.srcObject = null; R.state = 'off'; };
  R.relocate = () => { R.layout = null; R.sent = { p: '', h: '' }; };
  window.CageReader = R;
})();
