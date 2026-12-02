// Runs inside the page (MAIN world) at document_start: records console output, errors and network calls.
// No debugging banner, no extra permission. Entries go to hook-relay.js (isolated world) in batches.
//
// Entries are NOT sent with window.postMessage: pages (Jira, its add-ons, analytics, error trackers …) listen to
// every postMessage, and a listener that logs or throws made a new entry → a new message → … an endless loop
// that froze the tab and used up memory. A private event name is used instead (no page listens to it), plus a
// re-entry guard, a per-second cap and a cheap, size-limited formatter, so a page that logs a lot cannot be slowed.
(() => {
  if (window.__evkHooked) return;
  window.__evkHooked = true;

  const EV_LOG = '__evk_hook_log_v2'; // main -> relay: detail = JSON text of an array of entries
  const EV_TAKE = '__evk_hook_take_v2'; // relay -> main: "send what you have now" (before a capture)
  const MAXLEN = 1500;
  const PER_SEC = 150; // more entries than this in one second are counted, not kept
  let seq = 0;
  const nid = () => 'h' + ++seq;
  const abs = (u) => {
    try { return new URL(String(u), location.href).href; } catch (e) { return String(u); }
  };

  // ---- batching ----
  let queue = [];
  let timer = 0;
  let inside = false; // true while an entry is being made: console calls made meanwhile (getters …) are ignored
  let winStart = 0, inWin = 0, netWin = 0, dropped = 0;
  const _setTimeout = window.setTimeout.bind(window);
  const _clearTimeout = window.clearTimeout.bind(window);
  function flush() {
    if (timer) { _clearTimeout(timer); timer = 0; }
    if (dropped) {
      queue.push({ kind: 'console', data: { level: 'warn', text: `[EvidenceKit] ${dropped} more log / network entries in one second were not recorded`, ts: Date.now() } });
      dropped = 0;
    }
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    try { window.dispatchEvent(new CustomEvent(EV_LOG, { detail: JSON.stringify(batch) })); } catch (e) {}
  }
  function post(kind, data) {
    const now = Date.now();
    if (now - winStart > 1000) { winStart = now; inWin = 0; netWin = 0; }
    // network gets more room: a big app loads hundreds of files at once when it opens
    if (kind === 'console' ? ++inWin > PER_SEC : ++netWin > PER_SEC * 8) { dropped++; return; }
    queue.push({ kind, data });
    if (queue.length >= 200) flush();
    else if (!timer) timer = _setTimeout(flush, 700);
  }
  window.addEventListener(EV_TAKE, flush);
  window.addEventListener('pagehide', flush);

  // ---- a short, bounded text for any value (never walks a whole big object) ----
  function fmt(v) {
    let out = '';
    const seen = new Set();
    const add = (s) => { out += s; return out.length < MAXLEN; };
    const walk = (x, depth) => {
      if (out.length >= MAXLEN) return false;
      if (x === null || x === undefined) return add(String(x));
      const t = typeof x;
      if (t === 'string') return add(depth ? JSON.stringify(x.length > 300 ? x.slice(0, 300) + '…' : x) : x.slice(0, MAXLEN));
      if (t === 'number' || t === 'boolean' || t === 'bigint' || t === 'symbol') return add(String(x));
      if (t === 'function') return add('[Function ' + (x.name || 'anonymous') + ']');
      if (x instanceof Error) return add(depth ? `${x.name}: ${x.message}` : String(x.stack || x.name + ': ' + x.message));
      if (typeof Node !== 'undefined' && x instanceof Node) return add('<' + String(x.nodeName).toLowerCase() + '>');
      if (seen.has(x)) return add('[Circular]');
      if (depth >= 3) return add(Array.isArray(x) ? `[Array(${x.length})]` : '{…}');
      seen.add(x);
      if (Array.isArray(x)) {
        if (!add('[')) return false;
        const n = Math.min(x.length, 20);
        for (let i = 0; i < n; i++) { if (i && !add(',')) return false; if (!walk(x[i], depth + 1)) return false; }
        if (x.length > n && !add(`,…${x.length - n} more`)) return false;
        return add(']');
      }
      let keys;
      try { keys = Object.keys(x); } catch (e) { return add('{?}'); }
      if (!add('{')) return false;
      const n = Math.min(keys.length, 20);
      for (let i = 0; i < n; i++) {
        let val;
        try { val = x[keys[i]]; } catch (e) { val = '[unreadable]'; }
        if (!add((i ? ',' : '') + JSON.stringify(keys[i]) + ':')) return false;
        if (!walk(val, depth + 1)) return false;
      }
      if (keys.length > n && !add(`,…${keys.length - n} more`)) return false;
      return add('}');
    };
    try { walk(v, 0); } catch (e) { out += '[unprintable]'; }
    return out.length > MAXLEN ? out.slice(0, MAXLEN) + '…' : out;
  }
  const guarded = (fn) => {
    if (inside) return;
    inside = true;
    try { fn(); } catch (e) {} finally { inside = false; }
  };

  // ---- console ----
  ['log', 'info', 'warn', 'error', 'debug'].forEach((level) => {
    const orig = console[level];
    if (typeof orig !== 'function') return;
    console[level] = function (...args) {
      guarded(() => {
        let text = '';
        for (const a of args) { text += (text ? ' ' : '') + fmt(a); if (text.length >= MAXLEN) break; }
        post('console', { level, text: text.slice(0, MAXLEN), ts: Date.now() });
      });
      return orig.apply(this, args);
    };
  });

  window.addEventListener(
    'error',
    (e) => guarded(() => {
      const t = e.target;
      if (t && t !== window && (t.src || t.href)) {
        post('console', { level: 'error', text: 'Failed to load resource: ' + String(t.src || t.href).slice(0, MAXLEN), ts: Date.now() });
      } else {
        post('console', {
          level: 'error',
          text: ('Uncaught ' + (e.message || 'error') + (e.filename ? ` (${e.filename}:${e.lineno}:${e.colno})` : '')).slice(0, MAXLEN),
          ts: Date.now(),
        });
      }
    }),
    true
  );
  window.addEventListener('unhandledrejection', (e) => guarded(() => {
    post('console', { level: 'error', text: 'Unhandled promise rejection: ' + fmt(e.reason), ts: Date.now() });
  }));

  // ---- fetch ----
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      let id, t0;
      guarded(() => {
        id = nid(); t0 = performance.now();
        const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
        const url = abs(typeof input === 'string' ? input : (input && input.url) || input);
        post('net', { phase: 'start', id, method, url: url.slice(0, MAXLEN), ts: Date.now(), type: 'fetch' });
      });
      const p = origFetch.apply(this, arguments);
      try {
        p.then(
          (res) => guarded(() => post('net', { phase: 'end', id, status: res.status, statusText: res.statusText, duration: performance.now() - t0, mime: (res.headers && res.headers.get('content-type')) || '' })),
          (err) => guarded(() => post('net', { phase: 'end', id, failed: true, error: String((err && err.message) || err).slice(0, 300), duration: performance.now() - t0 }))
        );
      } catch (e) {}
      return p;
    };
  }

  // ---- XMLHttpRequest ----
  try {
    const XO = XMLHttpRequest.prototype.open;
    const XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (m, u) {
      try { this.__evk = { method: String(m).toUpperCase(), url: abs(u).slice(0, MAXLEN) }; } catch (e) {}
      return XO.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      const q = this.__evk;
      if (q) {
        guarded(() => {
          q.id = nid(); q.t0 = performance.now();
          post('net', { phase: 'start', id: q.id, method: q.method, url: q.url, ts: Date.now(), type: 'xhr' });
          this.addEventListener('loadend', () => guarded(() => {
            const bad = this.status === 0;
            post('net', {
              phase: 'end', id: q.id, status: this.status, statusText: this.statusText, duration: performance.now() - q.t0,
              failed: bad, error: bad ? 'network error / aborted' : undefined,
              mime: (this.getResponseHeader && this.getResponseHeader('content-type')) || '',
            });
          }), { once: true });
        });
      }
      return XS.apply(this, arguments);
    };
  } catch (e) {}

  // ---- other resources (scripts, css, images ...) ----
  try {
    new PerformanceObserver((list) => guarded(() => {
      for (const e of list.getEntries()) {
        if (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest') continue;
        post('net', {
          phase: 'resource', id: nid(), method: 'GET', url: String(e.name).slice(0, MAXLEN),
          ts: Math.round(performance.timeOrigin + e.startTime), type: e.initiatorType || 'resource',
          status: e.responseStatus || 0, duration: e.duration, size: e.transferSize || 0,
        });
      }
    })).observe({ type: 'resource', buffered: true });
  } catch (e) {}
})();
