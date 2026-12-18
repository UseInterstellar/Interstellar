function isUrl(val = "") {
  return /^http(s?):\/\//.test(val) || (val.includes(".") && val[0] !== " ");
}

function prependHttps(url) {
  return url.startsWith("http://") || url.startsWith("https://") ? url : `https://${url}`;
}

function isScramjetEnabled() {
  return store.get("proxy") === "sj";
}

async function encodeProxyUrl(url) {
  if (isScramjetEnabled()) {
    if (window.__ready) await window.__ready;
    if (window.__urls?.encodeUrl) return window.__urls.encodeUrl(url);
  }
  return `/uv/${__uv$config.encodeUrl ? __uv$config.encodeUrl(url) : window.encode.xor(url)}`;
}

function encodeProxyUrlSync(url) {
  if (isScramjetEnabled() && window.__urls?.encodeUrl) return window.__urls.encodeUrl(url);
  return `/uv/${__uv$config.encodeUrl ? __uv$config.encodeUrl(url) : window.encode.xor(url)}`;
}

window.__mkurl = encodeProxyUrlSync;

function realUrlOf(frame) {
  try {
    const href = frame.contentWindow.location.href;
    if (href.includes("/uv/scramjet/")) return window.__urls?.decodeUrl ? window.__urls.decodeUrl(href) : null;
    if (href.includes("/uv/")) {
      const path = href.replace(window.location.origin, "").replace("/uv/", "");
      return __uv$config.decodeUrl ? __uv$config.decodeUrl(path) : window.decode.xor(path);
    }
    return href;
  } catch {
    return null;
  }
}

function realDestinationOf(url, base) {
  const absolute = resolveAgainst(url, base);
  if (absolute.includes("/uv/scramjet/") && window.__urls?.decodeUrl) return window.__urls.decodeUrl(absolute);
  return absolute;
}

function resolveAgainst(url, base) {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

const addressBar = (() => {
  const ZERO_WIDTH_RE = /​|‌|‍|‎|‏|⁠|﻿/g;
  let addressValue = "";
  let addressEditing = false;

  const INTERNAL_PAGES = {
    home: { route: "/home", title: "New Tab", displayUrl: "", typeUrl: "interstellar://newtab" },
    apps: { route: "/apps", title: "Apps", displayUrl: "interstellar://apps", typeUrl: "interstellar://apps" },
    games: { route: "/games", title: "Games", displayUrl: "interstellar://games", typeUrl: "interstellar://games" },
    settings: { route: "/settings", title: "Settings", displayUrl: "interstellar://settings", typeUrl: "interstellar://settings" },
  };

  function internalPageForUrl(href) {
    let url;
    try {
      url = new URL(href, window.location.origin);
    } catch {
      return null;
    }
    if (url.origin !== window.location.origin) return null;
    return Object.values(INTERNAL_PAGES).find(page => new URL(page.route, window.location.origin).pathname === url.pathname) ?? null;
  }

  function internalPageOf(frame) {
    try {
      return internalPageForUrl(frame.contentWindow.location.href);
    } catch {
      return null;
    }
  }

  function addrInput() {
    return document.getElementById("input");
  }

  function stripZeroWidth(text) {
    return text.replace(ZERO_WIDTH_RE, "");
  }

  function laceKeywords(url) {
    return url;
  }

  function laceTabTitle(text) {
    return text;
  }

  function renderAddress() {
    const input = addrInput();
    if (!input) return;
    if (!addressValue) input.value = "";
    else input.value = addressEditing ? addressValue : laceKeywords(addressValue);
  }

  function setAddress(url) {
    addressValue = url || "";
    renderAddress();
  }

  function setupAddressBar() {
    const input = addrInput();
    if (!input) return;
    input.addEventListener("focus", () => {
      addressEditing = true;
      renderAddress();
      input.select();
    });
    input.addEventListener("blur", () => {
      addressEditing = false;
      renderAddress();
    });

    input.addEventListener("copy", event => {
      try {
        const start = input.selectionStart;
        const end = input.selectionEnd;
        if (start == null || end == null || start === end) return;
        const selected = input.value.slice(start, end);
        const cleaned = stripZeroWidth(selected);
        if (cleaned === selected) return;
        if (event.clipboardData && typeof event.clipboardData.setData === "function") {
          event.clipboardData.setData("text/plain", cleaned);
          event.preventDefault();
        }
      } catch { }
    });
    input.addEventListener("paste", event => {
      try {
        const pasted = event.clipboardData ? event.clipboardData.getData("text/plain") : null;
        if (pasted == null) return;
        const cleaned = stripZeroWidth(pasted);
        if (cleaned === pasted) return;
        event.preventDefault();
        insertCleanText(input, cleaned);
      } catch { }
    });
    renderAddress();
  }

  function insertCleanText(input, text) {
    if (typeof input.setRangeText === "function") {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.setRangeText(text, start, end, "end");
    } else {
      input.value += text;
    }
  }

  function updateAddressBar() {
    const activeIframe = document.querySelector("#frame-container iframe.active");
    if (!activeIframe) return;
    if (activeIframe.dataset.blockedUrl) {
      addressBar.setAddress(activeIframe.dataset.blockedUrl);
      return;
    }

    let currentUrl;
    try {
      if (activeIframe.contentWindow.document.readyState !== "complete") return;
      currentUrl = activeIframe.contentWindow.document.location.href;
    } catch {
      return;
    }

    const input = document.getElementById("input");
    if (!input) return;

    const blockedFrom = new URL(currentUrl).pathname === "/block.html" ? decodeURIComponent(new URL(currentUrl).hash.slice(1)) : "";
    if (blockedFrom.includes("|")) {
      addressBar.setAddress(blockedFrom.slice(blockedFrom.indexOf("|") + 1));
      return;
    }

    const page = internalPageOf(activeIframe);
    if (page) {
      setAddress(page.displayUrl);
      return;
    }

    if (currentUrl.includes("/uv/scramjet/")) {
      if (window.__urls?.decodeUrl) {
        setAddress(window.__urls.decodeUrl(currentUrl));
      } else {
        setAddress(currentUrl);
      }
    } else if (currentUrl.includes("/uv/")) {
      const path = currentUrl.replace(window.location.origin, "").replace("/uv/", "");
      setAddress(__uv$config.decodeUrl ? __uv$config.decodeUrl(path) : window.decode.xor(path));
    } else {
      setAddress(currentUrl.replace(window.location.origin, ""));
    }
  }

  return {
    INTERNAL_PAGES,
    internalPageForUrl,
    internalPageOf,
    setAddress,
    updateAddressBar,
    setupAddressBar,
    stripZeroWidth,
    laceKeywords,
    laceTabTitle,
  };
})();

function reload() {
  const activeIframe = document.querySelector("#frame-container iframe.active");
  if (activeIframe) {
    activeIframe.contentWindow.location.reload();
    addressBar.updateAddressBar();
  } else {
    console.error("No active iframe found");
  }
}

function popoutTab() {
  const activeIframe = document.querySelector("#frame-container iframe.active");
  if (!activeIframe) {
    console.error("No active iframe found");
    return;
  }

  const newWindow = window.open("about:blank", "_blank");
  if (!newWindow) return;

  const cloakName = store.get("name") || "Wikipedia";
  const cloakIcon = store.get("icon") || "https://www.wikipedia.org/static/favicon/wikipedia.ico";

  newWindow.document.title = cloakName;

  const link = newWindow.document.createElement("link");
  link.rel = "icon";
  link.href = absoluteUrl(encodeURI(cloakIcon));
  newWindow.document.head.appendChild(link);

  const newIframe = newWindow.document.createElement("iframe");
  const style = newIframe.style;
  style.position = "fixed";
  style.top = style.bottom = style.left = style.right = 0;
  style.border = style.outline = "none";
  style.width = style.height = "100%";
  newIframe.src = activeIframe.src;

  newWindow.document.body.appendChild(newIframe);
}

function toggleDevTools() {
  const activeIframe = document.querySelector("#frame-container iframe.active");
  if (!activeIframe) {
    console.error("No active iframe found");
    return;
  }

  const iframeWindow = activeIframe.contentWindow;
  if (!iframeWindow) {
    console.error("No content window found for the active iframe");
    return;
  }

  if (iframeWindow.eruda) {
    if (iframeWindow.eruda._isInit) {
      iframeWindow.eruda.destroy();
    } else {
      console.error("Eruda is not initialized in the active iframe");
    }
    return;
  }

  const iframeDocument = activeIframe.contentDocument;
  if (!iframeDocument) {
    console.error("No content document found for the active iframe");
    return;
  }

  const script = iframeDocument.createElement("script");
  script.src = "https://cdn.jsdelivr.net/npm/eruda";
  script.onload = () => {
    if (!iframeWindow.eruda) {
      console.error("Failed to load Eruda in the active iframe");
      return;
    }
    iframeWindow.eruda.init();
    iframeWindow.eruda.show();
  };
  iframeDocument.head.appendChild(script);
}

function toggleFullscreen() {
  const activeIframe = document.querySelector("#frame-container iframe.active");
  if (!activeIframe) {
    console.error("No active iframe found");
    return;
  }

  if (activeIframe.contentDocument.fullscreenElement) {
    activeIframe.contentDocument.exitFullscreen();
  } else {
    activeIframe.contentDocument.documentElement.requestFullscreen();
  }
}

function goHome() {
  window.location.href = addressBar.INTERNAL_PAGES.home.route;
}

function goBack() {
  const activeIframe = document.querySelector("#frame-container iframe.active");
  if (activeIframe) {
    activeIframe.contentWindow.history.back();
    addressBar.updateAddressBar();
  } else {
    console.error("No active iframe found");
  }
}

function goForward() {
  const activeIframe = document.querySelector("#frame-container iframe.active");
  if (activeIframe) {
    activeIframe.contentWindow.history.forward();
    addressBar.updateAddressBar();
  } else {
    console.error("No active iframe found");
  }
}

window.addEventListener("load", () => {
  navigator.serviceWorker.register("../sw.js", { scope: "/uv/" }).catch(err => console.error("[SW] registration failed:", err));

  const form = document.getElementById("search-form");
  const input = document.getElementById("input");

  addressBar.setupAddressBar();

  if (form && input) {
    form.addEventListener("submit", async event => {
      event.preventDefault();
      await navigateActiveTab(toTargetUrl(input.value));
      input.blur();
    });
  }

  async function navigateFrame(frame, url) {
    resetCaptchaState(frame);
    window.announceWispTest?.();
    if (window.__settled) await window.__settled();
    const verdict = await window.blockPages.check(url);
    if (verdict) {
      frame.dataset.blockedUrl = url;
      frame.src = window.blockPages.pageUrl(url, verdict);
      frame.dataset.tabUrl = url;
      if (frame.classList.contains("active")) addressBar.setAddress(url);
      return;
    }
    const proxyUrl = await encodeProxyUrl(url);
    delete frame.dataset.blockedUrl;
    frame.src = proxyUrl;
    frame.dataset.tabUrl = url;
    if (frame.classList.contains("active")) addressBar.setAddress(url);
  }

  async function navigateActiveTab(url) {
    const activeIframe = Array.from(document.getElementById("frame-container").querySelectorAll("iframe")).find(f => f.classList.contains("active"));
    if (!activeIframe) {
      console.error("No active iframe found");
      return;
    }
    await navigateFrame(activeIframe, url);
  }

  function toTargetUrl(raw) {
    const formValue = addressBar.stripZeroWidth(String(raw)).trim();
    const engine = store.get("engine") || "https://search.brave.com/search?q=";
    return isUrl(formValue) ? prependHttps(formValue) : `${engine}${formValue}`;
  }

  window.addEventListener("message", event => {
    const data = event.data;
    if (event.origin !== location.origin || !data || data.type !== "tabs:navigate") return;
    const frame = Array.from(document.querySelectorAll("#frame-container iframe")).find(f => f.contentWindow === event.source);
    if (!frame || !addressBar.stripZeroWidth(String(data.value ?? "")).trim()) return;
    navigateFrame(frame, toTargetUrl(data.value));
  });
});

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("fullscreen-button")?.addEventListener("click", toggleFullscreen);
  document.getElementById("home-page")?.addEventListener("click", goHome);

  const tabToggleBtn = document.getElementById("tabs-button");
  function syncToggleIcon() {
    tabToggleBtn.title = document.body.classList.contains("tabs-collapsed") ? "Show tabs" : "Hide tabs";
  }
  function applyTabsLayout() {
    const vertical = window.store.get("tabsLayout") === "vertical";
    document.body.classList.toggle("tabs-vertical", vertical);
    document.getElementById("layout-button").title = vertical ? "Use horizontal tabs" : "Use vertical tabs";
    syncToggleIcon();
  }
  document.getElementById("layout-button")?.addEventListener("click", () => {
    const next = window.store.get("tabsLayout") === "vertical" ? "horizontal" : "vertical";
    window.store.set("tabsLayout", next);
    applyTabsLayout();
  });
  tabToggleBtn?.addEventListener("click", () => {
    document.body.classList.toggle("tabs-collapsed");
    syncToggleIcon();
  });
  applyTabsLayout();
  window.addEventListener("storage", applyTabsLayout);

  const addTabButton = document.getElementById("add-tab");
  const tabList = document.getElementById("tab-list");
  const iframeContainer = document.getElementById("frame-container");
  let tabCounter = 1;

  function makeScrollButton(side, label, glyph) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab-scroll";
    button.dataset.side = side;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.textContent = glyph;
    button.hidden = true;
    button.addEventListener("click", () => tabList.scrollBy({ left: (side === "start" ? -1 : 1) * Math.max(tabList.clientWidth * 0.6, 120), behavior: "smooth" }));
    return button;
  }
  const scrollStart = makeScrollButton("start", "Scroll tabs left", "‹");
  const scrollEnd = makeScrollButton("end", "Scroll tabs right", "›");
  tabList.before(scrollStart);
  tabList.after(scrollEnd);

  function syncTabStrip() {
    const horizontal = !document.body.classList.contains("tabs-vertical");
    const maxScroll = tabList.scrollWidth - tabList.clientWidth;
    const fade = horizontal && maxScroll > 2;
    const more = { start: fade && tabList.scrollLeft > 2, end: fade && tabList.scrollLeft < maxScroll - 2 };
    tabList.style.setProperty("--fade-start", more.start ? "1.6rem" : "0px");
    tabList.style.setProperty("--fade-end", more.end ? "1.6rem" : "0px");
    scrollStart.hidden = !more.start;
    scrollEnd.hidden = !more.end;
  }

  function revealActiveTab() {
    const active = tabList.querySelector("li.active");
    if (active) active.scrollIntoView({ inline: "nearest", block: "nearest" });
    syncTabStrip();
  }

  tabList.addEventListener("scroll", syncTabStrip, { passive: true });
  tabList.addEventListener(
    "wheel",
    event => {
      if (document.body.classList.contains("tabs-vertical") || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      tabList.scrollLeft += event.deltaY;
      event.preventDefault();
    },
    { passive: false },
  );
  new MutationObserver(revealActiveTab).observe(tabList, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  new MutationObserver(revealActiveTab).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  window.addEventListener("resize", syncTabStrip);
  new ResizeObserver(syncTabStrip).observe(tabList);

  function closeDrawerOnPhone() {
    const open = document.body.classList.contains("tabs-vertical") && !document.body.classList.contains("tabs-collapsed");
    if (open && window.matchMedia("(max-width: 768px)").matches) document.getElementById("tabs-button")?.click();
  }

  iframeContainer.addEventListener("click", event => {
    if (event.target === iframeContainer) closeDrawerOnPhone();
  });
  tabList.addEventListener("click", event => {
    if (event.target.closest("li") && !event.target.closest(".close-tab")) closeDrawerOnPhone();
  });

  addTabButton.addEventListener("click", () => {
    createNewTab(addressBar.INTERNAL_PAGES.home.route);
    closeDrawerOnPhone();
  });

  document.getElementById("search-form")?.addEventListener(
    "submit",
    event => {
      const input = document.getElementById("input");
      const typed = addressBar
        .stripZeroWidth(input?.value ?? "")
        .trim()
        .toLowerCase();
      const page = Object.values(addressBar.INTERNAL_PAGES).find(p => p.typeUrl === typed);
      if (!page) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      input.value = "";
      input.blur();
      createNewTab(page.route);
    },
    true,
  );

  function resolveStoredUrl(value) {
    if (!value) return null;
    return value.startsWith("/") ? window.location.origin + value : value;
  }

  function takeHandoffUrl() {
    const url = sessionStorage.getItem("GoUrl");
    sessionStorage.removeItem("GoUrl");
    return url;
  }

  function setAllInactive() {
    for (const tab of tabList.querySelectorAll("li")) tab.classList.remove("active");
    for (const frame of iframeContainer.querySelectorAll("iframe")) frame.classList.remove("active");
  }

  async function openInNewTab(destination) {
    const verdict = await window.blockPages.check(destination);
    if (verdict) {
      createNewTab(window.blockPages.pageUrl(destination, verdict)).dataset.blockedUrl = destination;
      return;
    }
    const proxyUrl = destination.startsWith("/") || destination.startsWith(window.location.origin) ? destination : window.__mkurl ? window.__mkurl(destination) : `/uv/${__uv$config.encodeUrl(destination)}`;
    createNewTab(proxyUrl);
  }

  function handleTopNavigation(event) {
    const isSubmit = event.type === "submit";
    const source = isSubmit ? event.target : event.target?.closest?.("a[target], area[target]");
    if (source?.target?.toLowerCase() !== "_top") return;

    let destination;
    if (isSubmit) {
      if ((source.method || "get").toLowerCase() !== "get") {
        source.target = "_self";
        return;
      }
      const action = new URL(source.action, source.ownerDocument.baseURI);
      action.search = new URLSearchParams(new FormData(source)).toString();
      destination = action.href;
    } else {
      destination = source.href;
    }
    if (!destination) return;

    event.preventDefault();
    openInNewTab(destination);
  }

  const CAPTCHA_MAX_RETRIES = 3;
  const CAPTCHA_RETRY_DELAY_MS = 5000;
  const captchaState = new WeakMap();

  function captchaStateOf(frame) {
    let state = captchaState.get(frame);
    if (!state) {
      state = { sawCaptcha: false, retries: 0, retryDue: false, notice: null };
      captchaState.set(frame, state);
    }
    return state;
  }

  function resetCaptchaState(frame) {
    captchaState.get(frame)?.notice?.remove();
    captchaState.delete(frame);
  }

  function frameHasCaptcha(frame) {
    try {
      return !!frame.contentDocument?.querySelector(".captcha-wrapper");
    } catch {
      return false;
    }
  }

  function isOnScreen(frame) {
    return frame.isConnected && frame.classList.contains("active") && document.visibilityState === "visible";
  }

  function tryCaptchaRetry(frame, state) {
    if (!state.retryDue || !isOnScreen(frame) || frameHasCaptcha(frame)) return;
    state.retryDue = false;
    frame.contentWindow?.location.reload();
  }

  function refreshCaptchaNotices() {
    for (const frame of iframeContainer.querySelectorAll("iframe")) {
      const state = captchaStateOf(frame);
      const show = state.sawCaptcha && isOnScreen(frame);
      if (show && !state.notice) {
        state.notice = document.createElement("div");
        state.notice.textContent = "Brave is asking you to verify. Click Verify on the page and Interstellar will retry the search.";
        Object.assign(state.notice.style, {
          position: "fixed",
          left: "50%",
          bottom: "1rem",
          transform: "translateX(-50%)",
          zIndex: "9999",
          padding: "0.5rem 0.9rem",
          borderRadius: "0.5rem",
          background: "#222",
          color: "#fff",
          font: "14px system-ui, sans-serif",
        });
        document.body.appendChild(state.notice);
      }
      if (state.notice) state.notice.hidden = !show;
      tryCaptchaRetry(frame, state);
    }
  }

  function onFrameLoad(frame) {
    const state = captchaStateOf(frame);
    if (!isOnScreen(frame)) return;
    if (frameHasCaptcha(frame)) {
      state.sawCaptcha = true;
      refreshCaptchaNotices();
      return;
    }
    if (!state.sawCaptcha) return;
    state.sawCaptcha = false;
    refreshCaptchaNotices();
    if (state.retries >= CAPTCHA_MAX_RETRIES) return;
    state.retries += 1;
    setTimeout(() => {
      if (!frame.isConnected) return;
      state.retryDue = true;
      tryCaptchaRetry(frame, state);
    }, CAPTCHA_RETRY_DELAY_MS);
  }

  function createNewTab(startUrl = null) {
    const newTab = document.createElement("li");
    const tabTitle = document.createElement("span");
    const newIframe = document.createElement("iframe");

    newIframe.sandbox = "allow-same-origin allow-scripts allow-forms allow-pointer-lock allow-modals allow-orientation-lock allow-presentation allow-storage-access-by-user-activation";

    const src = (startUrl && resolveStoredUrl(startUrl)) || window.location.origin + addressBar.INTERNAL_PAGES.home.route;
    const startPage = addressBar.internalPageForUrl(src);

    tabTitle.textContent = addressBar.laceTabTitle(startPage ? startPage.title : `New Tab ${tabCounter}`);
    tabTitle.className = "t";
    newTab.dataset.tabId = tabCounter;
    newTab.addEventListener("click", switchTab);
    newTab.setAttribute("draggable", true);

    const closeButton = document.createElement("button");
    closeButton.classList.add("close-tab");
    closeButton.innerHTML = "&#10005;";
    closeButton.addEventListener("click", closeTab);

    newTab.appendChild(tabTitle);
    newTab.appendChild(closeButton);
    tabList.appendChild(newTab);

    setAllInactive();
    newTab.classList.add("active");

    newIframe.dataset.tabId = tabCounter;
    newIframe.classList.add("active");
    if (startPage) addressBar.setAddress(startPage.displayUrl);

    newIframe.addEventListener("load", () => {
      onFrameLoad(newIframe);
      const page = addressBar.internalPageOf(newIframe);
      try {
        const title = newIframe.contentDocument?.title;
        tabTitle.textContent = addressBar.laceTabTitle(page ? page.title : title && title.length > 1 ? title : "New Tab");

        newIframe.contentWindow.open = url => {
          const blank = !url || url === "about:blank";
          const target = blank ? null : realDestinationOf(String(url), realUrlOf(newIframe));
          const proxyUrl = blank ? null : window.__mkurl ? window.__mkurl(target) : `/uv/${__uv$config.encodeUrl(target)}`;
          return createNewTab(proxyUrl).contentWindow;
        };

        const formProto = newIframe.contentWindow.HTMLFormElement.prototype;
        for (const method of ["submit", "requestSubmit"]) {
          const original = formProto[method];
          formProto[method] = function (...args) {
            if (this.target?.toLowerCase() === "_top") this.target = "_self";
            return original.apply(this, args);
          };
        }

        const doc = newIframe.contentDocument;
        doc.addEventListener("click", handleTopNavigation, true);
        doc.addEventListener("submit", handleTopNavigation, true);
      } catch { }
      addressBar.updateAddressBar();
    });

    iframeContainer.appendChild(newIframe);

    if (window.__settled) {
      window.__settled().then(() => {
        newIframe.src = src;
      });
    } else {
      newIframe.src = src;
    }
    tabCounter += 1;
    return newIframe;
  }

  function closeTab(event) {
    event.stopPropagation();
    const tabId = event.target.closest("li").dataset.tabId;
    const tabToRemove = tabList.querySelector(`[data-tab-id='${tabId}']`);
    const iframeToRemove = iframeContainer.querySelector(`[data-tab-id='${tabId}']`);

    if (!tabToRemove || !iframeToRemove) return;

    tabToRemove.remove();
    resetCaptchaState(iframeToRemove);
    iframeToRemove.remove();
    refreshCaptchaNotices();

    const remainingTabs = Array.from(tabList.querySelectorAll("li"));
    if (remainingTabs.length === 0) {
      tabCounter = 0;
      addressBar.setAddress("");
      return;
    }

    const nextTab = remainingTabs[0];
    const nextIframe = iframeContainer.querySelector(`[data-tab-id='${nextTab.dataset.tabId}']`);
    setAllInactive();
    nextTab.classList.add("active");
    if (nextIframe) nextIframe.classList.add("active");
  }

  function switchTab(event) {
    const tabId = event.target.closest("li").dataset.tabId;
    setAllInactive();

    const selectedTab = tabList.querySelector(`[data-tab-id='${tabId}']`);
    const selectedIframe = iframeContainer.querySelector(`[data-tab-id='${tabId}']`);

    if (selectedTab) {
      selectedTab.classList.add("active");
    } else {
      console.error("No selected tab found with ID:", tabId);
    }

    if (selectedIframe) {
      selectedIframe.classList.add("active");
      addressBar.updateAddressBar();
    } else {
      console.error("No selected iframe found with ID:", tabId);
    }
    refreshCaptchaNotices();
  }

  let dragTab = null;

  tabList.addEventListener("dragstart", event => {
    dragTab = event.target;
  });
  tabList.addEventListener("dragover", event => {
    event.preventDefault();
    const targetTab = event.target;
    if (targetTab.tagName === "LI" && targetTab !== dragTab) {
      const children = Array.from(tabList.children);
      const targetIndex = children.indexOf(targetTab);
      const dragIndex = children.indexOf(dragTab);
      tabList.insertBefore(dragTab, targetIndex < dragIndex ? targetTab : targetTab.nextSibling);
    }
  });
  tabList.addEventListener("dragend", () => {
    dragTab = null;
  });

  const handoff = takeHandoffUrl();
  createNewTab(handoff);
  if (handoff) window.announceWispTest?.();
});

if (navigator.userAgent.includes("Chrome")) {
  window.addEventListener("resize", () => {
    try {
      navigator.keyboard?.lock(["Escape"])?.catch?.(() => { });
    } catch { }
  });
}
