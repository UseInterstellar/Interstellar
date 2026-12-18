(() => {
  const GUARD_MS = 15000;
  const DELAY_MS = 1200;
  const BUILD_META = 'meta[name="generator"]';

  const buildOf = doc => doc.querySelector(BUILD_META)?.getAttribute("content") || null;
  const framed = window.top !== window.self;
  const ownBuild = buildOf(document);

  if (framed) {
    let topBuild;
    try {
      topBuild = buildOf(window.top.document);
    } catch {
      return;
    }
    if (!ownBuild || ownBuild === topBuild) return;

    const frameKey = "recoverFrameAt";
    if (Date.now() - Number(sessionStorage.getItem(frameKey) || 0) < GUARD_MS) return;
    sessionStorage.setItem(frameKey, String(Date.now()));

    const homeButton = [...window.top.document.querySelectorAll("button")].find(button => button.title === "Home Page");
    if (homeButton) homeButton.click();
    else location.replace(location.origin);
    return;
  }

  const GUARD_KEY = "recoverAt";
  const last = Number(sessionStorage.getItem(GUARD_KEY) || 0);
  if (Date.now() - last < GUARD_MS) return;
  sessionStorage.setItem(GUARD_KEY, String(Date.now()));

  const note = document.createElement("p");
  note.textContent = "The site was updated. Taking you back to the homepage...";
  document.querySelector(".main")?.appendChild(note);

  async function clearOldBuild() {
    try {
      const registrations = await navigator.serviceWorker?.getRegistrations();
      await Promise.all((registrations ?? []).map(registration => registration.unregister()));
    } catch {}
    try {
      const names = await caches?.keys();
      await Promise.all((names ?? []).map(name => caches.delete(name)));
    } catch {}
  }

  Promise.race([clearOldBuild(), new Promise(resolve => setTimeout(resolve, 3000))]).then(() => {
    setTimeout(() => location.replace(location.origin), DELAY_MS);
  });
})();
