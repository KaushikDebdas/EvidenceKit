// Isolated-world relay: forwards what hook-main.js saw to the extension (batched).
// hook-main.js hands its entries over with a private DOM event (not window.postMessage, which the page hears too).
(() => {
  if (window.__evkRelay) return;
  window.__evkRelay = true;
  const EV_LOG = '__evk_hook_log_v2';
  const EV_TAKE = '__evk_hook_take_v2';
  const MAX_BUF = 3000; // if the extension cannot keep up, older entries are let go instead of piling up
  const isTop = window === window.top;
  let buf = [];
  let timer = null;

  function send(msg) {
    try {
      const r = chrome.runtime.sendMessage(msg);
      if (r && r.catch) r.catch(() => {});
    } catch (e) {} // extension was reloaded: ignore
  }
  function take() {
    clearTimeout(timer);
    timer = null;
    const batch = buf;
    buf = [];
    return batch;
  }
  function flush() {
    const batch = take();
    if (batch.length) send({ type: 'hookLog', batch });
  }
  // read by the background right before a capture, so entries from the last second are not missed:
  // hook-main.js is asked for what it still holds first (the event runs at once, in the same call)
  window.__evkTake = () => {
    try { window.dispatchEvent(new Event(EV_TAKE)); } catch (e) {}
    return take();
  };

  window.addEventListener(EV_LOG, (e) => {
    let list;
    try { list = JSON.parse(e.detail); } catch (err) { return; }
    if (!Array.isArray(list)) return;
    for (const x of list) if (x && (x.kind === 'console' || x.kind === 'net')) buf.push({ kind: x.kind, data: x.data });
    if (buf.length > MAX_BUF) buf.splice(0, buf.length - MAX_BUF);
    // one message per second at most (every frame of every tab reports here, so keep the traffic low)
    if (buf.length >= 400) flush();
    else if (!timer) timer = setTimeout(flush, 1000);
  });
  window.addEventListener('pagehide', flush);
  // flush before the user captures from a hidden/background state, too
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
  if (isTop) send({ type: 'hookPage', url: location.href });
})();
