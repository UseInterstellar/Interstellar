(() => {
  const GUARD_KEY = "recoverAt";
  const GUARD_MS = 15000;
  const DELAY_MS = 1200;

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
