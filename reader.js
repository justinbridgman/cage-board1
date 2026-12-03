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
    raw: {}, hist: {}, count: { p: 0, h: 0 }, sentSpeed: null, sentEV: null, cv: document.createElement('canvas'), cc: null, wFull: null, wNum: null, run: 0, miss: 0, last: {}, prev: {}, sent: { p: '', h: '' },
  };
  R.vid.muted = true; R.vid.playsInline = true; R.cc = R.cv.getContext('2d', { willReadFrequently: true });
  try { R.layout = JSON.parse(localStorage.getItem('tmLayout') || 'null'); R.flip = localStorage.getItem('tmFlip') === '1'; R.manualFlip = localStorage.getItem('tmFlipManual') === '1'; } catch (e) {}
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
  }
  // grab a frame, grayscale, dark text on light background (TrackMan is usually light-on-dark)
  function frame(scale, fl = R.flip) {
    const v = R.vid, w = v.videoWidth, h = v.videoHeight; if (!w || !h) return null;
    const W = Math.round(w * scale), H = Math.round(h * scale);
    R.cv.width = W; R.cv.height = H; R.cc.save(); if (fl) { R.cc.translate(W, 0); R.cc.scale(-1, 1); } R.cc.drawImage(v, 0, 0, W, H); R.cc.restore();
    const im = R.cc.getImageData(0, 0, W, H), d = im.data; let sum = 0;
    for (let i = 0; i < d.length; i += 4) { const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]; d[i] = d[i + 1] = d[i + 2] = g; sum += g; }
    if (sum / (d.length / 4) < 120) for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = 255 - d[i];
    R.cc.putImageData(im, 0, 0); return { W, H, w, h };
  }
  function crop(r, f) {
    const pad = { x: r.w * f.W * 0.6 + 10, y: r.h * f.H * 0.3 + 6 };
    const x = Math.max(0, (r.x * f.W) - pad.x), y = Math.max(0, (r.y * f.H) - pad.y), w = Math.min(f.W - x, r.w * f.W + 2 * pad.x), h = Math.min(f.H - y, r.h * f.H + 2 * pad.y);
    const c = document.createElement('canvas'), k = Math.max(0.25, Math.min(5, 60 / (r.h * f.H || 1))), M = 24;
    c.width = Math.round(w * k) + 2 * M; c.height = Math.round(h * k) + 2 * M;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high'; g.drawImage(R.cv, x, y, w, h, M, M, c.width - 2 * M, c.height - 2 * M);
    const im = g.getImageData(0, 0, c.width, c.height), d = im.data; let lo = 255, hi = 0;
    for (let i = 0; i < d.length; i += 4) { lo = Math.min(lo, d[i]); hi = Math.max(hi, d[i]); }
    const mid = (lo + hi) / 2; for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = d[i] < mid ? 0 : 255;
    g.putImageData(im, 0, 0); return c;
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
    pairs.sort((a, b) => a.s - b.s);
    R.dbg = { labels: L.map(l => l.key + ':' + l.fields.join('/') + JSON.stringify(l.b)), nums: nums.map(n => n.w.t + JSON.stringify(n.b)), pairs: pairs.length };
    const layout = {}, taken = new Set(), found = [];
    for (const p of pairs) {
      if (layout[p.k] || taken.has(p.n)) continue;
      taken.add(p.n);
      const vb = p.box || p.n.b;
      layout[p.k] = { dec: ((p.n.w.t.match(/\.(\d+)/) || [, ''])[1] || '').length, x: vb.x0, y: vb.y0, w: vb.x1 - vb.x0, h: vb.y1 - vb.y0,
        label: p.l.key, lb: { x: p.l.b.x0, y: p.l.b.y0, w: p.l.b.x1 - p.l.b.x0, h: p.l.b.y1 - p.l.b.y0 } };
      found.push(p.k);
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
      const res = await R.wNum.recognize(crop(r, f)); let txt = (res.data.text || '').replace(/[—–~_]/g, '-').replace(/\s+/g, '');
      R.raw[k] = txt;
      if (r.dec && !txt.includes('.') && /^-?\d+$/.test(txt) && txt.replace('-', '').length > r.dec) txt = txt.slice(0, txt.length - r.dec) + '.' + txt.slice(-r.dec);
      const v = numOf(txt);
      if (v != null && (!RANGE[k] || (v >= RANGE[k][0] && v <= RANGE[k][1]))) { vals[k] = v; ok++; }
    }
    R.miss = ok < Math.max(1, tried * 0.4) ? R.miss + 1 : 0;
    if (R.miss > 15) { R.layout = null; return; } // screen changed: find the numbers again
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
      R.sentEV = vals.exitVelo; R.sent.h = sig(H); R.count.h++; R.onEvent && R.onEvent('hit', pick(H));
    } else if (sig(H) !== R.sent.h) { const ch = changed(H, R.sent.h); R.sent.h = sig(H); if (Object.keys(ch).length) R.onEvent && R.onEvent('update', ch); }
  }

  async function loop(id) {
    try { await workers(); } catch (e) { R.state = 'error'; R.msg = e.message; return; }
    while (R.run === id) {
      try {
        if (!R.vid.videoWidth) { R.state = 'waiting'; await new Promise(r => setTimeout(r, 400)); continue; }
        if (!R.layout || !R.layout.fields) {
          let ok = false;
          for (const fl of (R.manualFlip ? [R.flip] : [R.flip, !R.flip])) {   // maybe the camera mirrors the picture: test it the other way round too (behind the scenes)
            if (await locate(fl)) { ok = true; if (fl !== R.flip) { R.flip = fl; try { localStorage.setItem('tmFlip', fl ? '1' : ''); } catch (e) {} } break; }
          }
          if (!ok) await new Promise(r => setTimeout(r, 1500));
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
  window.CageReader = R;
})();
