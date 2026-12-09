// Photo editor: take a picture or choose one, then rotate, straighten, flip, zoom and crop it.
// PhotoEditor.open({ title, aspect, src, name }) -> Promise<File|null>
//   aspect: 'original' | 'free' | number (width / height). src: an existing image URL to edit.
(function () {
  'use strict';
  const css = `
  .pe::backdrop{background:#0d120e}
  .pe:not([open]){display:none}
  .pe{position:fixed;inset:0;z-index:1000;margin:0;border:0;width:100%;height:100%;max-width:none;max-height:none;background:#0d120e;color:#eef3ee;display:flex;flex-direction:column;font:15px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;
    padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);touch-action:none;-webkit-user-select:none;user-select:none}
  .pe *{box-sizing:border-box}
  .pe-top{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px}
  .pe-top h2{margin:0;font:600 17px system-ui;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pe-b{min-height:44px;min-width:44px;padding:0 16px;border-radius:12px;border:1px solid rgba(255,255,255,.18);background:rgba(255,255,255,.06);color:inherit;font:600 15px system-ui;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px}
  .pe-tools[hidden]{display:none}
  .pe-b{white-space:nowrap}
  .pe-b:hover{background:rgba(255,255,255,.12)}.pe-b:disabled{opacity:.4;cursor:default}
  .pe-b.main{background:#3d8b5a;border-color:#3d8b5a;color:#fff}.pe-b.main:hover{background:#469d66}
  .pe-b svg{width:22px;height:22px}
  .pe-b.ico{padding:0;width:48px}
  .pe-stage{position:relative;flex:1;min-height:0;overflow:hidden}
  .pe-stage canvas{position:absolute;inset:0;width:100%;height:100%;cursor:grab}
  .pe-stage canvas.drag{cursor:grabbing}
  .pe-src{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:20px;text-align:center}
  .pe-src .pe-b{min-width:260px;min-height:56px;font-size:16px}
  .pe-src p{color:#a7b4a9;margin:6px 0 0;max-width:340px}
  .pe-drop{outline:3px dashed #3d8b5a;outline-offset:-14px}
  .pe-cam{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#000}
  .pe-cam video{max-width:100%;max-height:calc(100% - 96px);object-fit:contain}
  .pe-cam .pe-shut{width:72px;height:72px;border-radius:50%;border:5px solid #fff;background:rgba(255,255,255,.25);cursor:pointer;margin:12px}
  .pe-cam .pe-shut:active{background:#fff}
  .pe-camrow{display:flex;align-items:center;gap:22px}
  .pe-tools{padding:8px 12px 12px;display:flex;flex-direction:column;gap:10px;align-items:center}
  .pe-row{display:flex;gap:8px;align-items:center;justify-content:center;flex-wrap:wrap;max-width:760px;width:100%}
  .pe-chips{display:flex;gap:6px;overflow-x:auto;max-width:100%;padding:2px;scrollbar-width:none}
  .pe-chips button{flex:none;min-height:36px;padding:0 14px;border-radius:99px;border:1px solid rgba(255,255,255,.18);background:none;color:#cfd9d0;font:600 14px system-ui;cursor:pointer}
  .pe-chips button[aria-pressed=true]{background:#eef3ee;color:#0d120e;border-color:#eef3ee}
  .pe-sl{display:flex;align-items:center;gap:10px;flex:1;min-width:200px;max-width:340px;color:#a7b4a9;font-size:13px}
  .pe-sl input{flex:1;accent-color:#3d8b5a;height:28px}
  .pe-sl output{min-width:42px;text-align:right;color:#eef3ee;font-variant-numeric:tabular-nums}
  .pe-hint{color:#8e9c90;font-size:13px;text-align:center}
  .pe-busy{position:absolute;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.5);font-weight:600}
  @media (max-width:560px){.pe-top .pe-lbl{display:none}.pe-sl{min-width:0;flex-basis:100%;max-width:none}}
  @media (hover:none){.pe-hint .mouse{display:none}}@media (hover:hover){.pe-hint .touch{display:none}}`;
  const I = {
    l: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    r: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
    f: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18M8 7l-5 5 5 5V7zM16 7l5 5-5 5V7z"/></svg>',
    cam: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/></svg>',
    img: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/></svg>',
    sw: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h13l-3-3M20 15H7l3 3"/></svg>',
  };
  const ASPECTS = [['original', 'Original'], ['free', 'Free'], [1, 'Square'], [4 / 5, 'Portrait 4:5'], [3 / 4, '3:4'], [4 / 3, '4:3'], [16 / 9, '16:9']];
  const MAX_OUT = 3200, HANDLE = 22;
  let styled = false;
  const touchFirst = () => matchMedia('(pointer: coarse)').matches;

  function open(o = {}) {
    if (!styled) { const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st); styled = true; }
    return new Promise(resolve => {
      const root = document.createElement('dialog'); root.className = 'pe'; root.setAttribute('aria-label', o.title || 'Edit photo');
      root.innerHTML = `<div class="pe-top"><button class="pe-b" data-x type="button">Cancel</button><h2>${(o.title || 'Photo').replace(/[<>&]/g, '')}</h2><button class="pe-b main" data-ok type="button" disabled>Use photo</button></div>
        <div class="pe-stage"><canvas aria-label="Photo. Drag to move, pinch or scroll to zoom, drag the corners to crop."></canvas></div>
        <div class="pe-tools" hidden>
          <div class="pe-chips" role="group" aria-label="Crop shape">${ASPECTS.map(([v, l]) => `<button type="button" data-a="${v}">${l}</button>`).join('')}</div>
          <div class="pe-row">
            <button class="pe-b ico" data-rl type="button" title="Rotate left" aria-label="Rotate left">${I.l}</button>
            <button class="pe-b ico" data-rr type="button" title="Rotate right" aria-label="Rotate right">${I.r}</button>
            <button class="pe-b ico" data-fl type="button" title="Flip" aria-label="Flip left to right">${I.f}</button>
            <label class="pe-sl">Straighten<input type="range" min="-45" max="45" step="0.5" value="0" data-st aria-label="Straighten"><output data-sto>0°</output></label>
            <label class="pe-sl">Zoom<input type="range" min="0" max="1" step="0.001" value="0" data-zm aria-label="Zoom"><output data-zmo>1×</output></label>
          </div>
          <div class="pe-row"><button class="pe-b" data-new type="button">${I.img}<span class="pe-lbl">Different photo</span></button><button class="pe-b" data-reset type="button">Reset</button></div>
          <div class="pe-hint"><span class="touch">Drag to move · pinch to zoom · drag a corner to crop</span><span class="mouse">Drag to move · scroll to zoom · drag a corner to crop · arrow keys nudge</span></div>
        </div>`;
      document.body.appendChild(root); root.showModal();
      root.addEventListener('cancel', e => { e.preventDefault(); done(null); });
      const prevOverflow = document.body.style.overflow; document.body.style.overflow = 'hidden';
      const $ = s => root.querySelector(s), stage = $('.pe-stage'), cv = $('canvas'), ctx = cv.getContext('2d');
      let img = null, name = o.name || 'photo', srcType = 'image/jpeg';
      // view state (stage CSS pixels): frame rectangle; image centre offset; scale; rotation; flip
      let F = null, pan = { x: 0, y: 0 }, s = 1, quarter = 0, fine = 0, flip = 1, aspect = o.aspect ?? 'original', minS = 1, stream = null;
      const done = v => { stopCam(); document.removeEventListener('paste', onPaste); window.removeEventListener('resize', onResize); document.removeEventListener('keydown', onKey, true); document.body.style.overflow = prevOverflow; if (root.open) root.close(); root.remove(); resolve(v); };

      // ---------- picking a photo ----------
      function chooser() {
        $('.pe-tools').hidden = true; $('[data-ok]').disabled = true; img = null; draw();
        const w = document.createElement('div'); w.className = 'pe-src';
        const canLive = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && !touchFirst();
        w.innerHTML = `<button class="pe-b main" data-cam type="button">${I.cam} Take a photo</button><button class="pe-b" data-pick type="button">${I.img} Choose a photo</button>
          <p>${touchFirst() ? 'Use your camera or pick one from your photos.' : 'Or drag a picture here, or paste one.'} You can rotate, straighten and crop it next.</p>`;
        stage.appendChild(w);
        const pick = capture => { const i = document.createElement('input'); i.type = 'file'; i.accept = 'image/*'; if (capture) i.setAttribute('capture', 'environment'); i.onchange = () => { if (i.files[0]) { w.remove(); load(i.files[0]); } }; i.click(); };
        w.querySelector('[data-pick]').onclick = () => pick(false);
        w.querySelector('[data-cam]').onclick = () => canLive ? (w.remove(), camera()) : pick(true);
      }
      stage.addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('pe-drop'); });
      stage.addEventListener('dragleave', () => stage.classList.remove('pe-drop'));
      stage.addEventListener('drop', e => { e.preventDefault(); stage.classList.remove('pe-drop'); const f = [...(e.dataTransfer.files || [])].find(f => /^image\//.test(f.type)); if (f) { stage.querySelector('.pe-src')?.remove(); load(f); } });
      const onPaste = e => { const f = [...(e.clipboardData?.files || [])].find(f => /^image\//.test(f.type)); if (f) { stage.querySelector('.pe-src')?.remove(); load(f); } };
      document.addEventListener('paste', onPaste);

      async function camera(facing = 'environment') {
        const w = document.createElement('div'); w.className = 'pe-cam';
        w.innerHTML = `<video playsinline autoplay muted></video><div class="pe-camrow"><button class="pe-b" data-back type="button">Back</button><button class="pe-shut" type="button" aria-label="Take photo"></button><button class="pe-b ico" data-sw type="button" title="Switch camera" aria-label="Switch camera">${I.sw}</button></div>`;
        stage.appendChild(w); const v = w.querySelector('video');
        try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 3840 }, height: { ideal: 2160 } }, audio: false }); v.srcObject = stream; }
        catch (e) { w.remove(); chooser(); toast('The camera isn’t available. Check that the browser is allowed to use it.'); return; }
        w.querySelector('[data-back]').onclick = () => { stopCam(); w.remove(); chooser(); };
        w.querySelector('[data-sw]').onclick = () => { stopCam(); w.remove(); camera(facing === 'environment' ? 'user' : 'environment'); };
        w.querySelector('.pe-shut').onclick = async () => {
          const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
          const x = c.getContext('2d'); if (facing === 'user') { x.translate(c.width, 0); x.scale(-1, 1); } x.drawImage(v, 0, 0);
          stopCam(); w.remove(); name = 'camera-' + new Date().toISOString().slice(0, 10); start(await createImageBitmap(c));
        };
      }
      function stopCam() { if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; } }

      async function load(file) {
        busy(true);
        try {
          name = (file.name || 'photo').replace(/\.[^.]+$/, ''); srcType = file.type || 'image/jpeg';
          let bmp; try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (e) {
            bmp = await new Promise((ok, no) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => no(new Error('That file isn’t a picture this browser can open.')); im.src = URL.createObjectURL(file); });
          }
          start(bmp);
        } catch (e) { toast(e.message || 'Couldn’t open that picture.'); chooser(); }
        busy(false);
      }
      async function loadUrl(url) {
        busy(true);
        try { const r = await fetch(url, { credentials: 'same-origin' }); if (!r.ok) throw new Error(); const b = await r.blob(); srcType = b.type; start(await createImageBitmap(b, { imageOrientation: 'from-image' })); }
        catch (e) { toast('Couldn’t open that picture.'); chooser(); }
        busy(false);
      }
      function busy(on) { let b = stage.querySelector('.pe-busy'); if (on && !b) { b = document.createElement('div'); b.className = 'pe-busy'; b.textContent = 'Opening…'; stage.appendChild(b); } if (!on && b) b.remove(); }
      function toast(m) { const t = document.createElement('div'); t.className = 'pe-busy'; t.style.background = 'rgba(0,0,0,.75)'; t.style.padding = '20px'; t.style.textAlign = 'center'; t.textContent = m; stage.appendChild(t); setTimeout(() => t.remove(), 3500); }

      // ---------- geometry ----------
      const W = () => stage.clientWidth, H = () => stage.clientHeight;
      const theta = () => (quarter * 90 + fine) * Math.PI / 180;
      const rotW = () => (quarter % 2 ? img.height : img.width), rotH = () => (quarter % 2 ? img.width : img.height);
      function ratio() { return aspect === 'original' ? rotW() / rotH() : aspect === 'free' ? (F ? F.w / F.h : rotW() / rotH()) : +aspect; }
      function fitFrame(r) {
        const pad = Math.min(28, W() * .06), mw = W() - pad * 2, mh = H() - pad * 2;
        let w = mw, h = w / r; if (h > mh) { h = mh; w = h * r; }
        F = { x: (W() - w) / 2, y: (H() - h) / 2, w, h };
      }
      // smallest scale at which the (rotated) image still covers the whole frame
      function coverScale() {
        const t = theta(), c = Math.abs(Math.cos(t)), si = Math.abs(Math.sin(t));
        return Math.max((F.w * c + F.h * si) / img.width, (F.w * si + F.h * c) / img.height);
      }
      const centre = () => ({ x: W() / 2 + pan.x, y: H() / 2 + pan.y });
      function toImg(px, py) { const C = centre(), t = -theta(), dx = px - C.x, dy = py - C.y; return { x: (dx * Math.cos(t) - dy * Math.sin(t)) / s * flip, y: (dx * Math.sin(t) + dy * Math.cos(t)) / s }; }
      function toStage(ix, iy) { const C = centre(), t = theta(), x = ix * s * flip, y = iy * s; return { x: C.x + x * Math.cos(t) - y * Math.sin(t), y: C.y + x * Math.sin(t) + y * Math.cos(t) }; }
      function clamp() {
        minS = coverScale(); if (s < minS) s = minS;
        // keep the frame inside the picture: nudge the picture until every frame corner lies on it
        for (let k = 0; k < 4; k++) {
          const pts = [[F.x, F.y], [F.x + F.w, F.y], [F.x, F.y + F.h], [F.x + F.w, F.y + F.h]].map(p => toImg(...p));
          let ox = 0, oy = 0; const hw = img.width / 2, hh = img.height / 2;
          for (const p of pts) { if (p.x > hw) ox = Math.max(ox, p.x - hw); if (p.x < -hw) ox = Math.min(ox, p.x + hw); if (p.y > hh) oy = Math.max(oy, p.y - hh); if (p.y < -hh) oy = Math.min(oy, p.y + hh); }
          if (!ox && !oy) break;
          const a = toStage(0, 0), b = toStage(ox, oy); pan.x += b.x - a.x; pan.y += b.y - a.y;
        }
        syncZoom();
      }
      const maxS = () => Math.max(minS * 8, minS);
      function syncZoom() { const z = $('[data-zm]'); z.value = Math.log(s / minS) / Math.log(maxS() / minS) || 0; $('[data-zmo]').textContent = (s / minS).toFixed(1) + '×'; }

      function start(bmp) {
        img = bmp; quarter = 0; fine = 0; flip = 1; aspect = o.aspect ?? 'original';
        $('.pe-tools').hidden = false; $('[data-ok]').disabled = false; $('[data-st]').value = 0; $('[data-sto]').textContent = '0°';
        requestAnimationFrame(() => { layout(); reframe(true); });
      }
      function reframe(resetPan) {
        fitFrame(ratio()); if (resetPan) pan = { x: F.x + F.w / 2 - W() / 2, y: F.y + F.h / 2 - H() / 2 };
        s = 0; clamp(); markAspect(); draw();
      }
      function markAspect() { root.querySelectorAll('[data-a]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.a === String(aspect)))); }
      function layout() { const d = devicePixelRatio || 1; cv.width = Math.round(W() * d); cv.height = Math.round(H() * d); }

      function paint(c, w, h) {
        c.save(); c.translate(w / 2 + pan.x, h / 2 + pan.y); c.rotate(theta()); c.scale(s * flip, s);
        c.imageSmoothingQuality = 'high'; c.drawImage(img, -img.width / 2, -img.height / 2); c.restore();
      }
      function draw() {
        const d = devicePixelRatio || 1; ctx.setTransform(d, 0, 0, d, 0, 0); ctx.clearRect(0, 0, W(), H());
        if (!img || !F) return;
        paint(ctx, W(), H());
        // dim outside the crop, then frame, thirds grid and corner handles
        ctx.fillStyle = 'rgba(8,12,9,.62)'; ctx.beginPath(); ctx.rect(0, 0, W(), H()); ctx.rect(F.x, F.y, F.w, F.h); ctx.fill('evenodd');
        ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 1.5; ctx.strokeRect(F.x, F.y, F.w, F.h);
        ctx.strokeStyle = 'rgba(255,255,255,.28)'; ctx.lineWidth = 1; ctx.beginPath();
        for (let i = 1; i < 3; i++) { ctx.moveTo(F.x + F.w * i / 3, F.y); ctx.lineTo(F.x + F.w * i / 3, F.y + F.h); ctx.moveTo(F.x, F.y + F.h * i / 3); ctx.lineTo(F.x + F.w, F.y + F.h * i / 3); }
        ctx.stroke(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 4; ctx.lineCap = 'round'; const L = 18;
        for (const [x, y, sx, sy] of [[F.x, F.y, 1, 1], [F.x + F.w, F.y, -1, 1], [F.x, F.y + F.h, 1, -1], [F.x + F.w, F.y + F.h, -1, -1]]) { ctx.beginPath(); ctx.moveTo(x, y + sy * L); ctx.lineTo(x, y); ctx.lineTo(x + sx * L, y); ctx.stroke(); }
      }

      // ---------- gestures ----------
      const pts = new Map(); let mode = null, last = null, pinch = null, corner = null;
      const pos = e => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
      function hitCorner(p) {
        const cs = [[F.x, F.y], [F.x + F.w, F.y], [F.x, F.y + F.h], [F.x + F.w, F.y + F.h]];
        const r = touchFirst() ? HANDLE * 1.6 : HANDLE;
        const i = cs.findIndex(([x, y]) => Math.abs(p.x - x) < r && Math.abs(p.y - y) < r); return i < 0 ? null : i;
      }
      cv.addEventListener('pointerdown', e => {
        if (!img) return; cv.setPointerCapture(e.pointerId); const p = pos(e); pts.set(e.pointerId, p);
        if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), s, m: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; mode = 'pinch'; return; }
        corner = hitCorner(p); mode = corner !== null ? 'corner' : 'pan'; last = p; cv.classList.add('drag');
      });
      cv.addEventListener('pointermove', e => {
        if (!img) return; const p = pos(e);
        if (!pts.has(e.pointerId)) { cv.style.cursor = hitCorner(p) !== null ? (hitCorner(p) % 3 ? 'nesw-resize' : 'nwse-resize') : ''; return; }
        pts.set(e.pointerId, p);
        if (mode === 'pinch' && pts.size >= 2) { const [a, b] = [...pts.values()]; const d = Math.hypot(a.x - b.x, a.y - b.y), m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; zoomAt(pinch.s * d / pinch.d, m); pan.x += m.x - pinch.m.x; pan.y += m.y - pinch.m.y; pinch.m = m; clamp(); draw(); return; }
        if (mode === 'pan') { pan.x += p.x - last.x; pan.y += p.y - last.y; last = p; clamp(); draw(); return; }
        if (mode === 'corner') { resize(corner, p); draw(); }
      });
      const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; if (!pts.size) { mode = null; cv.classList.remove('drag'); if (corner !== null) { corner = null; settle(); } } else if (mode === 'pinch') { mode = 'pan'; last = [...pts.values()][0]; } };
      cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
      cv.addEventListener('wheel', e => { if (!img) return; e.preventDefault(); zoomAt(s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), pos(e)); clamp(); draw(); }, { passive: false });
      function zoomAt(ns, p) { ns = Math.max(minS, Math.min(maxS(), ns)); const k = ns / s, C = centre(); pan.x += (C.x - p.x) * (k - 1); pan.y += (C.y - p.y) * (k - 1); s = ns; }
      function resize(i, p) {
        const ax = i % 2 ? F.x : F.x + F.w, ay = i < 2 ? F.y + F.h : F.y; // the opposite corner stays put
        let w = Math.abs(p.x - ax), h = Math.abs(p.y - ay);
        const maxW = i % 2 ? W() - ax - 4 : ax - 4, maxH = i < 2 ? ay - 4 : H() - ay - 4;
        if (aspect !== 'free') { const r = ratio(); if (w / h > r) w = h * r; else h = w / r; if (w > maxW) { w = maxW; h = w / r; } if (h > maxH) { h = maxH; w = h * r; } }
        w = Math.max(60, Math.min(w, maxW)); h = Math.max(60, Math.min(h, maxH));
        F = { x: i % 2 ? ax : ax - w, y: i < 2 ? ay - h : ay, w, h }; clamp();
      }
      // after cropping, enlarge the frame back to fill the view, zooming the picture with it
      function settle() {
        const old = { ...F }, oc = { x: old.x + old.w / 2, y: old.y + old.h / 2 };
        const ip = toImg(oc.x, oc.y); fitFrame(old.w / old.h); const k = F.w / old.w; s *= k;
        const C = centre(), cur = toStage(ip.x, ip.y); pan.x += F.x + F.w / 2 - cur.x; pan.y += F.y + F.h / 2 - cur.y; void C;
        clamp(); draw();
      }

      // ---------- controls ----------
      root.querySelectorAll('[data-a]').forEach(b => b.onclick = () => { const v = b.dataset.a; aspect = isNaN(+v) ? v : +v; if (aspect === 'free') { markAspect(); return; } reframe(false); });
      $('[data-rl]').onclick = () => { quarter = (quarter + 3) % 4; reframe(false); };
      $('[data-rr]').onclick = () => { quarter = (quarter + 1) % 4; reframe(false); };
      $('[data-fl]').onclick = () => { flip *= -1; clamp(); draw(); };
      $('[data-st]').oninput = e => { fine = +e.target.value; $('[data-sto]').textContent = (fine > 0 ? '+' : '') + fine + '°'; clamp(); draw(); };
      $('[data-zm]').oninput = e => { zoomAt(minS * Math.pow(maxS() / minS, +e.target.value), { x: F.x + F.w / 2, y: F.y + F.h / 2 }); clamp(); draw(); };
      $('[data-reset]').onclick = () => { quarter = 0; fine = 0; flip = 1; aspect = o.aspect ?? 'original'; $('[data-st]').value = 0; $('[data-sto]').textContent = '0°'; reframe(true); };
      $('[data-new]').onclick = () => chooser();
      $('[data-x]').onclick = () => done(null);
      $('[data-ok]').onclick = async () => {
        if (!img) return; $('[data-ok]').disabled = true;
        const k = Math.min(1 / s, MAX_OUT / Math.max(F.w, F.h) / 1); // output pixels per stage pixel, never upscaling past the original
        const ow = Math.max(1, Math.round(F.w * k)), oh = Math.max(1, Math.round(F.h * k));
        const c = document.createElement('canvas'); c.width = ow; c.height = oh; const x = c.getContext('2d');
        const png = /png|gif|webp/.test(srcType) && !/jpe?g/.test(srcType);
        if (!png) { x.fillStyle = '#fff'; x.fillRect(0, 0, ow, oh); }
        x.scale(k, k); x.translate(-F.x, -F.y); paint(x, W(), H());
        const type = png ? 'image/png' : 'image/jpeg';
        const blob = await new Promise(r => c.toBlob(r, type, 0.9));
        done(new File([blob], name.slice(0, 80) + (png ? '.png' : '.jpg'), { type }));
      };
      const onKey = e => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); return; }
        if (!img) return; const step = e.shiftKey ? 30 : 6;
        const k = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
        if (k) { e.preventDefault(); pan.x += k[0]; pan.y += k[1]; clamp(); draw(); }
        else if (e.key === '+' || e.key === '=') { zoomAt(s * 1.15, { x: F.x + F.w / 2, y: F.y + F.h / 2 }); clamp(); draw(); }
        else if (e.key === '-') { zoomAt(s / 1.15, { x: F.x + F.w / 2, y: F.y + F.h / 2 }); clamp(); draw(); }
        else if (e.key === 'Enter' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); $('[data-ok]').click(); }
        e.stopPropagation();
      };
      document.addEventListener('keydown', onKey, true);
      const onResize = () => { if (!img) return; const fw = F.w, fh = F.h; layout(); fitFrame(fw / fh); s = 0; pan = { x: 0, y: 0 }; clamp(); draw(); };
      window.addEventListener('resize', onResize);

      layout();
      if (o.src) loadUrl(o.src); else if (o.file) load(o.file); else chooser();
      $('[data-x]').focus();
    });
  }
  window.PhotoEditor = { open };
})();
