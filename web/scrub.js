// Fast timeline dragging, shared by the built-in Viewer and the interface
// packs. Two parts:
//
// 1. Previews: while the timeline is dragged, every camera shows a small
//    frame of the second under the pointer at once, from a grid the server
//    makes per clip and camera (server/scrubFrames.js, GET /api/scrub). It
//    works across clips too, so the Viewer only has to load another clip
//    when the drag ends.
// 2. One seek at a time: a camera that is still seeking is not sent the next
//    position; it gets the latest one as soon as it is done, instead of every
//    move cancelling the last before a frame is shown.
//
//   const scrub = createScrubber();
//   // while dragging, the clip under the pointer and the time in it:
//   scrub.show([{ video, src: clip.files.front }, ...], t);   // every camera shown, at once
//   scrub.seek(videos, t);          // same clip: the real seek, one at a time
//   // when the drag ends, after the Viewer's own seek or clip change:
//   scrub.release(videos);          // previews give way once each video shows its frame
//                                   // (and at once over a video no longer among them)
//   scrub.forget(videos);           // drop the seeks still to be sent (another clip comes)
//   scrub.warm([paths...]);         // fetch grids ahead (the clip opened, its neighbours)
//
// A `src` is a clip's file path or its /api/media URL.

const COLS = 10;
const ROWS = 7;
const MAX_IMAGES = 60;

const images = new Map(); // path -> { img, ready, failed, waiters }

function pathOf(src) {
  if (!src) return null;
  if (src.startsWith('/') && !src.startsWith('/api/')) return src;
  try {
    const u = new URL(src, location.href);
    return u.pathname === '/api/media' || u.pathname === '/api/scrub' ? u.searchParams.get('path') : null;
  } catch {
    return null;
  }
}

function grid(path) {
  if (!path) return null;
  let e = images.get(path);
  if (e) {
    images.delete(path);
    images.set(path, e); // most recently used last
    return e;
  }
  const img = new Image();
  img.decoding = 'async';
  e = { img, ready: false, failed: false, waiters: new Set() };
  img.onload = () => {
    e.ready = img.naturalWidth > 0;
    // previews asked for before the grid had arrived
    for (const fn of e.waiters) fn();
    e.waiters.clear();
  };
  img.onerror = () => { e.failed = true; images.delete(path); };
  img.src = `/api/scrub?v=2&path=${encodeURIComponent(path)}`; // v: previews made exact (server/scrubFrames.js)
  images.set(path, e);
  while (images.size > MAX_IMAGES) images.delete(images.keys().next().value);
  return e;
}

// The preview over the timeline, as video sites have it: a small frame of
// the second under the pointer, with its time, above the bar. With a mouse
// it follows the pointer without a click; on a touch screen it shows while
// a finger drags. `at(clientX)` says what is there: { src, t, label } (src
// a clip's path or /api/media URL, t the second in it), or null for nothing.
//
//   const tip = attachTimelineTip(timelineEl, (x) => ({ src, t, label }));
//   tip.destroy();
const TIP_WIDTH = 176;

// The time of day `off` seconds into a clip named by its start
// (…_HH-MM-SS), as "HH-MM-SS" for an interface's own clock format, or null.
export function timeAfter(key, off) {
  const m = /(\d{2})-(\d{2})-(\d{2})(?:-[a-z_]+)?(?:\.mp4)?$/i.exec(String(key || ''));
  if (!m) return null;
  const at = (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Math.floor(Math.max(0, off))) % 86400;
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(Math.floor(at / 3600))}-${p2(Math.floor(at / 60) % 60)}-${p2(at % 60)}`;
}
export function attachTimelineTip(bar, at, { width = TIP_WIDTH, thumb = null } = {}) {
  // a slider's knob centre travels the bar less its own width: the pointer
  // is mapped the same way, so the preview is the second a click goes to
  const knob = thumb ?? (bar.matches?.('input[type="range"]') ? 16 : 0);
  const along = (x) => {
    if (!knob) return x;
    const r = bar.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (x - r.left - knob / 2) / Math.max(1, r.width - knob)));
    return r.left + f * r.width;
  };
  if (!bar) return { destroy() {} };
  const tip = document.createElement('div');
  tip.className = 'sentry-tip';
  tip.setAttribute('aria-hidden', 'true');
  tip.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483000;pointer-events:none;display:none;'
    + 'flex-direction:column;align-items:center;gap:4px;transition:opacity .08s;';
  const pic = document.createElement('div');
  pic.className = 'sentry-tip-frame';
  pic.style.cssText = `width:${width}px;height:${Math.round(width * 9 / 16)}px;border:2px solid rgba(255,255,255,.92);border-radius:6px;`
    + 'background:#000 no-repeat;box-shadow:0 4px 18px rgba(0,0,0,.55);overflow:hidden;';
  const label = document.createElement('div');
  label.className = 'sentry-tip-time';
  label.style.cssText = 'font:600 12px/1.2 system-ui,sans-serif;color:#fff;padding:2px 7px;border-radius:4px;'
    + 'background:rgba(0,0,0,.72);font-variant-numeric:tabular-nums;white-space:nowrap;';
  tip.append(pic, label);
  document.body.appendChild(tip);

  let want = null; // { path, t } shown or awaited
  let dragging = false;
  // one waiter per grid, however often the pointer moves while it loads
  const waiting = new Set();

  function paint(path, t) {
    const g = grid(path);
    if (!g?.ready) {
      pic.style.backgroundImage = '';
      if (g && !waiting.has(path)) {
        waiting.add(path);
        g.waiters.add(() => { waiting.delete(path); if (want && want.path === path) paint(path, want.t); });
      }
      return;
    }
    const cw = g.img.naturalWidth / COLS;
    const ch = g.img.naturalHeight / ROWS;
    const h = Math.round(width * ch / cw);
    pic.style.height = `${h}px`;
    const i = Math.max(0, Math.min(COLS * ROWS - 1, Math.floor(t)));
    Object.assign(pic.style, {
      backgroundImage: `url("${g.img.src}")`,
      backgroundSize: `${width * COLS}px ${h * ROWS}px`,
      backgroundPosition: `${-(i % COLS) * width}px ${-Math.floor(i / COLS) * h}px`
    });
  }

  function showAt(x) {
    const what = at(along(x));
    const path = what && pathOf(what.src);
    if (!what || !path) { hide(); return; }
    want = { path, t: what.t };
    label.textContent = what.label || '';
    label.style.display = what.label ? '' : 'none';
    paint(path, what.t);
    tip.style.display = 'flex';
    const r = bar.getBoundingClientRect();
    const w = tip.offsetWidth;
    const left = Math.max(6, Math.min(window.innerWidth - w - 6, x - w / 2));
    const top = Math.max(6, r.top - tip.offsetHeight - 10);
    tip.style.transform = `translate(${Math.round(left)}px,${Math.round(top)}px)`;
  }

  function hide() {
    want = null;
    tip.style.display = 'none';
  }

  const onMove = (e) => {
    // a mouse shows it on hover; a finger or pen only while dragging
    if (e.pointerType === 'mouse' || dragging) showAt(e.clientX);
  };
  const onDown = (e) => { dragging = true; showAt(e.clientX); };
  const onUp = (e) => { dragging = false; if (e.pointerType !== 'mouse') hide(); };
  const onLeave = () => { if (!dragging) hide(); };
  bar.addEventListener('pointermove', onMove);
  bar.addEventListener('pointerdown', onDown);
  bar.addEventListener('pointerup', onUp);
  bar.addEventListener('pointercancel', onUp);
  bar.addEventListener('pointerleave', onLeave);
  window.addEventListener('scroll', hide, { passive: true, capture: true });
  return {
    destroy() {
      bar.removeEventListener('pointermove', onMove);
      bar.removeEventListener('pointerdown', onDown);
      bar.removeEventListener('pointerup', onUp);
      bar.removeEventListener('pointercancel', onUp);
      bar.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('scroll', hide, { capture: true });
      tip.remove();
    },
    hide
  };
}

// where one value of a video's object-position puts the frame's edge in its
// box: `room` is the box less the frame (centred for any other value)
function placed(v, room) {
  const m = /^(-?[\d.]+)(%|px)$/.exec(v);
  if (!m) return room / 2;
  return m[2] === '%' ? (room * Number(m[1])) / 100 : Number(m[1]);
}

export function createScrubber() {
  const layers = new WeakMap(); // video -> preview element
  const seeks = new WeakMap(); // video -> { want, sent }
  const shown = new Set();
  // video -> the preview request waiting for its grid ({ path, t }). hide()
  // drops them all; release() keeps only those of the videos it names (also
  // when it is called again for them), and those draw only while their video
  // loads that clip and shows no frame of its own yet (settle drops them then)
  let wanted = new WeakMap();
  const waiting = new Set(); // the last release()'s videos whose request still waits
  const released = new WeakSet(); // its drag or load is over: the preview goes when the video shows a frame
  let settling = 0;
  let settleStart = 0;

  // previews of released videos give way once each video shows its frame
  // (restarted when a late preview appears)
  function settle(restart = true) {
    if (restart) settleStart = performance.now();
    cancelAnimationFrame(settling);
    const check = () => {
      const age = performance.now() - settleStart;
      const ownFrame = (v) => age > 60 && !v.seeking && v.readyState >= 2;
      for (const v of [...shown]) {
        if (released.has(v) && ownFrame(v)) hideOne(v, true);
      }
      for (const v of [...waiting]) {
        if (!wanted.has(v) || ownFrame(v)) {
          wanted.delete(v);
          waiting.delete(v);
        }
      }
      const left = [...shown].some((v) => released.has(v)) || waiting.size > 0;
      if (left && age < 8000) settling = requestAnimationFrame(check);
      else if (left) {
        for (const v of [...shown]) if (released.has(v)) hideOne(v, true);
        for (const v of waiting) wanted.delete(v);
        waiting.clear();
      }
    };
    settling = requestAnimationFrame(check);
  }

  function layerFor(video) {
    let el = layers.get(video);
    // (a video moved to another place gets a layer there)
    if (el && el.isConnected && el.parentElement === video.parentElement) return el;
    el?.remove();
    const host = video.parentElement;
    if (!host) return null;
    if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
    el = document.createElement('div');
    el.className = 'sentry-scrub';
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:absolute;pointer-events:none;background-repeat:no-repeat;z-index:0;display:none';
    video.after(el);
    layers.set(video, el);
    return el;
  }

  // the frame of second t, fitted to the video as the video itself is
  // (object-fit, object-position), over the video's box, mirrored or zoomed
  // if the video is. Only the frame is drawn: where the video shows black
  // bands (a frame of another shape than the box), the layer is cut away, or
  // the grid's frames before and after would show there.
  function draw(video, path, t) {
    const g = grid(path);
    const el = layerFor(video);
    if (!el) {
      wanted.delete(video);
      return;
    }
    if (!g?.ready) {
      hideOne(video);
      // drawn when the grid arrives, if this is still wanted and the video
      // still has nothing to show
      if (g) {
        const req = { path, t };
        wanted.set(video, req);
        g.waiters.add(() => {
          // (a newer request took its place, or hide() or a release() without
          // this video dropped it)
          if (wanted.get(video) !== req) return;
          wanted.delete(video);
          waiting.delete(video);
          if (showsIt(video, path, t)) return;
          // once let go, only for the clip the video is loading
          if (released.has(video) && pathOf(video.currentSrc || video.src) !== path) return;
          // never over a frame of its own: of this clip, or any once let go
          if (video.readyState >= 2 && !video.seeking && (pathOf(video.currentSrc) === path || released.has(video))) return;
          draw(video, path, t);
          if (released.has(video)) settle();
        });
      }
      return;
    }
    const W = video.offsetWidth;
    const H = video.offsetHeight;
    if (!W || !H) { hideOne(video, true); return; }
    const cs = getComputedStyle(video);
    // the frame's shape: the video's own once it is known, else a grid
    // frame's (those are rounded to even pixels, so a little off at times)
    const known = video.videoWidth > 0 && video.videoHeight > 0;
    const cw = known ? video.videoWidth : g.img.naturalWidth / COLS;
    const ch = known ? video.videoHeight : g.img.naturalHeight / ROWS;
    let fw = W;
    let fh = H;
    if (cs.objectFit !== 'fill') {
      let s = cs.objectFit === 'cover' ? Math.max(W / cw, H / ch) : Math.min(W / cw, H / ch);
      // none: the video's own size; scale-down: that, if it is smaller (both
      // as contain while the video's size is not known yet)
      if (known && cs.objectFit === 'none') s = 1;
      else if (known && cs.objectFit === 'scale-down') s = Math.min(s, 1);
      fw = cw * s;
      fh = ch * s;
    }
    // the frame's top left corner in the box (centred unless the video
    // places it otherwise)
    const place = String(cs.objectPosition || '').split(' ');
    const fx = place.length === 2 ? placed(place[0], W - fw) : (W - fw) / 2;
    const fy = place.length === 2 ? placed(place[1], H - fh) : (H - fh) / 2;
    const i = Math.max(0, Math.min(COLS * ROWS - 1, Math.floor(t)));
    const ox = fx - (i % COLS) * fw;
    const oy = fy - Math.floor(i / COLS) * fh;
    // the bands beside the frame, cut away (top, right, bottom, left); none
    // when the frame fills the box (cover, fill)
    const cut = [fy, W - fx - fw, H - fy - fh, fx].map((v) => (v > 0.01 ? v : 0));
    // at the video's own stacking level, so just over it (the layer comes
    // after it) and under what the page puts over it: the Viewer lifts the
    // front tile's video (that tile holds the compact dashboard)
    const z = /^-?\d+$/.test(cs.zIndex) ? cs.zIndex : '0';
    // moved as the video is: its transform, and a zoom given apart from it
    // (scale, translate: web/viewerExtras.js), about the same origin. The
    // cut is made first, so it zooms with the frame.
    const moved = (v) => (v && v !== 'none' ? v : '');
    Object.assign(el.style, {
      left: `${video.offsetLeft}px`, top: `${video.offsetTop}px`, width: `${W}px`, height: `${H}px`,
      backgroundImage: `url("${g.img.src}")`, backgroundSize: `${fw * COLS}px ${fh * ROWS}px`,
      backgroundPosition: `${ox}px ${oy}px`, transform: moved(cs.transform),
      scale: moved(cs.scale), translate: moved(cs.translate), rotate: moved(cs.rotate),
      transformOrigin: cs.transformOrigin || '',
      clipPath: cut.some((v) => v > 0) ? `inset(${cut.map((v) => `${v}px`).join(' ')})` : '',
      borderRadius: cs.borderRadius, zIndex: z, display: 'block'
    });
    shown.add(video);
    wanted.delete(video);
  }

  function hideOne(video, forget = false) {
    if (forget) {
      wanted.delete(video);
      waiting.delete(video);
    }
    const el = layers.get(video);
    if (el) el.style.display = 'none';
    shown.delete(video);
  }

  // the video already shows (about) this frame of this clip: no preview
  function showsIt(video, path, t) {
    return pathOf(video.currentSrc || video.src) === path && !video.seeking && video.readyState >= 2
      && Math.abs(video.currentTime - t) < 0.25;
  }

  function onSeeked(e) {
    const v = e.target;
    const s = seeks.get(v);
    if (s && s.want !== s.sent && Number.isFinite(s.want)) {
      s.sent = s.want;
      try { v.currentTime = s.want; } catch { /* not seekable yet */ }
    } else if (s && s.path && Number.isFinite(s.want) && showsIt(v, s.path, s.want)) {
      hideOne(v, true);
    }
  }

  return {
    // previews of the clip under the pointer: [{ video, src }] and the time in
    // that clip. These are all the videos previewed now: a request still
    // waiting from before is dropped, and so is the preview of any other video
    // (one taken off the screen meanwhile: a preloaded minute swaps its own in)
    show(pairs, t) {
      cancelAnimationFrame(settling);
      wanted = new WeakMap();
      waiting.clear();
      const now = new Set();
      for (const { video, src } of pairs) {
        if (!video) continue;
        now.add(video);
        released.delete(video);
        const path = pathOf(src);
        const s = seeks.get(video);
        if (s) { s.path = path; s.want = s.want ?? t; }
        if (!path || showsIt(video, path, t)) hideOne(video, true);
        else draw(video, path, t);
      }
      for (const v of [...shown]) if (!now.has(v)) hideOne(v, true);
    },
    // the real seek within the clip that is loaded, one at a time per video
    seek(videos, t) {
      for (const v of videos) {
        if (!v) continue;
        let s = seeks.get(v);
        if (!s) {
          s = { want: t, sent: null, path: null };
          seeks.set(v, s);
          v.addEventListener('seeked', onSeeked);
        }
        s.want = t;
        if (!v.seeking) {
          s.sent = t;
          try { v.currentTime = t; } catch { /* not seekable yet */ }
        }
      }
    },
    // the drag ended: each preview goes once its video shows the frame
    release(videos) {
      const kept = new WeakMap();
      waiting.clear();
      for (const v of videos) {
        if (!v) continue;
        const s = seeks.get(v);
        if (s) s.want = s.sent = s.path = null;
        released.add(v);
        const req = wanted.get(v);
        if (req) {
          kept.set(v, req);
          waiting.add(v);
        }
      }
      wanted = kept;
      // a video taken off the screen meanwhile (another took its place) shows
      // nothing through its preview any more
      const now = new Set(videos);
      for (const v of [...shown]) if (!now.has(v)) hideOne(v, true);
      settle();
    },
    // seeks not sent yet are dropped: the video is about to show another clip
    // or place, and must not be sent back to an earlier one
    forget(videos) {
      for (const v of videos) {
        const s = v && seeks.get(v);
        if (s) s.want = s.sent = s.path = null;
      }
    },
    warm(srcs) {
      for (const src of srcs || []) grid(pathOf(src));
    },
    hide() {
      cancelAnimationFrame(settling);
      wanted = new WeakMap();
      waiting.clear();
      for (const v of [...shown]) hideOne(v, true);
    }
  };
}

// Flip through a recording on its thumbnail: moving the mouse across a
// recording's picture shows its frames from start to end (the front camera's
// preview grids), as streaming sites do. One listener for a whole list:
//
//   hoverFrames(listEl, '.thumb');   // which recording: the thumbnail's own URL
//   hoverFrames(listEl, '.thumb', (thumb) => ({ vehicleId, recordingId }));
//
// The picture's box gets a layer on top while the mouse is over it.
const FLIP_CLIP_SECONDS = 60;
const flipClips = new Map(); // `${vehicle}/${recording}` -> Promise<[front clip paths]>
function frontClipsOf(vehicleId, recordingId) {
  const key = `${vehicleId}/${recordingId}`;
  if (!flipClips.has(key)) {
    flipClips.set(key, fetch(`/api/vehicles/${encodeURIComponent(vehicleId)}/recordings/${encodeURIComponent(recordingId)}`, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : { files: [] }))
      .then((d) => (d.files || []).map((f) => f.path).filter((p) => /-front\.mp4$/i.test(p || '')).sort())
      .catch(() => []));
    if (flipClips.size > 300) flipClips.delete(flipClips.keys().next().value);
  }
  return flipClips.get(key);
}

const THUMB_URL = /\/api\/vehicles\/([^/]+)\/recordings\/([^/]+)\/thumbnail/;
function fromThumbnail(el) {
  const img = el.matches?.('img') ? el : el.querySelector?.('img[src*="/thumbnail"]');
  const m = img && THUMB_URL.exec(img.getAttribute('src') || '');
  return m ? { vehicleId: decodeURIComponent(m[1]), recordingId: decodeURIComponent(m[2]) } : null;
}

export function hoverFrames(root, selector, info = fromThumbnail) {
  if (!root) return { destroy() {} };
  let box = null;
  let layer = null;
  let clips = null;
  let token = 0;
  let lastX = 0;
  const stop = () => {
    token++;
    layer?.remove();
    layer = null;
    box = null;
    clips = null;
  };
  // one waiter however often the pointer moves while a grid loads (a Set keeps it once)
  const repaint = () => { if (box && clips?.length) paint(); };
  function paint() {
    if (!box || !clips?.length) return;
    const r = box.getBoundingClientRect();
    const f = Math.max(0, Math.min(0.999, (lastX - r.left) / r.width));
    const pos = f * clips.length;
    const i = Math.floor(pos);
    const t = (pos - i) * FLIP_CLIP_SECONDS;
    const g = grid(clips[i]);
    if (!g?.ready) {
      if (g) g.waiters.add(repaint);
      return;
    }
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'sentry-flip';
      layer.setAttribute('aria-hidden', 'true');
      layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;background-repeat:no-repeat;z-index:1;border-radius:inherit;overflow:hidden';
      const bar = document.createElement('i');
      bar.style.cssText = 'position:absolute;left:0;bottom:0;height:3px;background:rgba(255,255,255,.9)';
      layer.appendChild(bar);
      if (getComputedStyle(box).position === 'static') box.style.position = 'relative';
      box.appendChild(layer);
    }
    // the frame covers the box (as a cropped thumbnail does)
    const cw = g.img.naturalWidth / COLS;
    const ch = g.img.naturalHeight / ROWS;
    const s = Math.max(r.width / cw, r.height / ch);
    const fw = cw * s;
    const fh = ch * s;
    const n = Math.max(0, Math.min(COLS * ROWS - 1, Math.floor(t)));
    Object.assign(layer.style, {
      backgroundImage: `url("${g.img.src}")`,
      backgroundSize: `${fw * COLS}px ${fh * ROWS}px`,
      backgroundPosition: `${(r.width - fw) / 2 - (n % COLS) * fw}px ${(r.height - fh) / 2 - Math.floor(n / COLS) * fh}px`
    });
    layer.firstChild.style.width = `${(f * 100).toFixed(1)}%`;
  }
  const onMove = (e) => {
    if (e.pointerType !== 'mouse') return;
    const el = e.target.closest?.(selector);
    if (!el || !root.contains(el)) { if (box) stop(); return; }
    lastX = e.clientX;
    if (el !== box) {
      stop();
      box = el;
      const want = info(el);
      if (!want?.vehicleId || !want?.recordingId) return;
      const mine = token;
      frontClipsOf(want.vehicleId, want.recordingId).then((list) => {
        if (mine !== token) return;
        clips = list;
        // the grids of what the mouse can reach next
        for (const p of list.slice(0, 3)) grid(p);
        paint();
      });
      return;
    }
    paint();
  };
  const onLeave = (e) => { if (box && !box.contains(e.relatedTarget)) stop(); };
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerout', onLeave);
  return {
    destroy() {
      stop();
      root.removeEventListener('pointermove', onMove);
      root.removeEventListener('pointerout', onLeave);
    }
  };
}
