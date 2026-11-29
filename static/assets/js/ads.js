(() => {
  if (window.adsStarted) return;
  window.adsStarted = true;

  const MINUTE = 60000;

  const CONFIG = {
    socialBars: ["https://czernik.org/14/1cc38a6899fdf8ba4dfe779bcc54627b", "https://bauval.org/14/4d2f92b8c68718dd3efb74b9f9b5fa4e"],
    popunders: ["https://abscloud.org/1/8717b825d69c8461460199fb3c6249e4", "https://capitalhospitals.org/1/548d25a3d0428027eb19da7447bb6c85"],
    blockedHostnames: ["gointerstellar.app"], 

    limits: { singleTab: 4, multiTab: 8 },

    schedule: {
      firstAfter: 5 * MINUTE,
      afterFirst: { short: 5 * MINUTE, long: 10 * MINUTE },
      afterLater: { short: 10 * MINUTE, long: 15 * MINUTE },
    },

    engagement: {
      inactiveAfter: 60000, 
      recentWithin: 15000, 
      ratio: 0.5, 
      throttle: 1000, 
      frameDepth: 3, 
    },

    session: {
      expireAfter: 30 * MINUTE, 
      tabStaleAfter: 150000, 
    },

    timing: {
      tick: 1000,
      loadTimeout: 10000, 
      claimTtl: 30000, 
      pendingStale: 30 * MINUTE, 
      confirmGrace: 2500, 
      retryAfter: 2 * MINUTE, 
      maxFailedRounds: 3,
      barSettle: 4000,
      clickWindow: 1500, 
    },

    guards: {
      oversized: { mode: "shrink", triggerShare: 0.25, targetShare: 0.12, minScale: 0.3, origin: "bottom right" },
      frameLog: 10,
    },
  };

  const SESSION_KEY = "adSession"; 
  const TAB_KEY = "adTab"; 
  const LOCK_NAME = "adSession";

  function shouldRun() {
    if (CONFIG.blockedHostnames.includes(location.hostname)) return false;
    if (document.body?.dataset.shell === "true") return false;
    try {
      if (window.parent !== window && window.parent.document.getElementById("frame-container")) return false;
    } catch {}
    return true;
  }
  if (!shouldRun()) return;
  window.adsActive = true; 

  const randomId = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
  const docId = randomId(); 
  const tabId = (() => {
    try {
      let id = sessionStorage.getItem(TAB_KEY);
      if (!id) sessionStorage.setItem(TAB_KEY, (id = randomId()));
      return id;
    } catch {
      return randomId();
    }
  })();

  function fromForeignScript() {
    for (const line of (new Error().stack || "").split("\n")) {
      const origin = line.match(/https?:\/\/[^\s/)]+/);
      if (origin && origin[0] !== location.origin) return true;
    }
    return false;
  }
  function noteBlocked(kind) {
    withSession(session => {
      session.blocked[kind] = (session.blocked[kind] || 0) + 1;
    });
  }
  function noteFrame(kind, frame, url) {
    const entry = { at: Date.now(), kind, host: url?.host || "", path: (url?.pathname || "").slice(0, 40), w: frame.offsetWidth, h: frame.offsetHeight };
    withSession(session => {
      session.frameLog = [...(session.frameLog || []), entry].slice(-CONFIG.guards.frameLog);
    });
  }

  const OVERSIZED = (() => {
    const settings = { ...CONFIG.guards.oversized };
    try {
      const override = JSON.parse(localStorage.getItem("adOversized") || "{}");
      if (["shrink", "hide", "off"].includes(override.mode)) settings.mode = override.mode;
      for (const key of ["triggerShare", "targetShare", "minScale"]) if (typeof override[key] === "number" && override[key] > 0 && override[key] <= 1) settings[key] = override[key];
      if (typeof override.origin === "string" && /^(top|bottom|center)( (left|right|center))?$/.test(override.origin)) settings.origin = override.origin;
    } catch {}
    return settings;
  })();

  const treated = new WeakSet();
  function fitOversized(el) {
    if (!el.isConnected || OVERSIZED.mode === "off") return;
    const targets = getComputedStyle(el).position === "fixed" ? [el] : [...el.children].filter(child => getComputedStyle(child).position === "fixed");
    for (const target of targets) {
      const share = (target.offsetWidth * target.offsetHeight) / (innerWidth * innerHeight);
      if (share <= OVERSIZED.triggerShare) {
        if (treated.has(target)) {
          target.style.removeProperty("scale");
          treated.delete(target);
        }
        continue;
      }
      if (OVERSIZED.mode === "hide") {
        target.style.setProperty("display", "none", "important");
      } else {
        const scale = Math.max(OVERSIZED.minScale, Math.min(1, Math.sqrt(OVERSIZED.targetShare / share)));
        const value = String(Math.round(scale * 1000) / 1000);
        if (target.style.getPropertyValue("scale") !== value) {
          target.style.setProperty("scale", value, "important");
          target.style.setProperty("transform-origin", OVERSIZED.origin, "important");
        }
      }
      if (!treated.has(target)) {
        treated.add(target);
        noteBlocked(OVERSIZED.mode === "hide" ? "overlays" : "shrunk");
      }
    }
  }

  const watchedAdNodes = new WeakSet();
  function watchAdNode(node) {
    if (watchedAdNodes.has(node) || /^(SCRIPT|STYLE|LINK|META)$/.test(node.tagName)) return;
    watchedAdNodes.add(node);
    const fit = () => fitOversized(node);
    try {
      new ResizeObserver(fit).observe(node);
    } catch {}
    new MutationObserver(fit).observe(node, { attributes: true, attributeFilter: ["style", "class"], childList: true });
    for (const delay of [0, 300, 1500, 5000]) setTimeout(fit, delay);
  }

  const adFrames = new WeakSet();
  const watchRootInsert = (proto, name, pick) => {
    const native = proto[name];
    if (typeof native !== "function") return;
    proto[name] = function (...args) {
      const result = native.apply(this, args);
      if (this === document.body || this === document.documentElement) {
        const node = pick(args);
        if (node && node.nodeType === 1 && fromForeignScript()) watchAdNode(node);
      }
      return result;
    };
  };
  watchRootInsert(Node.prototype, "appendChild", args => args[0]);
  watchRootInsert(Node.prototype, "insertBefore", args => args[0]);
  watchRootInsert(Element.prototype, "append", args => args.find(arg => arg && arg.nodeType === 1));
  watchRootInsert(Element.prototype, "prepend", args => args.find(arg => arg && arg.nodeType === 1));
  watchRootInsert(Element.prototype, "insertAdjacentElement", args => args[1]);

  const nativeCreateElement = Document.prototype.createElement;
  Document.prototype.createElement = function (name, options) {
    const element = nativeCreateElement.call(this, name, options);
    if (this === document && String(name).toLowerCase() === "iframe" && fromForeignScript()) adFrames.add(element);
    return element;
  };

  function checkAdFrame(frame) {
    const raw = (frame.getAttribute("src") || "").trim();
    if (!raw || raw.startsWith("#") || /^(about|javascript|data|blob):/i.test(raw)) return;
    let url;
    try {
      url = new URL(raw, document.baseURI);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    const own = url.origin === location.origin;
    noteFrame(own ? "removed-own-site" : "seen", frame, url);
    if (own) {
      frame.remove();
      noteBlocked("frames");
    }
  }
  const checkedFrames = new WeakSet();
  new MutationObserver(records => {
    for (const record of records) {
      const nodes = record.type === "attributes" ? [record.target] : record.addedNodes;
      for (const node of nodes) {
        if (node.nodeType !== 1) continue;
        const frames = node.tagName === "IFRAME" ? [node] : node.querySelectorAll?.("iframe") ?? [];
        for (const frame of frames) {
          if (adFrames.has(frame)) {
            if (record.type === "attributes") checkedFrames.delete(frame);
            if (!checkedFrames.has(frame)) {
              checkedFrames.add(frame);
              checkAdFrame(frame);
            }
          } else if (!frame.closest("#frame-container") && frame.getAttribute("src")) {
            try {
              const url = new URL(frame.getAttribute("src"), document.baseURI);
              if (url.origin === location.origin && !checkedFrames.has(frame)) {
                checkedFrames.add(frame);
                noteFrame("own-site-frame", frame, url);
              }
            } catch {}
          }
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });

  (function lockTitle() {
    const titleEl = document.querySelector("title");
    let trusted = titleEl ? titleEl.textContent : "";
    const accessor = (proto, name) => {
      for (let p = proto; p; p = Object.getPrototypeOf(p)) {
        const d = Object.getOwnPropertyDescriptor(p, name);
        if (d) return d;
      }
      return null;
    };

    const docTitle = accessor(Document.prototype, "title");
    if (docTitle?.set) {
      Object.defineProperty(Document.prototype, "title", {
        configurable: true,
        enumerable: docTitle.enumerable,
        get: docTitle.get,
        set(value) {
          if (this === document && fromForeignScript()) return noteBlocked("titles");
          docTitle.set.call(this, value);
          if (this === document && titleEl) trusted = titleEl.textContent;
        },
      });
    }

    if (!titleEl) return;
    const nativeText = accessor(Node.prototype, "textContent");
    for (const [proto, name] of [
      [Node.prototype, "textContent"],
      [HTMLElement.prototype, "innerText"],
      [Element.prototype, "innerHTML"],
      [HTMLTitleElement.prototype, "text"],
    ]) {
      const native = accessor(proto, name);
      if (!native?.set) continue;
      Object.defineProperty(titleEl, name, {
        configurable: true,
        get() {
          return native.get.call(this);
        },
        set(value) {
          if (fromForeignScript()) return noteBlocked("titles");
          native.set.call(this, value);
          trusted = titleEl.textContent;
        },
      });
    }

    let restoring = false;
    new MutationObserver(() => {
      if (restoring || titleEl.textContent === trusted) return;
      restoring = true;
      nativeText.set.call(titleEl, trusted);
      noteBlocked("titles");
      restoring = false;
    }).observe(titleEl, { childList: true, characterData: true, subtree: true });

    new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) if (node.nodeType === 1 && node.tagName === "TITLE" && node !== titleEl) node.remove();
        for (const node of record.removedNodes) if (node === titleEl) document.head.appendChild(titleEl);
      }
    }).observe(document.head, { childList: true });
  })();

  function inject(url) {
    return new Promise(resolve => {
      const script = document.createElement("script");
      script.async = true;
      script.setAttribute("data-cfasync", "false");
      const timer = setTimeout(() => finish(false), CONFIG.timing.loadTimeout);
      function finish(ok) {
        clearTimeout(timer);
        script.onload = script.onerror = null;
        resolve(ok);
      }
      script.onload = () => finish(true);
      script.onerror = () => finish(false);
      script.src = url;
      (document.body || document.documentElement).appendChild(script);
    });
  }

  async function loadBar(url) {
    const added = [];
    const watcher = new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) if (node.nodeType === 1) added.push(node);
    });
    watcher.observe(document.documentElement, { childList: true, subtree: true });
    const ok = await inject(url);
    if (ok) await new Promise(resolve => setTimeout(resolve, CONFIG.timing.barSettle));
    watcher.disconnect();
    const nodes = added.filter(node => node.isConnected && node.tagName !== "SCRIPT" && getComputedStyle(node).position === "fixed");
    for (const node of nodes) watchAdNode(node);
    return { ok, nodes };
  }

  const visibleRect = node => {
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).display !== "none" ? rect : null;
  };
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  function separate(first, second) {
    const firstRects = first.map(visibleRect).filter(Boolean);
    if (!firstRects.length) return;
    for (const node of second) {
      if (treated.has(node)) continue; 
      const rect = visibleRect(node);
      if (!rect || !firstRects.some(other => overlaps(rect, other))) continue;
      const style = getComputedStyle(node);
      const bottomAnchored = style.bottom !== "auto" && (style.top === "auto" || rect.top + rect.height / 2 > innerHeight / 2);
      const edge = bottomAnchored ? "bottom" : "top";
      const clear = bottomAnchored ? Math.max(...firstRects.map(other => innerHeight - other.top)) : Math.max(...firstRects.map(other => other.bottom));
      node.style.setProperty(edge, `${Math.ceil(clear) + 8}px`, "important");
      const moved = visibleRect(node);
      if (moved && (moved.top < 0 || moved.bottom > innerHeight)) node.style.setProperty("display", "none", "important");
    }
  }

  async function startBars() {
    const loaded = [];
    for (const url of CONFIG.socialBars) {
      const result = await loadBar(url);
      if (result.ok && result.nodes.length) loaded.push(result.nodes);
    }
    if (loaded.length < 2) return; 
    const layout = () => {
      for (const nodes of loaded) for (const node of nodes) fitOversized(node); 
    };
    layout();
    let pending = 0;
    addEventListener("resize", () => {
      clearTimeout(pending);
      pending = setTimeout(layout, 200);
    });
    setTimeout(layout, 3000);
    setTimeout(layout, 12000);
  }

  const newSession = now => ({
    id: randomId(),
    lastSeen: now,
    tabs: {}, 
    peakTabs: 1,
    blocked: { opens: 0, titles: 0, overlays: 0, shrunk: 0, frames: 0 },
    frameLog: [],
    clock: 0, 
    clockAt: 0,
    lastActivity: 0,
    engagedMs: 0, 
    last: 0, 
    wait: 0, 
    consumed: 0, 
    displayed: 0, 
    unconfirmed: 0, 
    loads: 0,
    bad: [],
    failedRounds: 0,
    retryAt: 0,
    pending: null, 
  });

  let memorySession = null;
  function readSession(now) {
    let raw = memorySession;
    try {
      const stored = localStorage.getItem(SESSION_KEY);
      if (stored) raw = JSON.parse(stored);
    } catch {}
    if (raw && raw.id && now - raw.lastSeen <= CONFIG.session.expireAfter) return { ...newSession(now), ...raw };
    return newSession(now);
  }
  function writeSession(session) {
    memorySession = session;
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {}
  }
  function withSession(change) {
    const run = () => {
      const now = Date.now();
      const session = readSession(now);
      const out = change(session, now);
      writeSession(session);
      return out;
    };
    return navigator.locks?.request ? navigator.locks.request(LOCK_NAME, run) : Promise.resolve().then(run);
  }
  const limitFor = session => (session.peakTabs >= 2 ? CONFIG.limits.multiTab : CONFIG.limits.singleTab);

  const ACTIVITY_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "touchmove"];
  let localActivity = Date.now();
  let lastPageClick = 0;
  let lastClickOnAd = false;
  let adAllowance = 0; 
  const clickIsOnAd = event => (event.composedPath ? event.composedPath() : []).some(node => watchedAdNodes.has(node) || adFrames.has(node));

  function noteActivity(event, fromFrame) {
    if (!event.isTrusted) return;
    const now = Date.now();
    if (!fromFrame && event.type === "pointerdown") {
      lastPageClick = now;
      lastClickOnAd = clickIsOnAd(event);
      adAllowance = lastClickOnAd ? 1 : 0;
      onPageClick();
    }
    if (now - localActivity >= CONFIG.engagement.throttle) localActivity = now;
  }
  for (const type of ACTIVITY_EVENTS) addEventListener(type, event => noteActivity(event, false), { capture: true, passive: true });

  const watchedDocs = new WeakSet();
  function watchFrame(frame, depth) {
    if (depth > CONFIG.engagement.frameDepth) return;
    const hook = () => {
      try {
        const doc = frame.contentDocument;
        if (!doc || watchedDocs.has(doc)) return;
        watchedDocs.add(doc);
        for (const type of ACTIVITY_EVENTS) doc.addEventListener(type, event => noteActivity(event, true), { capture: true, passive: true });
        watchDocument(doc, depth + 1);
      } catch {}
    };
    frame.addEventListener("load", hook);
    hook();
  }
  function watchDocument(doc, depth) {
    try {
      for (const frame of doc.querySelectorAll("iframe")) watchFrame(frame, depth);
      new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.tagName === "IFRAME") watchFrame(node, depth);
            else for (const frame of node.querySelectorAll?.("iframe") ?? []) watchFrame(frame, depth);
          }
        }
      }).observe(doc, { childList: true, subtree: true });
    } catch {}
  }
  watchDocument(document, 1);

  let armedHere = false; 
  let graceTimer = 0;
  const nativeOpen = window.open;

  async function resolveArmed(kind) {
    if (!armedHere) return;
    armedHere = false;
    allowance = 0;
    clearTimeout(graceTimer);
    await withSession(session => {
      session.consumed++;
      if (kind === "displayed") session.displayed++;
      else session.unconfirmed++;
      session.last = session.clock;
      session.engagedMs = 0;
      session.wait = 0;
      if (session.pending?.doc === docId) session.pending = null;
    });
  }


  let allowance = 0; 
  let inAllowedClick = false;
  function claimOpen() {
    if (Date.now() - lastPageClick >= CONFIG.timing.clickWindow) return null;
    if (lastClickOnAd && adAllowance > 0) {
      adAllowance--;
      return "ad";
    }
    if (allowance > 0) {
      allowance--;
      return "pop";
    }
    return null;
  }
  const opensNewWindow = anchor => {
    const target = (anchor.target || "").toLowerCase();
    return target !== "" && target !== "_self" && target !== "_parent" && target !== "_top";
  };

  window.open = function () {
    if (!fromForeignScript()) return nativeOpen.apply(this, arguments);
    const kind = claimOpen();
    if (!kind) {
      noteBlocked("opens");
      return null;
    }
    const opened = nativeOpen.apply(this, arguments);
    if (opened && kind === "pop") resolveArmed("displayed");
    return opened;
  };

  const nativeAnchorClick = HTMLElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!inAllowedClick && opensNewWindow(this) && fromForeignScript()) {
      if (!claimOpen()) {
        noteBlocked("opens");
        return;
      }
    }
    const wasInside = inAllowedClick;
    inAllowedClick = true;
    try {
      return nativeAnchorClick.apply(this, arguments);
    } finally {
      inAllowedClick = wasInside;
    }
  };
  addEventListener(
    "click",
    event => {
      if (event.isTrusted || inAllowedClick) return;
      const anchor = event.target?.closest?.("a");
      if (!anchor || !opensNewWindow(anchor) || !fromForeignScript()) return;
      if (claimOpen()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      noteBlocked("opens");
    },
    true,
  );

  addEventListener("blur", () => {
    if (armedHere && !lastClickOnAd && Date.now() - lastPageClick < CONFIG.timing.clickWindow && document.activeElement?.tagName !== "IFRAME") resolveArmed("displayed");
  });
  function onPageClick() {
    if (!armedHere || graceTimer || lastClickOnAd) return;
    graceTimer = setTimeout(() => {
      graceTimer = 0;
      resolveArmed("unconfirmed");
    }, CONFIG.timing.confirmGrace);
  }

  function due(session) {
    const { schedule, engagement } = CONFIG;
    const since = session.clock - session.last;
    if (session.consumed === 0) return session.clock >= schedule.firstAfter;
    const waits = session.consumed === 1 ? schedule.afterFirst : schedule.afterLater;
    if (!session.wait) {
      if (since < waits.short) return false;
      session.wait = session.engagedMs / since >= engagement.ratio ? waits.long : waits.short;
    }
    return since >= session.wait;
  }

  async function armPopunder() {
    let loaded = false;
    const skip = await withSession(session => session.bad.slice());
    for (const url of CONFIG.popunders) {
      if (skip.includes(url)) continue;
      if (await inject(url)) {
        loaded = true;
        armedHere = true;
        allowance = 1;
        break;
      }
      await withSession(session => session.bad.push(url));
    }
    await withSession((session, now) => {
      if (loaded) {
        session.pending = { tab: tabId, doc: docId, at: now, armed: true };
        session.loads++;
        session.failedRounds = 0;
      } else {
        if (session.pending?.doc === docId) session.pending = null;
        session.bad = [];
        session.failedRounds++;
        session.retryAt = session.failedRounds >= CONFIG.timing.maxFailedRounds ? Number.MAX_SAFE_INTEGER : session.clock + CONFIG.timing.retryAfter;
      }
    });
  }

  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const hidden = document.hidden;
      const arm = await withSession((session, now) => {
        const { engagement, timing, session: sessionConfig } = CONFIG;
        session.lastSeen = now;
        session.tabs[tabId] = now;
        for (const id of Object.keys(session.tabs)) if (now - session.tabs[id] > sessionConfig.tabStaleAfter) delete session.tabs[id];
        session.peakTabs = Math.max(session.peakTabs, Object.keys(session.tabs).length);
        if (localActivity > session.lastActivity) session.lastActivity = localActivity;

        const pending = session.pending;
        if (pending) {
          const owner = !session.tabs[pending.tab];
          const navigated = pending.tab === tabId && pending.doc !== docId;
          const unfinished = !pending.armed && now - pending.at > timing.claimTtl;
          const abandoned = pending.armed && now - pending.at > timing.pendingStale;
          if (owner || navigated || unfinished || abandoned) session.pending = null;
        }

        if (hidden) return false;
        const delta = Math.min(now - session.clockAt, timing.tick * 3);
        session.clockAt = now;
        const sinceInput = now - session.lastActivity;
        if (sinceInput > engagement.inactiveAfter) return false;
        session.clock += delta;
        if (sinceInput <= engagement.recentWithin) session.engagedMs += delta;

        if (session.pending || session.consumed >= limitFor(session) || session.clock < session.retryAt || !due(session)) return false;
        session.pending = { tab: tabId, doc: docId, at: now, armed: false }; 
        return true;
      });
      if (arm) await armPopunder();
    } finally {
      ticking = false;
    }
  }

  setInterval(tick, CONFIG.timing.tick);
  tick();

  try {
    const topWindow = window.top;
    const goodbye = event => {
      if (event.persisted) return;
      try {
        const session = readSession(Date.now());
        delete session.tabs[tabId];
        if (session.pending?.tab === tabId) session.pending = null;
        writeSession(session);
      } catch {}
    };
    topWindow.addEventListener("pagehide", goodbye);
    addEventListener("pagehide", () => {
      try {
        topWindow.removeEventListener("pagehide", goodbye);
      } catch {}
    });
  } catch {}

  const begin = () => setTimeout(startBars, 1500);
  if (document.readyState === "complete") begin();
  else addEventListener("load", begin, { once: true });
})();
