// Load all four views before initializing scripts that access their elements.
const introScreen = document.getElementById('introScreen');
const skipIntro = document.getElementById('skipIntro');
const appShell = document.querySelector('.app');
let showIntro = true;
try { showIntro = localStorage.getItem('taskpilot.introSkipped') !== 'true'; } catch {}
if (showIntro && introScreen) { introScreen.hidden = false; if (appShell) appShell.inert = true; skipIntro?.focus(); }
skipIntro?.addEventListener('click', () => {
  if (introScreen) introScreen.hidden = true;
  if (appShell) appShell.inert = false;
  try { localStorage.setItem('taskpilot.introSkipped', 'true'); } catch {}
  const nav = document.getElementById('primaryNav'), toggle = document.getElementById('menuToggle');
  nav?.classList.add('is-open');
  toggle?.setAttribute('aria-expanded', 'true');
  toggle?.setAttribute('aria-label', 'Close navigation menu');
  nav?.querySelector('button')?.focus();
});

(async () => {
  try {
    const me = await fetch('/api/auth/me');
    if (!me.ok) { location.replace('/login'); return; }
    const { user } = await me.json();
    document.getElementById('accountEmail').textContent = user.email;
    window.TASKPILOT_USER_ID = user.id;
    document.getElementById('logoutBtn').onclick = async () => { await fetch('/api/auth/logout', { method: 'POST' }); location.replace('/login'); };
    const names = ['mission', 'dashboard', 'results', 'history'];
    const html = await Promise.all(names.map(async name => {
      const response = await fetch(`/tabs/${name}.html`);
      if (!response.ok) throw new Error(`Could not load ${name} tab (${response.status})`);
      return response.text();
    }));
    document.getElementById('tabContent').innerHTML = html.join('\n');
    for (const file of ['shared', 'scene', 'render', 'history', 'results', 'mission', 'dashboard', 'suggestions', 'calendar']) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = `/js/${file}.js`;
        script.onload = resolve;
        script.onerror = () => reject(new Error(`Could not load ${file}.js`));
        document.body.appendChild(script);
      });
    }
  } catch (error) {
    document.getElementById('tabContent').textContent = `Failed to initialize TaskPilot: ${error.message}`;
    console.error(error);
  }
})();
