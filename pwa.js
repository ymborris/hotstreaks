(() => {
  const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const save = (key, value) => { try { localStorage.setItem(key, value); } catch { /* private browsing */ } };
  const root = document.documentElement;
  const toggle = document.getElementById('themeToggle');
  function applyTheme() {
    const day = root.dataset.theme === 'day';
    toggle.textContent = day ? '☾' : '☀';
    toggle.title = day ? 'Switch to night mode' : 'Switch to day mode';
    toggle.setAttribute('aria-label', toggle.title);
    document.querySelector('meta[name="theme-color"]').content = day ? '#f5f7fb' : '#0b0d11';
  }
  toggle.addEventListener('click', () => {
    root.dataset.theme = root.dataset.theme === 'day' ? 'night' : 'day';
    save('hs_theme', root.dataset.theme);
    applyTheme();
  });
  applyTheme();

  const banner = document.getElementById('installBanner');
  const action = document.getElementById('installAction');
  const detail = document.getElementById('installDetail');
  const installed = matchMedia('(display-mode: standalone)');
  const appleMobile = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let promptEvent;
  let dismissed = read('hs_install_dismissed') === '1';
  let justInstalled = false;
  const canRegister = 'serviceWorker' in navigator && window.isSecureContext;
  const sync = () => {
    banner.hidden = !canRegister || dismissed || justInstalled || installed.matches || navigator.standalone === true;
    action.textContent = promptEvent ? 'Install' : 'How to install';
  };
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    promptEvent = event;
    sync();
  });
  window.addEventListener('appinstalled', () => { justInstalled = true; promptEvent = null; sync(); });
  installed.addEventListener?.('change', sync);
  document.getElementById('installClose').addEventListener('click', () => {
    dismissed = true;
    save('hs_install_dismissed', '1');
    sync();
  });
  action.addEventListener('click', async () => {
    if (promptEvent) {
      const event = promptEvent;
      promptEvent = null;
      try {
        const choice = await event.prompt();
        if (choice?.outcome === 'accepted') justInstalled = true;
        sync();
        return;
      } catch { /* show manual instructions instead */ }
    }
    detail.textContent = appleMobile
      ? 'In Safari, tap Share, then Add to Home Screen.'
      : 'Open your browser menu and look for Install app or Add to Home screen. If it isn’t listed, try Chrome or Edge.';
    sync();
  });
  if (canRegister) navigator.serviceWorker.register('sw.js').then(sync).catch(() => { banner.hidden = true; });
})();
