(() => {
  const selector = ".player-timedtext";
  const lineSelector = ".player-timedtext-text-container";
  const state = {read: 0, shown: 0, cacheHits: 0, failures: 0, failed: false, samples: []};
  // Scoped to a single episode, language pair, model and context mode. Never written to disk.
  const replay = new Map();
  const session = Math.random().toString(36).slice(2);
  const episodeId = () => /^\/watch\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1] ?? "";
  let config = {...subtitleSettings}, route = "", source, video, seen = "", current = "", zh = "";
  let checkingDesktop = false;
  let token = 0, debounce, context = [], inFlight = null, seek = false;
  let seekFrom = "", seekDelay, stopped = false;
  let arrival = 0;
  const host = document.createElement("div");
  host.setAttribute("aria-live", "off");
  const root = host.attachShadow({mode: "closed"});
  const caption = document.createElement("div");
  root.append(caption);
  const observer = new MutationObserver(() => {
    if (!source?.isConnected || route !== episodeId()) sync();
    else schedule(true);
  });
  const structure = new MutationObserver(() => {
    if (!source?.isConnected || !video?.isConnected || route !== episodeId()) sync();
  });
  let mediaEvents = new AbortController();

  function visibleLines() {
    return source ? [...source.querySelectorAll(lineSelector)].filter(node => node.getClientRects().length) : [];
  }

  function originalPosition() {
    if (!config.followSubtitle || !source) return null;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    const lines = visibleLines();
    for (const line of lines.length ? lines : [source]) {
      const range = document.createRange();
      range.selectNodeContents(line);
      const bounds = range.getBoundingClientRect();
      if (!bounds.width || !bounds.height) continue;
      left = Math.min(left, bounds.left);
      right = Math.max(right, bounds.right);
      top = Math.min(top, bounds.top);
      bottom = Math.max(bottom, bounds.bottom);
    }
    if (!Number.isFinite(bottom)) return null;
    return {center: (left + right) / 2, bottom: innerHeight - (config.chineseOnly ? bottom : top - 8)};
  }

  function render() {
    const full = document.fullscreenElement;
    const parent = full instanceof HTMLVideoElement ? null : (full ?? document.body);
    const canShow = Boolean(config.enabled && route && video?.isConnected && parent && !seek);
    const visible = seen === current ? zh : "";
    document.documentElement.toggleAttribute("data-local-zh-hidden",
      Boolean(canShow && seen && config.chineseOnly && !(state.failed && config.fallbackOnError)));
    if (!canShow || !visible) {
      host.remove();
      return;
    }
    if (host.parentElement !== parent) parent.append(host);
    const bounds = video?.getBoundingClientRect();
    const anchor = originalPosition();
    const bottom = bounds && bounds.height > 100 ? innerHeight - bounds.bottom + bounds.height * config.bottom / 100
      : innerHeight * config.bottom / 100;
    Object.assign(host.style, {
      all: "initial", position: "fixed", left: anchor ? anchor.center + "px" : bounds ? bounds.left + bounds.width / 2 + "px" : "50%",
      bottom: Math.max(0, anchor?.bottom ?? bottom) + "px", transform: "translateX(-50%)", zIndex: "2147483646",
      display: "flex", justifyContent: "center", width: "82vw", pointerEvents: "none"
    });
    Object.assign(caption.style, {
      fontFamily: config.font + ", Noto Sans SC, Microsoft YaHei UI, sans-serif", fontWeight: config.font === "Noto Sans SC" ? "500" : "600",
      whiteSpace: "pre-wrap", overflowWrap: "anywhere", textAlign: "center",
      color: config.color, fontSize: "min(" + config.size + "px, 6vw)",
      lineHeight: "1.22", paintOrder: "stroke fill",
      webkitTextStroke: (config.stroke * 2) + "px #000",
      background: "rgba(0,0,0," + config.background / 100 + ")", borderRadius: "6px",
      padding: config.background ? "4px 10px" : "0"
    });
    if (caption.textContent !== visible) caption.textContent = visible;
  }

  function read() {
    if (!config.enabled || seek || !video?.isConnected || !source?.isConnected || !source.getClientRects().length) return "";
    const lines = visibleLines();
    const text = (lines.length ? lines.map(node => node.innerText.trim()).filter(Boolean).join("\n")
      : source.innerText).trim();
    return text.length <= 500 ? text : "";
  }

  function cancelRequest() {
    if (inFlight === null) return;
    const revision = inFlight;
    inFlight = null;
    try { chrome.runtime.sendMessage({type:"cancel", session, revision}).catch(() => {}); } catch {}
  }

  function clear() {
    seen = current = zh = "";
    state.failed = false;
    token++;
    clearTimeout(debounce);
    clearTimeout(seekDelay);
    seekFrom = "";
    cancelRequest();
    context = [];
    render();
  }

  function resetStats() {
    state.read = state.shown = state.cacheHits = state.failures = 0;
    state.samples = [];
    replay.clear();
  }

  function schedule(layout = false) {
    if (route !== episodeId()) { sync(); return; }
    const value = read();
    if (seekFrom && value === seekFrom) return;
    if (value) seekFrom = "";
    if (seen === value) {
      if (zh && (layout || !host.isConnected)) render();
      return;
    }
    arrival = performance.now();
    seen = value;
    const revision = ++token;
    clearTimeout(debounce);
    zh = "";
    state.failed = false;
    function commit() {
      if (revision !== token) return;
      if (route !== episodeId() || read() !== value) { sync(); return; }
      if (current && current !== value) context = [...context, current].slice(-3);
      current = value;
      if (!value) { cancelRequest(); return; }
      state.read++;
      if (replay.has(value)) {
        cancelRequest();
        display(replay.get(value), true);
      } else {
        void translate(revision, false);
      }
    }
    if (value && replay.has(value)) { commit(); return; }
    render();
    // Coalesce line-by-line DOM updates, but avoid a fixed delay for cached dialogue.
    debounce = setTimeout(commit, value ? 12 : 35);
  }

  function display(text, cached) {
    state.failed = false;
    zh = text;
    replay.set(current, text);
    if (replay.size > 12000) replay.delete(replay.keys().next().value);
    render();
    if (!host.isConnected) return;
    state.shown++;
    if (cached) state.cacheHits++;
    state.samples.push(Math.round(performance.now() - arrival));
    if (state.samples.length > 100) state.samples.shift();
  }

  function valid(revision) {
    return revision === token && current && config.enabled && route === episodeId() && read() === current;
  }

  async function translate(revision, retry) {
    if (!valid(revision)) return;
    inFlight = revision;
    try {
      const result = await chrome.runtime.sendMessage({
        type: "translate", cue: current, context: config.context ? context : [],
        model: config.model, episode: route, session, revision, useContext:config.context,
        sourceLanguage: config.sourceLanguage, targetLanguage: config.targetLanguage
      });
      if (!valid(revision)) return;
      if (!result?.text) throw new Error(result?.error || "本地翻译未返回结果");
      display(result.text, result.cached);
    } catch {
      if (!valid(revision)) return;
      if (!retry) state.failures++;
      state.failed = true;
      render();
      if (!retry) debounce = setTimeout(() => void translate(revision, true), 1200);
    } finally {
      if (inFlight === revision) inFlight = null;
    }
  }

  function sync() {
    if (stopped) return;
    const next = episodeId();
    if (next !== route) {
      route = next;
      seek = false;
      clear();
      resetStats();
      if (!route) config = {...subtitleSettings};
      else void checkDesktop();
    }
    const player = route && config.enabled ? document.querySelector("video") : null;
    const replaced = player !== video;
    if (replaced) {
      mediaEvents.abort();
      mediaEvents = new AbortController();
      video = player;
      seek = false;
      clear();
      const signal = mediaEvents.signal;
      video?.addEventListener("seeking", () => {
        const before = seen || seekFrom;
        seek = true;
        clear();
        seekFrom = before;
      }, {signal});
      video?.addEventListener("seeked", () => {
        seek = false;
        render();
        schedule();
        if (seekFrom) seekDelay = setTimeout(() => { seekFrom = ""; schedule(); }, 250);
      }, {signal});
      video?.addEventListener("emptied", () => { seek = false; clear(); }, {signal});
      video?.addEventListener("resize", render, {signal});
      render();
    }
    const layer = video ? document.querySelector(selector) : null;
    if (layer !== source || replaced) {
      observer.disconnect();
      structure.disconnect();
      source = layer;
      if (source) observer.observe(source, {
        subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["style", "class"]
      });
      if (video && document.body) {
        // Catch wholesale replacement of the timed-text node between safety polls.
        structure.observe(document.body, {subtree:true, childList:true});
      }
      schedule();
      render();
      return;
    }
    schedule();
  }

  addEventListener("resize", render);
  document.addEventListener("fullscreenchange", render);
  addEventListener("popstate", sync);
  const poll = setInterval(sync, 250);

  function applySettings(desktop) {
    const next = {...subtitleSettings, ...desktop};
    const changedKeys = Object.keys(subtitleSettings).filter(key => config[key] !== next[key]);
    if (!changedKeys.length) return;
    config = next;
    const languageChanged = changedKeys.includes("sourceLanguage") || changedKeys.includes("targetLanguage");
    if (languageChanged || changedKeys.includes("model") || changedKeys.includes("context")) resetStats();
    if (languageChanged || ["enabled", "model", "context"].some(key => changedKeys.includes(key))) clear();
    sync();
    render();
  }

  async function checkDesktop() {
    if (!route || checkingDesktop || stopped) return;
    checkingDesktop = true;
    try {
      const average = state.samples.length
        ? Math.round(state.samples.reduce((sum, value) => sum + value, 0) / state.samples.length) : 0;
      const ordered = [...state.samples].sort((a,b) => a-b);
      const phase = !config.enabled ? "stopped" : !video ? "loading" : seek ? "seeking"
        : document.fullscreenElement instanceof HTMLVideoElement ? "native" : state.failed ? "error"
        : seen && (seen !== current || !zh) ? "translating" : video.paused ? "paused"
        : seen ? "displaying" : "waiting";
      const result = await chrome.runtime.sendMessage({
        type: "desktopSettings", episode: route, stats: [state.read, state.shown, state.cacheHits, average], phase, protocol:3,
        timing: [state.samples.at(-1) ?? 0, ordered[Math.ceil(ordered.length * .95)-1] ?? 0, state.failures]
      });
      if (route && !stopped) applySettings(result?.desktop);
    } catch {
      applySettings();
      if (!chrome.runtime?.id) {
        stopped = true;
        clearInterval(poll);
        clearInterval(heartbeat);
        structure.disconnect();
        observer.disconnect();
        mediaEvents.abort();
      }
    } finally {
      checkingDesktop = false;
    }
  }

  const heartbeat = setInterval(checkDesktop, 350);
  sync();
})();
