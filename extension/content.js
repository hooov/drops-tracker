(async () => {
  if (!chrome.runtime?.id) return;
  window.__dropsTrackerStop?.();

  const { chipView, shouldCompact, channelFromPath, checkNeeded } = await import(chrome.runtime.getURL('lib/chip.js'));
  const { normalize } = await import(chrome.runtime.getURL('lib/settings.js'));
  // WARNING: Brave reads an unpacked extension's files at once but its manifest only on Reload, so new modules can be blocked; the chip must survive a failed panel import, seen 2026-11-06
  const panelModule = import(chrome.runtime.getURL('lib/panel.js')).catch(() => null);
  const CHIP_ID = 'drops-tracker-chip';
  const PANEL_ID = 'drops-tracker-panel';
  // NOTE: Twitch's test hooks first, then its class names; if both go the chip goes, seen 2026-11-07
  const ROW = '[data-test-selector="chat-input-buttons-container"], .chat-input__buttons-container';
  const POINTS = '[data-test-selector="community-points-summary"], .community-points-summary';
  const STALE_POLL_MS = 70000;
  const PANEL_WIDTH = 326;
  const RING_LENGTH = 2 * Math.PI * 13.5;

  document.getElementById(CHIP_ID)?.remove();
  document.getElementById(PANEL_ID)?.remove();

  let state = null;
  let prefs = normalize();
  let panelHost = null;
  let panel = null;

  const chip = document.createElement('div');
  chip.id = CHIP_ID;
  chip.style.cssText = 'display:inline-flex;flex:none;align-items:center;';
  const shadow = chip.attachShadow({ mode: 'open' });
  shadow.innerHTML = `<style>
    :host{--tone:var(--color-opac-gl-2,rgba(173,173,184,.35))}
    :host([data-tone="ok"]){--tone:var(--color-fill-success,#00f593)}
    :host([data-tone="bad"]){--tone:var(--color-fill-error,#ff4f4d)}
    :host([data-tone="warn"]){--tone:var(--color-fill-warn,#ffb31a)}
    :host([data-tone="info"]){--tone:var(--color-background-progress-status,#a970ff)}
    :host([data-tone="wait"]){--tone:#4f8ff7}
    :host([data-tone="unknown"]){--tone:rgba(173,173,184,.85)}
    :host([data-tone="unknown"]) .arc{stroke-linecap:butt}
    button{all:unset;position:relative;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;min-width:32px;
      padding:0 6px;border-radius:9000px;cursor:pointer;font:600 14px/1 var(--font-base,Inter,"Helvetica Neue",Helvetica,Arial,sans-serif);white-space:nowrap}
    button:hover,button[aria-expanded="true"]{background:var(--color-background-button-text-hover,rgba(83,83,95,.48))}
    button:focus-visible{outline:2px solid var(--color-background-progress-status,#a970ff);outline-offset:-2px}
    svg{flex:none;width:20px;height:20px;stroke-width:4.5}
    .track{stroke:var(--color-background-progress,rgba(83,83,95,.55))}
    .arc{stroke:var(--tone);stroke-linecap:round}
    text{fill:currentColor;stroke:none;font-weight:700;text-anchor:middle;dominant-baseline:central}
    .pct{display:none;font-size:11px}
    .pct.wide{font-size:9.5px}
    /* Earned drops waiting to be claimed: a purple count, inside the ring beside the label, or on
       the ring's corner when chat is narrow and the ring holds the percentage. Never the ring's colour. */
    .claim{display:none}
    .claim circle{fill:var(--color-background-button-primary-default,#9147ff);stroke:none}
    .claim text{fill:#fff;font-size:13px}
    :host([data-claims]:not([data-compact="true"])) .claim{display:inline}
    b{display:none;position:absolute;top:-1px;right:-3px;min-width:13px;height:13px;padding:0 2px;box-sizing:border-box;border-radius:7px;
      background:var(--color-background-button-primary-default,#9147ff);color:#fff;font:700 9px/13px var(--font-base,Inter,Arial,sans-serif);text-align:center;
      box-shadow:0 0 0 2px var(--color-background-base,#18181b)}
    :host([data-claims][data-compact="true"]) b{display:block}
    /* No room for the label: a bigger ring with the number inside, so the percentage always shows. */
    :host([data-compact="true"]) button{padding:0 1px}
    :host([data-compact="true"]) svg{width:30px;height:30px;stroke-width:3}
    :host([data-compact="true"]) .pct{display:block}
    :host([data-compact="true"]) span{display:none}
    :host([data-tone="bad"]) span{color:var(--color-text-error,#ff8280)}
    :host([data-tone="warn"]) span{color:var(--color-fill-warn,#ffb31a)}
  </style><button type="button" aria-haspopup="dialog" aria-expanded="false">
    <svg viewBox="0 0 32 32" aria-hidden="true" fill="none">
      <circle class="track" cx="16" cy="16" r="13.5"/>
      <circle class="arc" cx="16" cy="16" r="13.5" transform="rotate(-90 16 16)"/>
      <text class="pct" x="16" y="16.5"></text>
      <g class="claim"><circle cx="16" cy="16" r="8"/><text x="16" y="16.5"></text></g>
    </svg><span></span><b></b></button>`;
  const button = shadow.querySelector('button');
  const arc = shadow.querySelector('.arc');
  const number = shadow.querySelector('.pct');
  const label = shadow.querySelector('span');
  const claimInRing = shadow.querySelector('.claim text');
  const claimBadge = shadow.querySelector('b');

  function paint() {
    const view = chipView(state, Date.now(), channelFromPath(location.pathname), prefs);
    chip.dataset.tone = view.tone;
    const fraction = view.pct == null ? 1 : view.pct / 100;
    // NOTE: unknown draws 12 dashes with butt caps, since round caps would close the gaps, seen 2026-11-20
    const dash = (RING_LENGTH / 24).toFixed(2);
    arc.setAttribute('stroke-dasharray', view.tone === 'unknown' ? `${dash} ${dash}` : `${(fraction * RING_LENGTH).toFixed(2)} ${RING_LENGTH.toFixed(2)}`);
    number.textContent = view.pct == null ? view.mark || '' : String(view.pct);
    number.classList.toggle('wide', view.pct === 100);
    label.textContent = view.text;
    const claims = view.claims || 0;
    if (claims) chip.dataset.claims = String(claims);
    else delete chip.dataset.claims;
    claimInRing.textContent = claimBadge.textContent = claims > 9 ? '9+' : String(claims);
    button.title = view.title;
    button.setAttribute('aria-label', `Drops Tracker: ${view.title}`);
    return view;
  }

  function closePanel(refocus) {
    if (!panelHost) return;
    panel?.destroy();
    panelHost.remove();
    panelHost = null;
    panel = null;
    button.setAttribute('aria-expanded', 'false');
    if (refocus) button.focus();
  }

  function placePanel() {
    if (!panelHost) return;
    const r = button.getBoundingClientRect();
    const bottom = Math.max(8, innerHeight - r.top + 8);
    panelHost.style.left = `${Math.max(8, Math.min(r.left, innerWidth - PANEL_WIDTH - 10))}px`;
    panelHost.style.bottom = `${bottom}px`;
    panelHost.style.maxHeight = `${innerHeight - bottom - 8}px`;
    panelHost.style.setProperty('--dt-avail', `${innerHeight - bottom - 8}px`);
  }

  function openPanel(createPanel) {
    panelHost = document.createElement('div');
    panelHost.id = PANEL_ID;
    panelHost.setAttribute('role', 'dialog');
    panelHost.setAttribute('aria-label', 'Drops Tracker');
    panelHost.style.cssText = 'position:fixed;z-index:2147483646;visibility:hidden;overflow:hidden auto;scrollbar-width:none;'
      + 'border:1px solid var(--color-border-base,rgba(83,83,95,.48));border-radius:4px;'
      + 'box-shadow:var(--shadow-elevation-2,0 4px 8px rgba(0,0,0,.6),0 0 4px rgba(0,0,0,.4));';
    const root = panelHost.attachShadow({ mode: 'open' });
    if (createPanel) {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = chrome.runtime.getURL('panel.css');
      const reveal = () => { if (panelHost) panelHost.style.visibility = ''; };
      css.addEventListener('load', reveal);
      css.addEventListener('error', reveal);
      root.append(css);
      panel = createPanel(root, {
        reloadTab: (tabId) => chrome.runtime.sendMessage({ type: 'reloadTab', tabId }),
        onClose: () => closePanel(false),
        channelLogin: () => channelFromPath(location.pathname),
      });
      panel.render(state);
    } else {
      const note = document.createElement('p');
      note.id = 'panel-failed';
      note.style.cssText = 'width:280px;margin:0;padding:12px;background:var(--color-background-base,#18181b);color:var(--color-text-base,#efeff1);font:400 13px/1.4 var(--font-base,Inter,"Helvetica Neue",Helvetica,Arial,sans-serif);';
      note.textContent = 'The panel could not load, usually because Drops Tracker was just updated. Reload it on your browser\'s extensions page.';
      root.append(note);
      panelHost.style.visibility = '';
    }
    (document.fullscreenElement || document.body).append(panelHost);
    placePanel();
    button.setAttribute('aria-expanded', 'true');
    // NOTE: the panel is appended at the end of the page, so focus it or keyboard users tab through all of Twitch, seen 2026-11-09
    root.querySelector('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    chrome.runtime.sendMessage({ type: 'poll' }).catch(() => {});
  }

  const onPointer = (e) => {
    if (panelHost && !e.composedPath().includes(panelHost) && !e.composedPath().includes(chip)) closePanel(false);
  };
  const onKey = (e) => { if (e.key === 'Escape' && panelHost) closePanel(true); };
  button.addEventListener('click', async () => {
    if (panelHost) { closePanel(false); return; }
    const mod = await panelModule;
    if (!panelHost) openPanel(mod?.createPanel);
  });
  addEventListener('resize', placePanel);
  document.addEventListener('pointerdown', onPointer, true);
  document.addEventListener('keydown', onKey, true);

  function attach() {
    const row = document.querySelector(ROW);
    if (!row) {
      if (chip.isConnected) chip.remove();
      closePanel(false);
      return;
    }
    // NOTE: re-checked every tick because the points can mount after the row and would strand the chip at the far left, seen 2026-11-09
    const points = row.querySelector(POINTS);
    const group = points && [...row.children].find((c) => c.contains(points));
    if (group ? chip.parentElement === group : row.contains(chip)) return;
    if (group) {
      chip.style.marginRight = '';
      group.append(chip);
    } else {
      chip.style.marginRight = 'auto';
      row.prepend(chip);
    }
    // WARNING: follow the chip, never close: the points mount about a second after the row (popout chat), seen 2026-11-09
    placePanel();
  }

  function fit(view) {
    const row = chip.parentElement?.closest(ROW);
    if (!row || !row.offsetWidth) return;
    // WARNING: left margins only, capped: margin-right:auto computes to all the free space and would pin the chip to the ring alone, seen 2026-11-07
    const used = [...row.children].reduce((sum, c) => (
      sum + c.offsetWidth + Math.min(16, parseFloat(getComputedStyle(c).marginLeft) || 0)
    ), 0);
    chip.dataset.compact = String(shouldCompact(row.offsetWidth, used, chip.offsetWidth, view.text));
  }

  // NOTE: once per reason and channel, so a page the poll never sees (tab 21 and up) asks once, not every second; background.js SOON_GAP_MS spaces them; bound: two logins, seen 2026-11-22
  let askedNew = null;
  let askedShown = null;
  const onVisibility = () => { if (document.hidden) askedShown = null; };
  document.addEventListener('visibilitychange', onVisibility);
  function askIfNeeded() {
    const login = channelFromPath(location.pathname);
    const why = checkNeeded(state, login, document.visibilityState === 'visible');
    if (why === 'new' && askedNew !== login) askedNew = login;
    else if (why === 'shown' && askedShown !== login) askedShown = login;
    else return;
    chrome.runtime.sendMessage({ type: 'poll', soon: true }).catch(() => {});
  }

  function tick() {
    if (!chrome.runtime?.id) { stop(); return; }
    try {
      askIfNeeded();
      attach();
      fit(paint());
      panel?.render(state);
    } catch {
    }
  }

  const timer = setInterval(tick, 1000);
  const onStorage = (changes) => {
    if (changes.settings) prefs = normalize(changes.settings.newValue);
    if (changes.state) state = changes.state.newValue;
    if (changes.state || changes.settings) tick();
  };
  chrome.storage.onChanged.addListener(onStorage);

  function stop() {
    clearInterval(timer);
    removeEventListener('resize', placePanel);
    document.removeEventListener('pointerdown', onPointer, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('visibilitychange', onVisibility);
    if (chrome.runtime?.id) chrome.storage.onChanged.removeListener(onStorage);
    closePanel(false);
    chip.remove();
    window.__dropsTrackerStop = null;
  }
  window.__dropsTrackerStop = stop;

  const saved = await chrome.storage.local.get(['state', 'settings']);
  state = saved.state;
  prefs = normalize(saved.settings);
  tick();
  if (!state?.lastPollAt || Date.now() - state.lastPollAt > STALE_POLL_MS) {
    chrome.runtime.sendMessage({ type: 'poll' }).catch(() => {});
  }
})();
