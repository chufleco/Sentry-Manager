// window.electronAPI for the Sentry Studio renderer running as a web page
// inside Sentry Six Manager. Same method names and return shapes as
// src/preload.js; calls go to the Sentry Six Manager server over HTTP, and
// converter progress arrives over Server-Sent Events.
//
// Two pages load it: Studio's index.html (the Viewer tab) and encoder.html
// (the Encoder tab: the converter on its own, started by encoder.js).
//
// URL parameters (set by the manager shell):
//   embed=encoder|viewer   which tab (the encoder page is always 'encoder')
//   root=/footage/<car>    the vehicle's footage: what the viewer opens
//   folder=/footage/<car>/TeslaCam/SentryClips/<event>   open this folder instead
//   vehicle=<id>           the vehicle shown (picked in the shell)
//   source=/footage/<car>  the encoder's source (Footage > Review conversion)
//   date=YYYY-MM-DD        the viewer opens on this day (Footage > Play day)
(function () {
  'use strict';

  const params = new URLSearchParams(location.search);
  const embed = /\/encoder\.html$/.test(location.pathname) ? 'encoder' : params.get('embed') || 'viewer';
  const startFolder = params.get('folder') || params.get('root') || null;
  document.documentElement.dataset.embed = embed;

  const clientId = (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)).slice(0, 64);
  const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'sentry-six-manager', 'X-Client-Id': clientId };

  async function post(url, body) {
    const res = await fetch(url, { method: 'POST', headers, body: body === undefined ? '' : JSON.stringify(body), credentials: 'same-origin' });
    if (res.status === 401) {
      top.location.href = '/login';
      throw new Error('Signed out');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(data?.error || res.statusText), { status: res.status });
    return data;
  }

  // ---- settings: server copy plus web defaults (no update checks, no Sentry Six API calls)
  const WEB_DEFAULTS = {
    acceptedPrivacyVersion: 2, firstRunComplete: true, welcomeGuideCompleted: true,
    disableAutoUpdate: true, devDisableApiRequests: true
  };
  let contextPromise = null;
  const context = () => (contextPromise ||= fetch('/api/studio/context', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({})));
  let settingsPromise = null;
  const settings = () => (settingsPromise ||= fetch('/api/studio/settings', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => ({})));

  // ---- converter: invoke + live progress
  const invoke = (name, payload) => post(`/api/converter/invoke/${name}`, payload).catch((err) => ({ ok: false, error: { code: err.status === 401 ? 'SIGNED_OUT' : 'NETWORK_ERROR' } }));
  const converterListeners = { 'converter:progress': new Set(), 'converter:benchmarkProgress': new Set() };
  let source = null;
  let subscribed = false;
  let retryMs = 1000;
  // the first hello is the page's own start; every later one is a reconnect
  let connectedBefore = false;
  function ensureEvents() {
    if (source) return;
    source = new EventSource(`/api/converter/events?client=${encodeURIComponent(clientId)}`);
    // A dropped connection is retried by the browser itself, but an error
    // answer (503 while the converter starts after a server restart) closes
    // the stream for good, and the page would never hear of a new job: open
    // it again, waiting a little longer each time.
    const own = source;
    source.addEventListener('error', () => {
      if (own.readyState !== EventSource.CLOSED || source !== own) return;
      source = null;
      setTimeout(ensureEvents, retryMs);
      retryMs = Math.min(retryMs * 2, 30000);
    });
    source.addEventListener('open', () => { retryMs = 1000; });
    for (const ch of Object.keys(converterListeners)) {
      source.addEventListener(ch, (e) => {
        let payload;
        try {
          payload = JSON.parse(e.data);
        } catch {
          return;
        }
        for (const fn of converterListeners[ch]) fn(payload);
      });
    }
    // After a reconnect the server has a new sender: subscribe again, and
    // catch up on what happened while the page was cut off (a server restart
    // starts an automatic job, or a job finished): the current job arrives as
    // a full update, so the page shows it instead of the last one it saw.
    source.addEventListener('hello', async () => {
      if (!subscribed) return;
      await invoke('subscribeProgress');
      if (!connectedBefore) {
        connectedBefore = true;
        return;
      }
      const current = await invoke('getCurrent');
      const snapshot = current?.ok ? current.value : null;
      if (!snapshot?.id) return;
      const payload = { jobId: snapshot.id, revision: snapshot.revision, snapshot };
      for (const fn of converterListeners['converter:progress']) fn(payload);
    });
  }
  const waitOpen = () => new Promise((resolve) => {
    if (!source) ensureEvents();
    if (source.readyState === 1) return resolve();
    const done = () => resolve();
    source.addEventListener('open', done, { once: true });
    setTimeout(done, 3000);
  });

  // ---- folder / file picker (a small modal inside this page)
  function picker({ title, startPath, files = false, extensions = [] }) {
    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'sm-picker';
      wrap.innerHTML = `<div class="sm-picker-box" role="dialog" aria-modal="true" aria-label="${title}">
        <div class="sm-picker-head"><strong></strong><button type="button" class="sm-picker-x" aria-label="Close">✕</button></div>
        <div class="sm-picker-path"></div>
        <ul class="sm-picker-list"></ul>
        <div class="sm-picker-foot"><button type="button" class="sm-picker-cancel">Cancel</button><button type="button" class="sm-picker-ok">Select this folder</button></div>
      </div>`;
      wrap.querySelector('strong').textContent = title;
      const list = wrap.querySelector('.sm-picker-list');
      const pathEl = wrap.querySelector('.sm-picker-path');
      const ok = wrap.querySelector('.sm-picker-ok');
      if (files) ok.style.display = 'none';
      let current = null;
      const close = (value) => {
        wrap.remove();
        resolve(value);
      };
      async function show(p) {
        list.innerHTML = '<li class="sm-picker-empty">Loading…</li>';
        let data;
        try {
          data = await post('/api/studio/browse', { path: p || null });
        } catch (err) {
          list.innerHTML = '';
          const li = document.createElement('li');
          li.className = 'sm-picker-empty';
          li.textContent = err.message;
          list.append(li);
          return;
        }
        current = data.path;
        pathEl.textContent = current || 'Vehicle shares';
        ok.disabled = !current;
        list.innerHTML = '';
        const add = (label, target, cls, onClick) => {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button';
          b.className = cls;
          b.textContent = label;
          b.title = target || '';
          b.addEventListener('click', onClick);
          li.append(b);
          list.append(li);
        };
        if (current) add('⬑ Up', data.parent, 'sm-up', () => show(data.parent));
        for (const e of data.entries) add(`📁 ${e.name}`, e.path, 'sm-dir', () => show(e.path));
        if (files && current) {
          const entries = await post('/api/studio/readDir', { path: current }).catch(() => []);
          for (const f of entries.filter((x) => x.isFile && (!extensions.length || extensions.some((ext) => x.name.toLowerCase().endsWith(`.${ext}`))))) {
            add(`📄 ${f.name}`, f.path, 'sm-file', () => close(f.path));
          }
        }
        if (!list.children.length) list.innerHTML = '<li class="sm-picker-empty">No folders here.</li>';
      }
      wrap.querySelector('.sm-picker-x').addEventListener('click', () => close(null));
      wrap.querySelector('.sm-picker-cancel').addEventListener('click', () => close(null));
      ok.addEventListener('click', () => close(current));
      wrap.addEventListener('keydown', (e) => e.key === 'Escape' && close(null));
      document.body.append(wrap);
      show(startPath || null);
    });
  }

  const notAvailable = (what) => ({ success: false, error: `${what} is not available in the web version.` });
  const toShell = (msg) => {
    try {
      if (window.parent !== window) window.parent.postMessage({ source: 'sentry-studio', ...msg }, location.origin);
    } catch {
      // standalone
    }
  };

  const listeners = new Map();
  const reads = { active: 0, at: 0, error: null }; // folder reads, for the viewer's status line
  window.electronAPI = {
    openFolder: (startPath) => picker({ title: 'Choose a folder', startPath }),
    openFile: (filters) => picker({ title: 'Choose a file', files: true, extensions: (filters || []).flatMap((f) => f.extensions || []) }),
    openExternal: (url) => {
      window.open(url, '_blank', 'noopener');
      return Promise.resolve();
    },
    readDir: (dirPath) => {
      reads.active++;
      return post('/api/studio/readDir', { path: dirPath }).catch((err) => {
        reads.error = err;
        return [];
      }).finally(() => {
        reads.active--;
        reads.at = Date.now();
      });
    },
    readFile: async (filePath) => (await post('/api/studio/readFile', { path: filePath })).text,
    exists: (filePath) => post('/api/studio/exists', { path: filePath }).catch(() => false),
    stat: (filePath) => post('/api/studio/stat', { path: filePath }).catch(() => null),
    getClipThumbnail: (filePath) => post('/api/studio/thumbnail', { path: filePath }).catch(() => null),
    showItemInFolder: (filePath) => {
      toShell({ type: 'showInFolder', path: filePath });
      return Promise.resolve();
    },
    deleteFolder: (folderPath) => post('/api/studio/trashFolder', { path: folderPath }).catch((err) => ({ success: false, error: err.message })),
    deleteFolderWithReload: async (folderPath, baseFolderPath) => {
      const result = await post('/api/studio/trashFolder', { path: folderPath }).catch((err) => ({ success: false, error: err.message }));
      // A failed move keeps the page as it is, so the caller can say why.
      if (!result?.success) return result || { success: false };
      try {
        sessionStorage.setItem('sm-pending-delete', JSON.stringify({ ...result, folderPath, baseFolderPath }));
      } catch {
        // ignore
      }
      location.reload();
      // (it is in the bin already: the caller must not ask for it a second time)
      return { ...result, reloading: true };
    },
    checkPendingDelete: async () => {
      try {
        const v = sessionStorage.getItem('sm-pending-delete');
        sessionStorage.removeItem('sm-pending-delete');
        if (v) return { hasPending: true, ...JSON.parse(v) };
      } catch {
        // ignore
      }
      return { hasPending: false };
    },
    loadSentryUsbDrives: async () => notAvailable('Sentry USB drive data'),
    getSentryUsbDriveDetail: async () => null,
    clearSentryUsbDrives: async () => ({ success: true }),
    reverseGeocode: async () => null,

    saveFile: async () => null,
    startExport: async () => notAvailable('Export'),
    cancelExport: async () => ({ success: true }),
    checkFFmpeg: async () => ({ available: false, webVersion: true }),

    chooseConverterFolder: async (purpose, defaultPath) => {
      const chosen = await picker({ title: purpose === 'destination' ? 'Choose the destination folder' : 'Choose the folder to convert', startPath: defaultPath });
      if (!chosen) return { ok: true, value: null };
      return invoke('chooseFolder', { purpose, defaultPath: chosen });
    },
    startConverter: (config) => invoke('start', config),
    getCurrentConverterJob: () => invoke('getCurrent'),
    pauseConverter: (jobId) => invoke('pause', { jobId }),
    setConverterConcurrency: (jobId, concurrency) => invoke('setConcurrency', { jobId, concurrency }),
    // several GPUs: the encoding devices, and how many at once on each
    getConverterDevices: () => invoke('devices'),
    setConverterLanes: (jobId, lanes) => invoke('setLanes', { jobId, lanes }),
    resumeConverter: (jobId) => invoke('resume', { jobId }),
    cancelConverter: (jobId) => invoke('cancel', { jobId }),
    discardConverterJob: (jobId) => invoke('discard', { jobId }),
    retryFailedConverter: (jobId) => invoke('retryFailed', { jobId }),
    dismissConverterSummary: (jobId) => invoke('dismissSummary', { jobId }),
    getConverterCapabilities: () => invoke('getCapabilities'),
    runConverterBenchmark: async (request, onProgress) => {
      ensureEvents();
      await waitOpen();
      const fn = (p) => typeof onProgress === 'function' && onProgress(p);
      converterListeners['converter:benchmarkProgress'].add(fn);
      try {
        return await post('/api/converter/invoke/runBenchmark', request).catch(() => ({ ok: false, error: { code: 'NETWORK_ERROR' } }));
      } finally {
        converterListeners['converter:benchmarkProgress'].delete(fn);
      }
    },
    cancelConverterBenchmark: () => invoke('cancelBenchmark'),
    getConverterAuto: () => invoke('getAuto'),
    setConverterAuto: (s) => invoke('setAuto', s),
    checkConverterAutoNow: () => invoke('checkAutoNow'),
    onConverterProgress: (callback) => {
      if (typeof callback !== 'function') throw new TypeError('callback must be a function');
      ensureEvents();
      const set = converterListeners['converter:progress'];
      set.add(callback);
      if (set.size === 1) {
        subscribed = true;
        waitOpen().then(() => invoke('subscribeProgress'));
      }
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        set.delete(callback);
        if (set.size === 0) {
          subscribed = false;
          invoke('unsubscribeProgress');
        }
      };
    },

    getShareConfig: async () => ({ enabled: false }),
    reserveShareCode: async () => notAvailable('Clip sharing'),
    uploadShareClip: async () => notAvailable('Clip sharing'),
    getSharedClips: async () => [],
    syncSharedClips: async () => [],
    deleteSharedClip: async () => notAvailable('Clip sharing'),

    checkForUpdates: async () => ({ updateAvailable: false }),
    installUpdate: async () => ({ success: false }),
    installAndRestart: async () => ({ success: false }),
    skipUpdate: async () => ({ success: true }),
    exitApp: async () => ({ success: false }),
    getChangelog: async () => null,
    getUpdateChannel: async () => 'stable',
    setUpdateChannel: async () => ({ success: false }),
    devOpenDevTools: async () => {}, devResetSettings: async () => {}, devForceLatestVersion: async () => {}, devSetOldVersion: async () => {},
    devGetCurrentVersion: async () => ({ version: (await context()).version || 'web' }), devGetAppPaths: async () => ({}), devReloadApp: async () => location.reload(),
    devCheckPrerelease: async () => null, devInstallPrerelease: async () => ({ success: false }),

    getSetting: async (key) => {
      // The Encoder tab never loads footage into the viewer behind it.
      if (key === 'defaultFolder') return embed === 'encoder' ? null : startFolder;
      // The Encoder tab has no visible map: use the street map there so Studio
      // does not probe Google Satellite and show its fallback notice over the form.
      if (key === 'mapTileProvider' && embed === 'encoder') return 'openfreemap';
      const all = await settings();
      if (Object.prototype.hasOwnProperty.call(all, key)) return all[key];
      return WEB_DEFAULTS[key];
    },
    setSetting: async (key, value) => {
      if (key === 'defaultFolder') return true; // chosen by the manager per vehicle
      const all = await settings();
      all[key] = value;
      await post('/api/studio/settings', { key, value }).catch(() => {});
      return true;
    },
    relaunchApp: async () => location.reload(),
    notifyMapProviderFallback: () => {},
    isMas: true,
    getSystemInfo: async () => ({ platform: 'web', userAgent: navigator.userAgent }),
    getDiagnostics: async () => ({ platform: 'web' }),
    createSupportTicket: async () => notAvailable('Support chat'),
    sendSupportMessage: async () => notAvailable('Support chat'),
    uploadSupportMedia: async () => notAvailable('Support chat'),
    fetchSupportMessages: async () => ({ success: false, messages: [] }),
    closeSupportTicket: async () => ({ success: false }),
    markSupportRead: async () => ({ success: false }),

    on: (channel, callback) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(callback);
    },
    off: (channel, callback) => listeners.get(channel)?.delete(callback),
    removeAllListeners: (channel) => listeners.delete(channel)
  };

  // Telemetry checks can never be Off in Sentry Six Manager (insurance requirement;
  // the server upgrades Off to Quick as well), so the choice is removed.
  window.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('converterVerifyMode');
    select?.querySelector('option[value="off"]')?.remove();
    if (select && !select.value) select.value = 'quick';
  });

  // Viewer tab: paused while you are on another tab, through Studio's own
  // play / pause button so its state stays right. Playback that starts while
  // away (autoplay after loading, the next clip) is stopped as well.
  if (embed === 'viewer') {
    let away = false;
    const pause = () => {
      const btn = document.getElementById('playBtn');
      const playing = [...document.querySelectorAll('#videoMain, .tile-video')].some((v) => !v.paused && !v.ended);
      if (playing && btn && !btn.disabled) btn.click();
    };
    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin || e.source !== window.parent) return;
      if (e.data?.type === 'pause') {
        away = true;
        pause();
      } else if (e.data?.type === 'shown') away = false;
    });
    document.addEventListener('play', () => { if (away) setTimeout(pause, 0); }, true);
  }

  // The vehicles, for the pickers below (one request per page).
  let vehiclesPromise = null;
  const vehicleList = () => (vehiclesPromise ||= fetch('/api/vehicles', { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : { vehicles: [] })).then((d) => d.vehicles || []).catch(() => []));
  const footageOf = (v) => v.studioRoot || v.root;
  /** A <select> of the vehicles; null with fewer than two. */
  async function vehicleSelect(selectedId, label) {
    const list = await vehicleList();
    if (list.length < 2) return null;
    const select = document.createElement('select');
    select.className = 'sm-vehicle-select';
    select.setAttribute('aria-label', label);
    for (const v of list) select.append(new Option(v.name, v.id, false, v.id === selectedId));
    return select;
  }

  // Viewer tab: the selected vehicle's footage, straight from its share.
  // There is no folder to choose (the vehicle is picked in the clip list's
  // header), so the empty screen only says what is happening.
  if (embed === 'viewer') {
    const vehicleId = params.get('vehicle');
    const say = (text, retry = false) => {
      const box = document.querySelector('#dropOverlay .drop-message');
      const p = box?.querySelector('p');
      if (!p) return;
      p.removeAttribute('data-i18n'); // Studio's translations would put "Select your folder" back
      p.textContent = text;
      const actions = box.querySelector('.drop-actions');
      actions.replaceChildren();
      if (retry) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mini-btn sm-retry';
        b.textContent = 'Try again';
        b.addEventListener('click', () => location.reload());
        actions.append(b);
      }
    };
    // the empty screen and the folder button open nothing here
    document.addEventListener('click', (e) => {
      if (e.target.closest?.('#dropOverlay') && !e.target.closest('.sm-retry')) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
    for (const type of ['dragover', 'drop']) document.addEventListener(type, (e) => e.preventDefault(), true);
    window.addEventListener('DOMContentLoaded', async () => {
      const name = (await vehicleList()).find((v) => v.id === vehicleId)?.name;
      if (!startFolder) {
        say('Add a vehicle in Settings to see its footage here.');
        return;
      }
      say(`Opening ${name ? `${name}'s` : 'the'} footage…`);
      // the vehicle picker replaces the folder button
      const select = await vehicleSelect(vehicleId, 'Vehicle');
      if (select) {
        select.addEventListener('change', () => toShell({ type: 'select-vehicle', id: select.value }));
        document.getElementById('chooseFolderBtn')?.before(select);
      }
      // Find moments: a list of the day's hard braking, swerves and top
      // speeds under the clip list; picking one plays it (web/moments.js)
      import('/web/moments.js').then(({ createMoments }) => {
        const browser = document.getElementById('clipBrowser');
        if (!browser) return;
        const box = document.createElement('section');
        box.className = 'sm-moments';
        box.innerHTML = '<h3 style="margin:10px 12px 4px;font-size:13px;font-weight:600;opacity:.85">Moments</h3>';
        const list = document.createElement('div');
        list.style.cssText = 'padding:0 6px 8px;max-height:220px;overflow:auto';
        box.append(list);
        browser.append(box);
        const moments = createMoments(list, {
          speedUnit: () => (window.sentryViewer?.metric?.() ? 'kmh' : 'mph'),
          onPick: (m) => window.sentryViewer?.seekTo(m.clip, Math.max(0, m.second - 3)),
          now: () => window.sentryViewer?.now?.() || null,
          // a starred moment of another day: this page again, on that day
          openAt: (x) => {
            const q = new URLSearchParams(location.search);
            q.set('date', x.day);
            q.set('at', `${x.clip}~${x.second}`);
            location.search = q.toString();
          }
        });
        let shown = null;
        const follow = () => {
          const day = window.sentryViewer?.day?.() || document.getElementById('dayFilter')?.value;
          if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && day !== shown) { shown = day; moments.load(vehicleId, day); }
        };
        document.getElementById('dayFilter')?.addEventListener('change', () => setTimeout(follow, 1500));
        const first = setInterval(() => { follow(); if (shown) clearInterval(first); }, 1000);
        setTimeout(() => clearInterval(first), 180000);
      }).catch(() => { /* no moments */ });
      // pop out, resume, zoom a still, frame by frame on phones (web/viewerExtras.js)
      import('/web/viewerExtras.js').then(({ attachViewerExtras }) => {
        const stage = document.getElementById('videoContainer');
        if (!stage) return;
        attachViewerExtras({
          stage,
          videos: () => window.sentryViewer?.videos?.() || [],
          main: () => window.sentryViewer?.main?.(),
          buttons: document.getElementById('settingsBtn')?.parentElement || null,
          step: (dir) => window.sentryViewer?.step?.(dir),
          where: () => { const n = window.sentryViewer?.now?.(); return n ? { vehicle: vehicleId, day: n.clip.slice(0, 10), ...n } : null; },
          resumeTo: (pos) => {
            const q = new URLSearchParams(location.search);
            q.set('date', pos.day);
            q.set('at', `${pos.clip}~${pos.second}`);
            location.search = q.toString();
          },
          offerResume: !params.get('at') && !params.get('date'),
          // Studio's floating panels can cover the cameras
          stepsFixed: true
        });
      }).catch(() => { /* without them */ });
      // a link to a moment: at=<clip>~<second>, once that day has loaded
      const wantAt = String(params.get('at') || '').split('~');
      if (wantAt[0]) {
        const since = Date.now();
        const seekAt = setInterval(() => {
          if (window.sentryViewer?.seekTo(wantAt[0], Math.max(0, (Number(wantAt[1]) || 0) - 3)) || Date.now() - since > 180000) clearInterval(seekAt);
        }, 500);
      }
      // Footage > Play day: pick that day once Studio has listed the days
      const wantDay = params.get('date');
      if (wantDay) {
        const since = Date.now();
        const pickDay = setInterval(() => {
          const days = document.getElementById('dayFilter');
          if (!days || ![...days.options].some((o) => o.value === wantDay)) {
            if (Date.now() - since > 180000) clearInterval(pickDay);
            return;
          }
          clearInterval(pickDay);
          if (days.value !== wantDay) {
            days.value = wantDay;
            days.dispatchEvent(new Event('change'));
          }
        }, 300);
      }
      // Studio reads the folders in the background; once that has gone
      // quiet without clips, say why
      const started = Date.now();
      const timer = setInterval(() => {
        const overlay = document.getElementById('dropOverlay');
        if (!overlay || overlay.classList.contains('hidden')) return clearInterval(timer);
        if (reads.active || !reads.at || Date.now() - reads.at < 2000) {
          if (Date.now() - started < 180000) return undefined;
        }
        clearInterval(timer);
        if (reads.error) say(`Can't open the footage: ${reads.error.message}`, true);
        else say(`No dashcam clips found in ${startFolder}. Footage appears here once the car has recorded some.`, true);
        return undefined;
      }, 500);
    });
  }

  // Encoder tab (encoder.html). The source is a vehicle's footage (picked
  // from the vehicles, not a folder). Converting is for saving space on the
  // share, so a new setup replaces the originals after verification when the
  // share allows it; a separate destination is chosen by hand. encoder.js
  // announces the converter (sentry:converter-ready) once it shows the last
  // job's settings, and keeps its loading skeleton up until this is done.
  if (embed === 'encoder') {
    vehicleList(); // asked for now, so the picker is ready with the converter
    // a running or paused job keeps its folders
    const ACTIVE = ['discovering', 'waiting', 'staging', 'encoding', 'writing-telemetry', 'verifying', 'copying', 'replacing', 'paused', 'paused_network'];
    let jobState = async () => (await invoke('getCurrent'))?.value?.state;
    const busy = async () => ACTIVE.includes(await jobState());
    let ready = false;
    let handedOver = params.get('source'); // Footage > Review conversion
    let picker = null;
    let vehicles = [];
    const sourceInput = () => document.getElementById('converterSourcePath');
    const setSource = (folder) => {
      const input = sourceInput();
      if (!input || !folder) return;
      input.value = folder;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      // the replace warning names the source
      document.querySelector('[data-converter-output]:checked')?.dispatchEvent(new Event('change', { bubbles: true }));
      const v = vehicles.find((x) => footageOf(x) === folder);
      if (picker && v) picker.value = v.id;
      showSaved(folder);
    };
    // the picked vehicle's saved settings in one line (vehicleEncoding.js),
    // with "Load these": nothing typed here is replaced unless asked
    let savedLib = null;
    const showSaved = async (folder) => {
      try {
        savedLib ||= new Promise((resolve, reject) => {
          const script = document.createElement('script');
          script.src = '/web/vehicleEncoding.js';
          script.onload = () => resolve(window.SentryVehicleEncoding);
          script.onerror = reject;
          document.head.append(script);
        });
        const lib = await savedLib;
        const input = sourceInput();
        const field = input?.closest('.converter-field, label, div') || input?.parentElement;
        if (!lib || !field) return;
        let host = document.getElementById('sm-vehicle-saved');
        if (!host) {
          host = document.createElement('div');
          host.id = 'sm-vehicle-saved';
          field.after(host);
        }
        const v = vehicles.find((x) => footageOf(x) === folder);
        await lib.encoderLine(host, {
          folder, name: v?.name, href: '/#/policies/per-car', target: '_top', classes: { btn: 'converter-button' },
          onLoad: (config) => window.dispatchEvent(new CustomEvent('sentry:converter-load', { detail: { config: { ...config, sourceRoot: folder } } }))
        });
      } catch (_) { /* the line is extra */ }
    };
    const useSource = async (folder) => {
      if (!ready) {
        handedOver = folder;
        return;
      }
      setSource(folder);
    };
    // Replace when the share allows it (the converter has its capabilities by
    // now), else Separate stays.
    const preferReplace = () => {
      const replace = document.getElementById('converterOutputReplace');
      if (replace && !replace.disabled && !replace.checked) replace.click();
    };
    // automatic conversion names each source folder by its vehicle
    window.sentrySourceLabel = (folder) => vehicles.find((v) => footageOf(v) === folder)?.name || null;
    async function setup() {
      const input = sourceInput();
      if (!input) return;
      vehicles = await vehicleList();
      input.dispatchEvent(new Event('input', { bubbles: true })); // (shown with the names now)
      const isBusy = await busy();
      // the last job's folders and output, restored by the converter
      const restored = Boolean(input.value);
      if (handedOver) setSource(handedOver);
      const current = vehicles.find((v) => footageOf(v) === input.value) || vehicles.find((v) => v.id === params.get('vehicle')) || vehicles[0];
      input.removeAttribute('data-i18n-placeholder'); // Studio's translations would put "Choose a TeslaCam folder" back
      input.placeholder = vehicles.length ? '' : 'Add a vehicle in Settings first';
      // the vehicle picker replaces the folder button (hidden in studioEmbed.css)
      picker = await vehicleSelect(current?.id, 'Vehicle to convert');
      if (picker) {
        picker.addEventListener('change', () => {
          const v = vehicles.find((x) => x.id === picker.value);
          if (v) useSource(footageOf(v));
        });
        document.getElementById('converterChooseSource')?.before(picker);
        // (it stays open while a job runs: another vehicle can be set up,
        // or given automatic conversion; only Start waits)
      }
      // a restored setup stays as it was
      if (!restored && !isBusy) {
        if (!input.value && current) setSource(footageOf(current));
        preferReplace();
      }
      showSaved(input.value);
    }
    window.addEventListener('sentry:converter-ready', (e) => {
      if (typeof e.detail?.jobState === 'function') jobState = async () => e.detail.jobState();
      ready = true;
      e.detail?.waitUntil?.(setup().catch(() => {}));
    }, { once: true });
    window.addEventListener('message', (e) => {
      if (e.origin === location.origin && e.source === window.parent && e.data?.type === 'use-source') useSource(e.data.folder);
    });
  }
})();
