import { chromium } from 'playwright-core';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { loadFixture } from './fixtures.mjs';
import { parseSeenBadges } from '../extension/lib/twitch.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ext = join(root, 'extension');
const out = join(root, 'scripts', 'e2e-out');
mkdirSync(out, { recursive: true });
const fx = loadFixture(root, 'gql-2026-11-06.json');
const BROWSER = process.env.E2E_BROWSER || 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
const profile = mkdtempSync(join(tmpdir(), 'drops-e2e-'));
const step = (msg) => console.log(`ok - ${msg}`);
// NOTE: an async predicate in waitForFunction passes at once, see CONTRIBUTING.md "An e2e wait that passes at once"; seen 2026-11-19
async function until(page, fn, arg, { timeout = 30000, every = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    if (await page.evaluate(fn, arg)) return;
    if (Date.now() > end) throw new Error(`until: still false after ${timeout}ms: ${String(fn).slice(0, 120)}`);
    await new Promise((resolve) => { setTimeout(resolve, every); });
  }
}

const FAKE_CHANNEL = `<!doctype html><title>fake</title><video id="v" muted autoplay width="640" height="360"></video><script>
  const c = document.createElement('canvas'); c.width = 64; c.height = 36;
  const g = c.getContext('2d'); let n = 0;
  setInterval(() => { g.fillStyle = n++ % 2 ? '#000' : '#fff'; g.fillRect(0, 0, 64, 36); }, 100);
  const v = document.getElementById('v'); v.srcObject = c.captureStream(10); v.play();
</script>
<div id="wrap" style="position:fixed;bottom:0;left:0;width:400px;background:#18181b;padding:8px 0"><div id="row-holder"></div></div>
<template id="row-template">
  <!-- Same hierarchy and layout rules as Twitch's real row, measured 2026-11-06. -->
  <div data-test-selector="chat-input-buttons-container" style="display:flex;flex-flow:row wrap-reverse;justify-content:flex-end;align-items:center">
    <div class="left" style="display:flex;align-items:center;flex:none;margin-right:auto">
      <div style="width:141px;height:32px"><div><div data-test-selector="community-points-summary" style="width:141px;height:32px;background:#333"></div></div></div>
      <div style="width:32px;height:32px;background:#444"></div>
    </div>
    <div class="settings" style="width:48px;height:32px;background:#444;flex:none"></div>
    <div class="send" style="width:60px;height:32px;background:#9147ff;flex:none;margin-left:4px"></div>
  </div>
</template>
<script>
  function buildRow() { document.getElementById('row-holder').replaceChildren(document.getElementById('row-template').content.cloneNode(true)); }
  buildRow();
</script>`;

// NOTE: the page reads the answer straight away, so the hook must get its copy before the body is used up; seen 2026-11-07
const FAKE_CAMPAIGNS = `<!doctype html><title>campaigns</title><script>
  fetch('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify([{ operationName: 'SideNav' }, { operationName: 'ViewerDropsDashboard', variables: { fetchRewardCampaigns: true } }]) })
    .then((r) => r.json())
    .then((j) => { document.title = 'read:' + j.length; });
</script>`;
const dashboard = loadFixture(root, 'dashboard-2026-11-06.json');
let dashboardMode = 'ok';
let campaignPageLoads = 0;

const ctx = await chromium.launchPersistentContext(profile, {
  executablePath: BROWSER,
  headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  viewport: { width: 400, height: 720 },
});

try {
  await ctx.route('https://www.twitch.tv/**', (r) => {
    const url = r.request().url();
    if (url.includes('/popout/')) return r.continue();
    if (url.includes('/drops/campaigns')) {
      campaignPageLoads++;
      return r.fulfill({ contentType: 'text/html', body: dashboardMode === 'silent' ? '<!doctype html><title>campaigns</title>' : FAKE_CAMPAIGNS });
    }
    return r.fulfill({ contentType: 'text/html', body: FAKE_CHANNEL });
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 20000 });
  const extId = new URL(sw.url()).host;
  step(`extension loaded in real browser (${extId})`);

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  const state = () => popup.evaluate(async () => (await chrome.storage.local.get('state')).state);
  const poll = () => popup.evaluate(() => chrome.runtime.sendMessage({ type: 'poll' }));
  const badgeText = () => popup.evaluate(() => chrome.action.getBadgeText({}));
  const shot = async (name) => {
    await popup.bringToFront();
    await popup.waitForTimeout(1200);
    await popup.screenshot({ path: join(out, `${name}.png`), fullPage: true });
  };

  let s = await poll();
  assert.equal(s.verdict.code, 'signed_out');
  assert.equal(await badgeText(), 'OFF');
  await shot('1-signed-out');
  step('no cookie: signed out, without calling Twitch');

  await popup.click('#tab-settings');
  assert.equal(await popup.isChecked('#auto-refresh'), true, 'Auto-refresh is on by default');
  assert.equal(await popup.isChecked('#auto-reload'), true, 'Auto-reload is on by default');
  assert.equal(await popup.isChecked('#claim-reminders'), true, 'Claim reminders are on by default');
  assert.equal(await popup.isChecked('#badge-alerts'), false, 'Badge alerts are off by default');
  assert.equal(await popup.isChecked('#dev-mode'), false, 'Developer mode is off by default');
  assert.equal(await popup.isVisible('#log-section'), false, 'debug tools stay hidden until Developer mode');
  await popup.focus('#tab-settings');
  await popup.keyboard.press('ArrowLeft');
  assert.equal(await popup.evaluate(() => document.activeElement.id), 'tab-badges');
  assert.equal(await popup.isVisible('#view-badges'), true);
  await popup.keyboard.press('ArrowRight');
  assert.deepEqual(await popup.evaluate(() => [...document.querySelectorAll('[role=tab]')].map((t) => t.tabIndex)), [-1, -1, -1, 0]);
  await shot('0-settings-default');
  await popup.click('.toggle:has(#dev-mode)');
  assert.equal(await popup.isVisible('#log-section'), true);
  assert.equal(await popup.isVisible('#debug-status'), true);
  assert.deepEqual(await popup.evaluate(async () => (await chrome.storage.local.get('settings')).settings),
    { autoRefresh: true, autoRefreshMinutes: 5, autoReload: true, devMode: true, claimReminders: true, badgeAlerts: false });
  assert.match(await popup.textContent('#badge-alerts-hint'), /badge no open channel lists/);
  const savedBadgeAlerts = async (want) => {
    for (let i = 0; i < 20; i++) {
      if ((await popup.evaluate(async () => (await chrome.storage.local.get('settings')).settings?.badgeAlerts)) === want) return;
      await popup.waitForTimeout(100);
    }
    throw new Error(`badgeAlerts never saved as ${want}`);
  };
  await popup.click('.toggle:has(#badge-alerts)');
  await savedBadgeAlerts(true);
  assert.equal(await popup.isChecked('#badge-alerts'), true);
  await popup.click('.toggle:has(#badge-alerts)');
  await savedBadgeAlerts(false);
  // NOTE: from here both helpers are switched off so the steps below control when they act; seen 2026-11-09
  await popup.evaluate(() => chrome.storage.local.set({ settings: { autoRefresh: false, autoRefreshMinutes: 5, autoReload: false, devMode: true, claimReminders: true } }));
  await popup.waitForFunction(() => !document.getElementById('auto-reload').checked);
  await popup.click('#tab-mine');
  step('Settings tab: Auto-refresh and Auto-reload on by default; Developer mode shows the debug tools');

  const anon = await sw.evaluate(async () => {
    const r = await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Content-Type': 'text/plain' },
      body: JSON.stringify([{ operationName: 'VideoPlayerStreamInfoOverlayChannel', variables: { channel: 'twitch' }, extensions: { persistedQuery: { version: 1, sha256Hash: '198492e0857f6aedead9665c81c5a06d67b25b58034649687124083ff288597d' } } }]),
    });
    const j = await r.json();
    return { status: r.status, login: j[0]?.data?.user?.login };
  });
  assert.equal(anon.status, 200);
  assert.equal(anon.login, 'twitch');
  step('real GQL call from the service worker passes CORS and returns data');

  await sw.evaluate(() => chrome.cookies.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: 'e2einvalidtoken0000000000000000', domain: '.twitch.tv', secure: true }));
  s = await poll();
  assert.equal(s.verdict.code, 'signed_out', `real Twitch with a bad token gave ${JSON.stringify(s.verdict)}`);
  step(`real Twitch rejects a bad token and it reads as signed out ("${s.verdict.message}")`);

  await sw.evaluate((fixtures) => {
    self.__minutes = 195;
    self.__offset = 0;
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + self.__offset;
    self.fetch = async (_url, init) => {
      const ops = JSON.parse(init.body);
      if (Array.isArray(ops) && ops[0]?.query?.includes('GameLive')) {
        self.__gameLiveCalls = (self.__gameLiveCalls ?? 0) + 1;
        if (self.__gameLiveGate) await self.__gameLiveGate;
        return new Response(JSON.stringify(ops.map(() => ({ data: { game: null } }))), { status: 200 });
      }
      const answer = ops.map((o) => {
        const v = o.variables;
        switch (o.operationName) {
          case 'Inventory': {
            const campaigns = structuredClone(fixtures.campaigns);
            campaigns[1].timeBasedDrops[0].self.currentMinutesWatched = self.__minutes;
            if (self.__art) campaigns[1].timeBasedDrops[0].benefitEdges[0].benefit.imageAssetURL = self.__art;
            // NOTE: the pinned hash does not return earnedDropRewards; seen 2026-11-29
            return { data: { currentUser: { inventory: { dropCampaignsInProgress: campaigns, gameEventDrops: [fixtures.rewardSample] } } } };
          }
          case 'BadgeCollectionEarnedRewards':
            // NOTE: a sub badge earned (Horde) whose sitewide row the Sub badges step below must leave out; seen 2026-11-29
            self.__earnedAsks = (self.__earnedAsks ?? 0) + 1;
            return { data: { currentUser: { id: '0', inventory: { earnedDropRewards: { edges: [{ node: { id: 'e2e-horde-r', campaign: { id: 'e2e-horde', __typename: 'DropsCampaign' }, item: { id: 'e2e-horde-r', name: 'Horde Badge', thumbnailURL: 'https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/e2e.png', pool: null, __typename: 'DropsReward' }, __typename: 'EarnedDropReward' } }], __typename: 'EarnedDropRewardConnection' }, __typename: 'Inventory' }, __typename: 'User' } } };
          case 'VideoPlayerStreamInfoOverlayChannel':
            return { data: { user: v.channel === 'bravo' ? fixtures.channelBravo : fixtures.channelAlpha } };
          case 'DropsHighlightService_AvailableDrops':
            return { data: { channel: v.channelID === '10000001' && !self.__noCampaigns ? fixtures.availableEligible : fixtures.availableNone } };
          case 'ChannelDropsCampaigns':
            return { data: { channelDropCampaigns: [] } };
          default:
            return { data: { currentUser: { dropCurrentSession: v.channelID === '10000001' ? fixtures.sessionCredited : fixtures.sessionUnrelatedChannelId } } };
        }
      });
      return new Response(JSON.stringify(self.__transform ? self.__transform(answer, ops) : answer), { status: 200 });
    };
  }, fx);
  await popup.evaluate(() => {
    window.__offset = 0;
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + window.__offset;
  });
  const advance = async (minutes, added = 0) => {
    await sw.evaluate(([m, a]) => { self.__offset += m * 60000; self.__minutes += a; }, [minutes, added]);
    await popup.evaluate((m) => { window.__offset += m * 60000; }, minutes);
  };

  const alpha = await ctx.newPage();
  await alpha.goto('https://www.twitch.tv/alphatv');
  const bravo = await ctx.newPage();
  await bravo.goto('https://www.twitch.tv/bravo');
  await alpha.waitForFunction(() => document.querySelector('video').currentTime > 0.3);
  await bravo.waitForFunction(() => document.querySelector('video').currentTime > 0.3);

  s = await poll();
  assert.equal(s.verdict.code, 'waiting');
  assert.equal(s.streams.length, 2);
  assert.equal(s.streams.every((t) => t.playerState === 'playing'), true);
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Checking');
  assert.match(await popup.textContent('#verdict-detail'), /^Waiting for the (first|next) minute to land\. Twitch adds one about every minute\.$/);
  await popup.waitForFunction(() => /^(\d+m )?\d+s$/.test(document.querySelector('#verdict-age').textContent));
  assert.doesNotMatch(await popup.getAttribute('#timeline', 'data-cells') ?? '', /miss/);
  assert.equal(await popup.isVisible('#rate'), false);
  await shot('1b-checking');
  step('injection reads real video state from both tabs; first poll says Checking');

  const tabLogins = () => popup.evaluate(async () => ((await chrome.storage.local.get('state')).state.streams || []).map((t) => t.login));
  // NOTE: the minute's alarm is cleared so only the page's own request can trigger a check; seen 2026-11-22
  await sw.evaluate(() => chrome.alarms.clear('poll'));
  // NOTE: the page asks for a check itself, within the worker's 10-second spacing; seen 2026-11-22
  await bravo.evaluate(() => history.pushState({}, '', '/charlie'));
  await until(popup, async () => ((await chrome.storage.local.get('state')).state.streams || []).some((t) => t.login === 'charlie'), undefined, { timeout: 25000 });
  await bravo.evaluate(() => history.pushState({}, '', '/bravo'));
  await until(popup, async () => {
    const logins = ((await chrome.storage.local.get('state')).state.streams || []).map((t) => t.login);
    return logins.includes('bravo') && !logins.includes('charlie');
  }, undefined, { timeout: 25000 });
  assert.deepEqual((await tabLogins()).sort(), ['alphatv', 'bravo']);
  const fresh = await ctx.newPage();
  await fresh.goto('https://www.twitch.tv/delta');
  await until(popup, async () => ((await chrome.storage.local.get('state')).state.streams || []).some((t) => t.login === 'delta'), undefined, { timeout: 25000 });
  await fresh.close();
  await sw.evaluate(() => chrome.alarms.create('poll', { periodInMinutes: 1 }));
  step('a channel changed inside Twitch\'s page, or opened fresh, is checked within seconds, without waiting for the minute');

  await advance(1, 1);
  await alpha.waitForTimeout(600);
  s = await poll();
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.channel, 'AlphaTV');
  assert.equal(await badgeText(), '81%');
  const byLogin = Object.fromEntries(s.streams.map((t) => [t.login, t]));
  assert.equal(byLogin.alphatv.credited, true);
  assert.equal(byLogin.bravo.channelState, 'no_drops');
  for (const added of [1, 1, 1, 0, 2]) { await advance(1, added); await alpha.waitForTimeout(150); await poll(); }
  const lastCells = await popup.waitForFunction(() => {
    const cells = (document.getElementById('timeline').dataset.cells || '').split(',').slice(-2);
    return cells.length === 2 && cells.every(Boolean) && cells;
  }).then((h) => h.jsonValue());
  assert.deepEqual(lastCells, ['gain', 'gain'], 'a minute credited late must not be drawn as lost');
  // NOTE: as grid columns on fractional pixels, squares were 9 or 10 px wide with 2 or 3 px gaps at 125% display scaling; seen 2026-11-09
  const cdp = await ctx.newCDPSession(popup);
  const view = await popup.evaluate(() => ({ w: innerWidth, h: innerHeight }));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: view.w, height: view.h, deviceScaleFactor: 1.25, mobile: false });
  await popup.waitForTimeout(1500);
  const strip = await popup.evaluate(() => {
    const canvas = document.querySelector('#timeline canvas');
    const dpr = devicePixelRatio;
    const row = canvas.getContext('2d').getImageData(0, canvas.height >> 1, canvas.width, 1).data;
    const runs = [];
    for (let x = 0; x < canvas.width; x++) {
      const on = row[x * 4 + 3] > 0;
      if (runs.length && runs[runs.length - 1].on === on) runs[runs.length - 1].n++;
      else runs.push({ on, n: 1 });
    }
    const inner = runs.slice(runs[0].on ? 0 : 1, runs[runs.length - 1].on ? runs.length : -1);
    return {
      dpr,
      oneToOne: canvas.width === Math.round(parseFloat(canvas.style.width) * dpr) && Math.abs(canvas.getBoundingClientRect().width * dpr - canvas.width) < 0.5,
      squares: inner.filter((r) => r.on).length,
      widths: [...new Set(inner.filter((r) => r.on).map((r) => r.n))],
      gaps: [...new Set(inner.filter((r) => !r.on).map((r) => r.n))],
    };
  });
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  await cdp.detach();
  assert.equal(strip.dpr, 1.25);
  assert.equal(strip.oneToOne, true, `strip canvas is rescaled on screen: ${JSON.stringify(strip)}`);
  assert.equal(strip.squares, 30, JSON.stringify(strip));
  assert.ok(Math.max(...strip.widths) - Math.min(...strip.widths) <= 1, `squares differ in width on screen: ${JSON.stringify(strip)}`);
  assert.equal(strip.gaps.length, 1, `gaps differ on screen: ${JSON.stringify(strip)}`);
  await shot('2-earning');
  const size = await popup.evaluate(() => { const p = document.querySelector('.panel'); return { w: p.offsetWidth, h: p.offsetHeight }; });
  assert.equal(size.w, 326, 'same width as Twitch\'s own panel');
  console.log(`   toolbar panel is ${size.w}x${size.h}px`);
  step('minutes rising: Earning, badge 81%, AlphaTV credited, Bravo labelled as no drops, late minute drawn as counted, strip gaps even at 125%');

  const chip = (page) => page.evaluate(() => {
    const host = document.getElementById('drops-tracker-chip');
    if (!host) return null;
    const label = host.shadowRoot.querySelector('span');
    return { tone: host.dataset.tone, text: label.textContent, labelShown: getComputedStyle(label).display !== 'none', title: host.shadowRoot.querySelector('button').title, inGroup: !!host.closest('.left') };
  });
  const rowHeight = (page) => page.evaluate(() => document.querySelector('[data-test-selector="chat-input-buttons-container"]').offsetHeight);
  await alpha.bringToFront();
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip')?.dataset.tone === 'ok');
  let c = await chip(alpha);
  assert.equal(c.text, '83%');
  assert.equal(c.inGroup, true);
  assert.match(c.title, /Earning on AlphaTV/);
  assert.equal(await rowHeight(alpha), 32, 'chip must not wrap the row');
  await alpha.screenshot({ path: join(out, '8-chip-earning.png') });
  step('chip sits beside the points, reads 83% in green, row stays one line');

  await alpha.evaluate(() => buildRow());
  await alpha.waitForFunction(() => document.querySelector('[data-test-selector="chat-input-buttons-container"] #drops-tracker-chip'));
  step('chip re-attaches after Twitch rebuilds the row');

  await alpha.evaluate(() => {
    buildRow();
    window.__points = document.querySelector('[data-test-selector="community-points-summary"]');
    window.__pointsParent = window.__points.parentElement;
    window.__points.remove();
  });
  await alpha.waitForFunction(() => {
    const host = document.getElementById('drops-tracker-chip');
    return host?.parentElement?.matches('[data-test-selector="chat-input-buttons-container"]');
  });
  await alpha.evaluate(() => window.__pointsParent.append(window.__points));
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip')?.closest('.left'));
  assert.equal(await alpha.evaluate(() => document.getElementById('drops-tracker-chip').style.marginRight), '');
  step('chip moves beside the points when they mount late');

  await alpha.evaluate(() => { document.getElementById('wrap').style.width = '320px'; });
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.compact === 'true');
  assert.equal(await rowHeight(alpha), 32, 'compact chip must not wrap the row');
  c = await chip(alpha);
  assert.equal(c.labelShown, false);
  const inRing = await alpha.evaluate(() => {
    const host = document.getElementById('drops-tracker-chip');
    const t = host.shadowRoot.querySelector('.pct');
    const r = t.getBoundingClientRect();
    const ring = host.shadowRoot.querySelector('svg').getBoundingClientRect();
    return { text: t.textContent, shown: getComputedStyle(t).display !== 'none', fits: r.width < ring.width - 6, width: host.offsetWidth, ring: ring.width };
  });
  assert.equal(inRing.text, '83');
  assert.equal(inRing.shown, true);
  assert.equal(inRing.fits, true, JSON.stringify(inRing));
  assert.equal(inRing.width, 32, 'same width as the icon buttons beside it');
  await alpha.screenshot({ path: join(out, '12-ring-with-number.png'), clip: { x: 0, y: 672, width: 340, height: 48 } });
  await alpha.evaluate(() => { document.getElementById('wrap').style.width = '400px'; });
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.compact === 'false');
  assert.equal(await rowHeight(alpha), 32);
  step(`320px chat column: ${inRing.text} shown inside the ring on one line; label returns when wider`);

  await popup.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    await chrome.storage.local.set({ state: { ...state, unclaimed: [{ id: 'e2e-claim', name: 'Pouch', campaign: 'C', campaignActive: true }] } });
  });
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.claims === '1');
  const claimLook = () => alpha.evaluate(() => {
    const host = document.getElementById('drops-tracker-chip');
    const root = host.shadowRoot;
    const g = root.querySelector('.claim');
    const b = root.querySelector('b');
    const ring = root.querySelector('svg').getBoundingClientRect();
    const dot = g.getBoundingClientRect();
    return {
      tone: host.dataset.tone, label: root.querySelector('span').textContent,
      inRing: getComputedStyle(g).display !== 'none' ? root.querySelector('.claim text').textContent : null,
      inside: dot.left >= ring.left && dot.right <= ring.right && dot.top >= ring.top && dot.bottom <= ring.bottom,
      badge: getComputedStyle(b).display !== 'none' ? b.textContent : null,
      fill: getComputedStyle(root.querySelector('.claim circle')).fill,
    };
  });
  let look = await claimLook();
  assert.deepEqual([look.tone, look.label, look.inRing, look.badge], ['ok', '83%', '1', null], JSON.stringify(look));
  assert.equal(look.inside, true, 'the count sits inside the ring');
  assert.equal(look.fill, 'rgb(145, 71, 255)', 'Twitch purple');
  await alpha.screenshot({ path: join(out, '12b-claim-wide.png'), clip: { x: 0, y: 672, width: 400, height: 48 } });
  await alpha.evaluate(() => { document.getElementById('wrap').style.width = '320px'; });
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.compact === 'true');
  look = await claimLook();
  assert.deepEqual([look.tone, look.inRing, look.badge], ['ok', null, '1'], JSON.stringify(look));
  assert.equal(await rowHeight(alpha), 32, 'the badge must not wrap the row');
  await alpha.screenshot({ path: join(out, '12c-claim-narrow.png'), clip: { x: 0, y: 672, width: 340, height: 48 } });
  const setReminders = (on) => popup.evaluate(async (v) => {
    const { settings } = await chrome.storage.local.get('settings');
    await chrome.storage.local.set({ settings: { ...settings, claimReminders: v } });
  }, on);
  await setReminders(false);
  await alpha.waitForFunction(() => !('claims' in document.getElementById('drops-tracker-chip').dataset));
  assert.equal(await popup.isVisible('#unclaimed-section'), false, 'the Ready to claim row hides too');
  await setReminders(true);
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.claims === '1');
  await alpha.evaluate(() => { document.getElementById('wrap').style.width = '400px'; });
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.compact === 'false');
  s = await poll();
  await alpha.waitForFunction((n) => (document.getElementById('drops-tracker-chip').dataset.claims ?? '0') === String(n), s.unclaimed.length);
  step('claim waiting: ring stays green, purple count inside the ring when wide and on its corner when narrow; Settings can hide it');

  await alpha.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await alpha.waitForSelector('#drops-tracker-panel .panel');
  assert.match(await alpha.textContent('#drops-tracker-panel #verdict-title'), /Earning on AlphaTV/);
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-panel').style.visibility === '');
  const panel = await alpha.evaluate(() => {
    const host = document.getElementById('drops-tracker-panel');
    const r = host.getBoundingClientRect();
    const b = document.getElementById('drops-tracker-chip').getBoundingClientRect();
    const inner = host.shadowRoot.querySelector('.panel');
    const cs = getComputedStyle(inner);
    return {
      w: r.width, h: r.height, gap: b.top - r.bottom, left: r.left,
      extraY: host.scrollHeight - host.clientHeight, extraX: host.scrollWidth - host.clientWidth,
      iframes: host.shadowRoot.querySelectorAll('iframe').length,
      bg: cs.backgroundColor, width: inner.offsetWidth,
      close: !host.shadowRoot.getElementById('panel-close').hidden,
    };
  });
  assert.ok(panel.gap >= 0 && panel.left >= 0, JSON.stringify(panel));
  assert.equal(panel.iframes, 0);
  assert.deepEqual([panel.extraY, panel.extraX], [0, 0], 'panel must not scroll in either direction');
  assert.equal(panel.width, 326);
  assert.equal(panel.bg, 'rgb(24, 24, 27)');
  assert.equal(panel.close, true);
  await alpha.screenshot({ path: join(out, '9-chip-panel.png') });
  const same = await alpha.evaluate(async () => {
    const root = document.getElementById('drops-tracker-panel').shadowRoot;
    const before = root.querySelector('#streams button');
    await new Promise((r) => setTimeout(r, 2200));
    return before === root.querySelector('#streams button');
  });
  assert.equal(same, true, 'stream rows must not be rebuilt when nothing changed');
  await alpha.mouse.click(5, 5);
  await alpha.waitForFunction(() => !document.getElementById('drops-tracker-panel'));
  step(`click opens the panel above the chip (${Math.round(panel.w)}x${Math.round(panel.h)}px); click outside closes it`);

  const real = await ctx.newPage();
  await real.goto('https://www.twitch.tv/popout/twitch/chat', { waitUntil: 'domcontentloaded' });
  const realRow = await real.waitForSelector('[data-test-selector="chat-input-buttons-container"]', { timeout: 25000 }).catch(() => null);
  assert.ok(realRow, 'selector no longer matches Twitch: the chat row hook has changed');
  await real.waitForFunction(() => document.getElementById('drops-tracker-chip'), { timeout: 5000 });
  assert.equal(await real.evaluate(() => document.querySelectorAll('video').length), 0, 'this page must not play a stream');
  await real.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await real.waitForSelector('#drops-tracker-panel .panel').catch(async (err) => {
    // NOTE: this has timed out now and then on real Twitch only, so say what state it was left in; seen 2026-11-07
    const seen = await real.evaluate(() => {
      const host = document.getElementById('drops-tracker-panel');
      const link = host?.shadowRoot?.querySelector('link');
      const r = host?.shadowRoot?.querySelector('.panel')?.getBoundingClientRect();
      return {
        hostVisibility: host?.style.visibility,
        sheetLoaded: !!link?.sheet,
        linkConnected: link?.isConnected,
        rect: r ? [r.width, r.height] : null,
        pageVisibility: document.visibilityState,
        timing: performance.getEntriesByType('resource').filter((e) => e.name.includes('panel.css')).map((e) => e.duration),
      };
    });
    console.error('panel stayed hidden on real Twitch:', JSON.stringify(seen));
    throw err;
  });
  await real.waitForFunction(() => document.getElementById('drops-tracker-panel').style.visibility === '', null, { timeout: 8000 });
  const realStyle = await real.evaluate(() => {
    const p = document.getElementById('drops-tracker-panel').shadowRoot.querySelector('.panel');
    const cs = getComputedStyle(p);
    return { width: p.offsetWidth, font: cs.fontFamily, token: getComputedStyle(document.documentElement).getPropertyValue('--font-base').trim() };
  });
  assert.equal(realStyle.width, 326);
  assert.match(realStyle.font, /Inter/);
  assert.ok(realStyle.token, 'Twitch no longer exposes the design tokens this panel relies on');
  await real.screenshot({ path: join(out, '10-chip-on-real-twitch.png') });
  step(`on real twitch.tv: chip mounted, panel styled from Twitch's own tokens ("${await real.textContent('#drops-tracker-panel #verdict-title')}")`);
  await real.evaluate(() => localStorage.setItem('twilight.theme', '1'));
  await real.reload({ waitUntil: 'domcontentloaded' });
  await real.waitForSelector('[data-test-selector="chat-input-buttons-container"]', { timeout: 25000 });
  await sw.evaluate(() => chrome.cookies.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: 'e2einvalidtoken0000000000000000', domain: '.twitch.tv', secure: true }));
  await sw.evaluate(() => { self.__art = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 40 40%22%3E%3Crect width=%2240%22 height=%2240%22 rx=%224%22 fill=%22%235b3a9e%22/%3E%3C/svg%3E'; });
  for (let i = 0; i < 2; i++) { await advance(1, 1); s = await poll(); }
  assert.equal(s.verdict.code, 'earning', JSON.stringify(s.verdict));
  await real.waitForFunction(() => document.getElementById('drops-tracker-chip')?.dataset.tone === 'ok');
  await real.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await real.waitForFunction(() => document.getElementById('drops-tracker-panel')?.style.visibility === '');
  await real.bringToFront();
  await real.waitForTimeout(500);
  await real.screenshot({ path: join(out, '11-panel-on-real-twitch-dark.png') });
  await real.keyboard.press('Escape');
  await real.setViewportSize({ width: 300, height: 720 });
  await real.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.compact === 'true');
  const ringText = await real.evaluate(() => {
    const t = document.getElementById('drops-tracker-chip').shadowRoot.querySelector('.pct');
    return { text: t.textContent, fill: getComputedStyle(t).fill };
  });
  assert.ok(ringText.text, 'the percentage must show in the ring');
  assert.equal(ringText.fill, 'rgb(239, 239, 241)', 'number must use Twitch\'s text colour, not black');
  await real.screenshot({ path: join(out, '14-ring-on-real-twitch.png'), clip: { x: 0, y: 660, width: 300, height: 60 } });
  const realLearned = await real.evaluate(() => 0).then(() => popup.evaluate(async () => (await chrome.storage.local.get('hashes')).hashes?.learned ?? {}));
  console.log('   hashes learned from real twitch.tv traffic:', Object.keys(realLearned).join(', ') || '(none on this logged-out page)');
  await real.close();
  // NOTE: real Twitch clears the invalid auth cookie, so put it back for the faked steps below; seen 2026-11-07
  await sw.evaluate(() => chrome.cookies.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: 'e2einvalidtoken0000000000000000', domain: '.twitch.tv', secure: true }));
  await poll();

  // NOTE: one minute per poll like the real alarm; one jump of 5 would read as PC sleep and restart the clock; seen 2026-11-07
  for (let i = 0; i < 5; i++) { await advance(1); await alpha.waitForTimeout(150); s = await poll(); }
  // NOTE: Bravo playing too makes a second stream the named cause, with no Reload (measured 2026-11-09: one stopped credit until closed)
  assert.equal(s.verdict.code, 'stalled');
  assert.equal(s.verdict.cause, 'second_stream');
  assert.match(await popup.textContent('#verdict-detail'), /Bravo is also playing/);
  assert.equal(await popup.isHidden('#verdict-action'), true, 'no Reload button for a second-stream hang');
  step('hang with a second stream playing: names Bravo as the likely cause, offers no reload');
  await bravo.evaluate(() => document.querySelector('video').pause());
  s = await poll();
  assert.equal(s.verdict.code, 'stalled');
  assert.equal(s.verdict.cause, 'uncounted');
  assert.equal(await badgeText(), '!');
  await shot('3-stalled-uncounted');
  assert.match(await popup.textContent('#verdict-age'), /^[1-9]\d*m$/);
  assert.match(await popup.textContent('#streams'), /Last credited/);
  assert.doesNotMatch(await popup.textContent('#streams'), /Earning/);
  const bg = await popup.evaluate(() => getComputedStyle(document.body).backgroundColor);
  assert.equal(bg, 'rgb(24, 24, 27)');
  step('no minutes for 5 min: Not counting, red ! badge, dark UI, no false "earning" label');

  const pillText = (page) => page.evaluate(() => {
    const h = document.getElementById('drops-tracker-pill');
    return h && h.style.display !== 'none' ? h.shadowRoot.querySelector('span').textContent : null;
  });
  assert.match(await pillText(alpha), /^Drops not counting for [1-9]\d* min$/);
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip').dataset.tone === 'bad');
  assert.match((await chip(alpha)).text, /^Hung [1-9]\d*m$/);
  await alpha.bringToFront();
  await alpha.screenshot({ path: join(out, '6-on-page-pill.png') });
  const box = await alpha.evaluate(() => {
    const r = document.getElementById('drops-tracker-pill').getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  assert.ok(box.h <= 30 && box.w <= 260, `pill too big: ${JSON.stringify(box)}`);
  await alpha.evaluate(() => document.getElementById('drops-tracker-pill').shadowRoot.querySelector('button').click());
  await advance(1);
  s = await poll();
  assert.equal(await pillText(alpha), null, 'dismissed pill stays dismissed this episode');
  step(`pill shows on the stream tab at ${Math.round(box.w)}x${Math.round(box.h)}px and stays dismissed`);

  const reloaded = alpha.waitForEvent('load', { timeout: 10000 });
  await popup.bringToFront();
  await popup.click('#verdict-action');
  await reloaded;
  await advance(1, 1);
  await alpha.waitForFunction(() => document.querySelector('video').currentTime > 0.3);
  s = await poll();
  assert.equal(s.verdict.code, 'earning');
  assert.equal(await badgeText(), '85%');
  assert.equal(await pillText(bravo), null);
  step('Reload button reloads the AlphaTV tab; next minute clears the alarm and the pill');

  await sw.evaluate(() => { self.__noCampaigns = true; });
  for (let i = 0; i < 3; i++) { await advance(1); await alpha.waitForTimeout(150); s = await poll(); }
  assert.equal(s.verdict.lost, true, JSON.stringify(s.verdict));
  assert.equal(await badgeText(), '!');
  assert.equal(await pillText(alpha), 'Stopped earning Drops');
  await shot('7-stopped-earning');
  await sw.evaluate(() => { self.__noCampaigns = false; });
  await advance(1, 1);
  s = await poll();
  assert.equal(s.verdict.code, 'earning');
  assert.equal(await pillText(alpha), null);
  step('channel losing its drops mid-watch warns: amber ! badge and pill, cleared on recovery');

  await alpha.evaluate(() => { const v = document.querySelector('video'); v.srcObject = null; v.play().catch(() => {}); });
  await poll();
  for (let i = 0; i < 3; i++) { await advance(1); await alpha.waitForTimeout(150); s = await poll(); }
  assert.equal(s.verdict.cause, 'frozen', JSON.stringify(s.verdict));
  await shot('4-stalled-frozen');
  step('hung player detected and named');

  const dropsPage = await ctx.newPage();
  await dropsPage.goto('https://www.twitch.tv/drops/inventory');
  let dropsLoads = 0;
  let streamLoads = 0;
  dropsPage.on('load', () => { dropsLoads++; });
  alpha.on('load', () => { streamLoads++; });
  await popup.bringToFront();
  await popup.click('#tab-settings');
  assert.equal(await popup.isChecked('#auto-refresh'), false, 'off, as switched off at the start');
  assert.equal(await popup.isVisible('#auto-refresh-every'), false);
  for (let i = 0; i < 6; i++) { await advance(1); await poll(); }
  await dropsPage.waitForTimeout(800);
  assert.equal(dropsLoads, 0, 'off means never');
  await popup.click('.toggle');
  assert.equal(await popup.isChecked('#auto-refresh'), true);
  assert.equal(await popup.inputValue('#auto-refresh-minutes'), '5');
  await poll();
  for (let i = 0; i < 4; i++) { await advance(1); await poll(); }
  await dropsPage.waitForTimeout(800);
  assert.equal(dropsLoads, 0, 'not before the interval');
  await advance(1);
  await poll();
  await dropsPage.waitForTimeout(1200);
  assert.equal(dropsLoads, 1, 'reloads once at the interval');
  await popup.selectOption('#auto-refresh-minutes', '1');
  await advance(1);
  await poll();
  await dropsPage.waitForTimeout(1200);
  assert.equal(dropsLoads, 2, 'a new interval applies');
  assert.equal(streamLoads, 0, 'stream tabs must never be reloaded by this');
  await popup.screenshot({ path: join(out, '13-auto-refresh-on.png'), fullPage: true });
  const savedSettings = await popup.evaluate(async () => (await chrome.storage.local.get('settings')).settings);
  assert.deepEqual(savedSettings, { autoRefresh: true, autoRefreshMinutes: 1, autoReload: false, devMode: true, claimReminders: true, badgeAlerts: false });
  await popup.click('.toggle');
  await advance(2);
  await poll();
  await dropsPage.waitForTimeout(800);
  assert.equal(dropsLoads, 2, 'switching off stops it');
  await dropsPage.close();
  await popup.click('#tab-mine');
  step('auto-refresh: off when switched off, reloads the Drops page on the chosen interval, never a stream tab');

  // NOTE: bodies are the real ones captured; seen 2026-11-06
  const STALE = { errors: [{ message: 'PersistedQueryNotFound', extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' } }] };
  const earningNow = async () => { await advance(1, 1); return poll(); };

  // NOTE: the rewards field fails on about half of real calls and must change nothing; seen 2026-11-07
  await sw.evaluate(() => {
    self.__transform = (answer, ops) => answer.map((a, i) => {
      if (ops[i].operationName !== 'Inventory') return a;
      a.data.currentUser.inventory.gameEventDrops = null;
      return { ...a, errors: [{ message: 'service error', path: ['currentUser', 'inventory', 'gameEventDrops'] }] };
    });
  });
  s = await earningNow();
  assert.equal(s.verdict.code, 'earning', JSON.stringify(s.verdict));
  assert.notEqual(await badgeText(), '?');
  step('real partial error on rewards: still reads progress, stays Earning');

  await sw.evaluate((stale) => {
    self.__transform = (answer, ops) => answer.map((a, i) => (ops[i].operationName === 'DropsHighlightService_AvailableDrops' ? stale : a));
  }, STALE);
  s = await earningNow();
  assert.equal(s.verdict.code, 'earning');
  for (let i = 0; i < 4; i++) { await advance(1); s = await poll(); }
  assert.equal(s.verdict.limited, true, JSON.stringify(s.verdict));
  assert.notEqual(s.verdict.code, 'stalled', 'a blind spot must not be called a stall');
  assert.equal(await badgeText(), '?');
  // NOTE: a new tone name with no CSS rule silently falls back to the plain grey ring, so read the real computed style; seen 2026-11-20
  const blind = await alpha.evaluate(() => {
    const host = document.getElementById('drops-tracker-chip');
    const arc = host.shadowRoot.querySelector('.arc');
    return { tone: host.dataset.tone, dash: arc.getAttribute('stroke-dasharray'), cap: getComputedStyle(arc).strokeLinecap, mark: host.shadowRoot.querySelector('.pct').textContent };
  });
  assert.equal(blind.tone, 'unknown', JSON.stringify(blind));
  assert.equal(blind.cap, 'butt', 'round caps would close the dashes');
  assert.equal(new Set(blind.dash.split(' ')).size, 1, `a dash pattern, not a progress arc: ${blind.dash}`);
  assert.match(blind.mark, /^\d+$/, JSON.stringify(blind));
  await shot('15-cannot-check-streams');
  await sw.evaluate(() => { self.__transform = null; });
  s = await earningNow();
  assert.equal(s.verdict.code, 'earning');
  step('channel lookup retired: progress still read, says it cannot check rather than Hung; recovers');

  const NEW_HASH = 'c'.repeat(64);
  await alpha.evaluate(async (hash) => {
    await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Content-Type': 'text/plain' },
      body: JSON.stringify([{ operationName: 'Inventory', variables: {}, extensions: { persistedQuery: { version: 1, sha256Hash: hash } } }]),
    }).catch(() => {});
  }, NEW_HASH);
  await until(popup, async (hash) => (await chrome.storage.local.get('hashes')).hashes?.learned?.Inventory === hash, NEW_HASH, { timeout: 5000 });
  await sw.evaluate(([stale, hash]) => {
    self.__transform = (answer, ops) => answer.map((a, i) => (ops[i].operationName === 'Inventory' && ops[i].extensions.persistedQuery.sha256Hash !== hash ? stale : a));
  }, [STALE, NEW_HASH]);
  s = await earningNow();
  assert.equal(s.verdict.code, 'earning', `should self-repair: ${JSON.stringify(s.verdict)}`);
  const working = await popup.evaluate(async () => (await chrome.storage.local.get('hashes')).hashes.working.Inventory);
  assert.equal(working, NEW_HASH);
  step('every pinned Inventory hash retired: repaired itself from a hash Twitch\'s page used');

  await alpha.evaluate(async (hash) => {
    await fetch('https://gql.twitch.tv/gql', {
      method: 'POST',
      headers: { 'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko', 'Content-Type': 'text/plain' },
      body: JSON.stringify([{ operationName: 'E2eChannelBadgeDrops', variables: { channelID: '987654321', isLoggedIn: true }, extensions: { persistedQuery: { version: 1, sha256Hash: hash } } }]),
    }).catch(() => {});
  }, NEW_HASH);
  // NOTE: the log is written up to 5s later, by design; seen 2026-11-19
  let loggedOps = {};
  for (let i = 0; i < 30 && !loggedOps.E2eChannelBadgeDrops; i++) {
    await new Promise((r) => { setTimeout(r, 500); });
    loggedOps = (await popup.evaluate(async () => (await chrome.storage.local.get('pageOps')).pageOps)) ?? {};
  }
  assert.ok(loggedOps.E2eChannelBadgeDrops, `not logged; saw ${Object.keys(loggedOps).join(', ') || 'nothing'}`);
  assert.deepEqual(
    [loggedOps.E2eChannelBadgeDrops.hash, loggedOps.E2eChannelBadgeDrops.where, loggedOps.E2eChannelBadgeDrops.vars],
    [NEW_HASH, ['channel'], { channelID: 'string', isLoggedIn: true }],
  );
  assert.equal(JSON.stringify(loggedOps).includes('987654321'), false, 'no variable value is kept');
  step('operation logger: records what Twitch\'s page sends and from which kind of page, no values');

  await popup.evaluate(() => chrome.storage.local.remove('hashes'));
  await sw.evaluate((stale) => {
    self.__transform = (answer, ops) => answer.map((a, i) => (ops[i].operationName === 'Inventory' ? stale : a));
  }, STALE);
  s = await poll();
  assert.equal(s.verdict.code, 'api_changed', JSON.stringify(s.verdict));
  assert.equal(await badgeText(), '?');
  assert.equal(s.active.length, 1, 'last good data kept');
  assert.equal(await pillText(alpha), 'Drops not being tracked');
  await shot('16-cannot-track');
  step('all hashes dead: Cannot track, tells you how to repair it, warns at once, not Hung');

  await sw.evaluate(() => {
    self.__transform = (answer, ops) => answer.map((a, i) => {
      if (ops[i].operationName === 'Inventory') a.data.currentUser.inventory.dropCampaignsInProgress = [null];
      return a;
    });
  });
  s = await poll();
  assert.equal(s.verdict.code, 'error', JSON.stringify(s.verdict));
  assert.equal(await badgeText(), '?');
  await sw.evaluate(() => { self.__transform = null; });
  s = await earningNow();
  assert.equal(s.verdict.code, 'earning');
  step('malformed campaign data: shows an error, polling survives, recovers by itself');

  await popup.evaluate(() => chrome.storage.local.set({ state: { verdict: null, timeline: 'x', drops: 5 } }));
  s = await poll();
  assert.ok(s?.verdict?.code, 'poll must survive damaged state');
  s = await earningNow();
  assert.equal(s.verdict.code, 'earning');
  step('damaged saved state: polling survives');

  // NOTE: amber only when another tab can earn; with nothing else to earn it is done, in grey (2026-11-20)
  const doneMsg = 'loyalty badge is already earned, and nothing else open can earn right now.';
  await popup.evaluate(async (message) => {
    const { state } = await chrome.storage.local.get('state');
    await chrome.storage.local.set({ state: { ...state, verdict: { ...state.verdict, code: 'earning', wasted: { reason: 'earned', channel: 'AlphaTV', name: 'loyalty badge', opens: null, actionable: false, message } } } });
  }, doneMsg);
  await popup.waitForFunction(() => document.getElementById('verdict').dataset.tone === 'idle');
  assert.equal(await popup.textContent('#verdict-title'), 'Already earned on AlphaTV');
  assert.equal(await popup.textContent('#verdict-detail'), doneMsg);
  // NOTE: the hang steps left the credited tab's player frozen, which a row says first, so it plays here; seen 2026-11-23
  const doneRow = () => popup.$eval('#streams .row', (r) => ({ text: r.textContent, buttons: r.querySelectorAll('button').length }));
  const creditedDone = (message, opens) => popup.evaluate(async ([m, o]) => {
    const { state } = await chrome.storage.local.get('state');
    const streams = [{ ...state.streams[0], channelState: 'reward', playerState: 'playing', credited: true }, ...state.streams.slice(1)];
    await chrome.storage.local.set({ state: { ...state, streams, verdict: { ...state.verdict, code: 'earning', wasted: { reason: 'earned', channel: 'AlphaTV', name: 'loyalty badge', opens: o == null ? null : Date.now() + o, actionable: false, message: m } } } });
  }, [message, opens]);
  await creditedDone(doneMsg, null);
  await popup.waitForFunction(() => /Already earned/.test(document.querySelector('#streams .row').textContent));
  assert.equal((await doneRow()).buttons, 1, 'Reload stays on an already earned row');
  await popup.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    const streams = [{ ...state.streams[0], channelState: 'unstarted', playerState: 'playing', credited: false }, ...state.streams.slice(1)];
    await chrome.storage.local.set({ state: { ...state, streams, session: { ...state.session, login: streams[0].login }, rate: { watched: 30, counted: 30 }, verdict: { ...state.verdict, code: 'earning', wasted: { reason: 'earned', channel: 'AlphaTV', name: 'loyalty badge', opens: null, actionable: true, message: 'AlphaTV\'s loyalty badge is already earned, but Twitch is still crediting it, so these minutes do nothing. Bravo can earn Rivals: close or pause AlphaTV.' } } } });
  });
  await popup.waitForFunction(() => document.getElementById('timeline').dataset.wasted === 'true');
  assert.equal(await popup.textContent('#rate'), '30 of the last 30 watched minutes counted. The latest went to loyalty badge, already earned.');
  assert.match((await doneRow()).text, /Already earned/);
  await shot('13b-wasted-actionable');
  step('wasted on a tab with only a reached drop listed: its row, the strip and the rate line say so');
  await creditedDone('Day 3 Crate is earned for today. The next one opens at 9:21 PM.', 4 * 3600000);
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Done for today on AlphaTV');
  await popup.waitForFunction(() => /Done for today/.test(document.querySelector('#streams .row').textContent));
  assert.deepEqual([/Already earned/.test((await doneRow()).text), (await doneRow()).buttons], [false, 0]);
  await shot('13-done-for-today');
  const wastedMsg = "AlphaTV's loyalty badge is already earned, but Twitch is still crediting it, so these minutes do nothing. Bravo can earn Marvel Rivals: close or pause AlphaTV.";
  await popup.evaluate(async (message) => {
    const { state } = await chrome.storage.local.get('state');
    await chrome.storage.local.set({ state: { ...state, verdict: { ...state.verdict, code: 'earning', wasted: { reason: 'earned', channel: 'AlphaTV', name: 'loyalty badge', opens: null, actionable: true, message } } } });
  }, wastedMsg);
  await popup.waitForFunction(() => document.getElementById('verdict').dataset.tone === 'warn');
  assert.equal(await popup.textContent('#verdict-detail'), wastedMsg);
  assert.match(await popup.textContent('#verdict-title'), /^Earning/);
  s = await earningNow();
  await popup.waitForFunction(() => document.getElementById('verdict').dataset.tone === 'ok');
  step('minutes credited to an earned drop: amber, says which tab could earn instead; clears on the next minute that rises');

  // NOTE: a finished reward campaign is only told from the channel page's answer, else it reads cannot-be-told in grey (hooov/drops-tracker#17)
  const unprovenMsg = 'Cannot tell whether you have finished Pokémon Night Out Campaign on AlphaTV. The Drops panel in its chat shows your progress.';
  const rewardRow = (channelState, verdict) => popup.evaluate(async ([cs, v]) => {
    const { state } = await chrome.storage.local.get('state');
    const stream = { ...state.streams[0], login: 'alphatv', displayName: 'AlphaTV', channelState: cs, playerState: 'playing', credited: false, campaignIds: [] };
    await chrome.storage.local.set({ state: { ...state, active: [], unclaimed: [], session: null, lastPollAt: Date.now(), streams: [stream], verdict: v } });
  }, [channelState, verdict]);
  await rewardRow('reward_unproven', { code: 'idle', hasStreams: true, limited: true, badge: false, blocked: false, unstarted: false, unproven: true, message: unprovenMsg });
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Cannot tell if finished');
  assert.equal(await popup.textContent('#verdict-detail'), unprovenMsg);
  assert.equal(await popup.getAttribute('#verdict', 'data-tone'), 'idle');
  assert.match(await popup.textContent('#streams'), /Cannot tell if finished/);
  assert.doesNotMatch(await popup.textContent('body'), /account linked/);
  await shot('13-cannot-tell-if-finished');
  await rewardRow('finished', { code: 'idle', hasStreams: true });
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Not earning');
  assert.match(await popup.textContent('#streams'), /Campaign finished/);
  const rewardDoneMsg = 'You have earned every watch reward in GTAVI Launch Celebration.';
  await rewardRow('finished', { code: 'idle', hasStreams: true, rewardDone: true, message: rewardDoneMsg });
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Campaign finished');
  assert.equal(await popup.textContent('#verdict-detail'), rewardDoneMsg);
  assert.equal(await popup.getAttribute('#verdict', 'data-tone'), 'idle');
  assert.doesNotMatch(await popup.textContent('body'), /outside this browser|Not earning/);
  await shot('13-campaign-finished');
  const leftMsg = "AlphaTV's Sample Crate is probably earned: it left Twitch's in-progress list at 59 of 60 minutes, and Twitch can remove a finished drop before it shows the last minute. Your Drops inventory on Twitch shows whether you have it.";
  await popup.evaluate(async (message) => {
    const { state } = await chrome.storage.local.get('state');
    const stream = { ...state.streams[0], channelState: 'finished', leftDrop: { id: 'e2e-left', campaignId: 'e2e-campaign', name: 'Sample Crate', minutes: 59, required: 60 } };
    await chrome.storage.local.set({ state: { ...state, streams: [stream], verdict: { code: 'idle', hasStreams: true, dropLeft: true, message } } });
  }, leftMsg);
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Drop likely earned');
  assert.equal(await popup.textContent('#verdict-detail'), `${leftMsg} Open inventory`);
  assert.equal(await popup.$eval('#verdict-detail a', (a) => a.href), 'https://www.twitch.tv/drops/inventory');
  assert.match(await popup.textContent('#streams'), /Drop likely earned/);
  assert.doesNotMatch(await popup.textContent('#streams'), /Campaign finished/);
  const leftCard = await popup.$eval('#drops .card', (c) => ({ text: c.textContent, fill: c.querySelector('.bar i')?.style.width, minutes: c.querySelectorAll('.bar-min').length }));
  assert.match(leftCard.text, /Sample Crate.*Probably earned\. Left Twitch's list at 59\/60/);
  assert.deepEqual([leftCard.fill, leftCard.minutes], ['100%', 0], 'a full bar, with no "59/60" beside it');
  await shot('13-drop-likely-earned');
  await popup.evaluate(() => { document.querySelector('#verdict-detail a').dataset.kept = '1'; });
  await popup.waitForTimeout(1500);
  assert.equal(await popup.$eval('#verdict-detail a', (a) => a.dataset.kept), '1');
  s = await earningNow();
  await popup.waitForFunction(() => !document.querySelector('#verdict-detail a'));
  await popup.waitForFunction(() => document.getElementById('verdict').dataset.tone === 'ok');
  step('finished reward campaign: "Campaign finished", or "Cannot tell if finished" in grey without the page\'s answer');
  step('drop likely earned: said result first, row in the same words, card kept, inventory linked');

  await popup.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    await chrome.storage.local.set({ state: { ...state, lastPollAt: Date.now() - 10 * 60000 } });
  });
  await popup.waitForFunction(() => document.querySelector('#verdict-title').textContent === 'Cannot read Twitch');
  assert.match(await popup.textContent('#verdict-detail'), /has not updated for 10 min/);
  s = await poll();
  assert.equal(await popup.textContent('#verdict-title').then((t) => t.startsWith('Earning') || t === 'Checking'), true);
  step('stopped polling: the panel stops saying Earning and says so; clears on the next poll');

  const badgeFx = loadFixture(root, 'badge-2026-11-06.json');
  await sw.evaluate((b) => {
    self.__badgeMinutes = 3;
    self.__transform = (answer, ops) => answer.map((a, i) => {
      switch (ops[i].operationName) {
        case 'Inventory': a.data.currentUser.inventory.dropCampaignsInProgress = []; return a;
        case 'DropsHighlightService_AvailableDrops': return { data: { channel: ops[i].variables.channelID === '10000001' ? b.mixed : { viewerDropCampaigns: null } } };
        case 'DropCurrentSessionContext': return { data: { currentUser: { dropCurrentSession: ops[i].variables.channelID === '10000001' ? { ...b.mixedSession, channel: { displayName: 'AlphaTV', id: '10000001', name: 'alphatv' }, currentMinutesWatched: self.__badgeMinutes } : b.zeroedSession } } };
        default: return a;
      }
    });
  }, badgeFx);
  for (let i = 0; i < 6; i++) { await advance(1); s = await poll(); }
  const badgeRow = s.streams.find((t) => t.login === 'alphatv');
  assert.equal(badgeRow.channelState, 'eligible', JSON.stringify(s.streams));
  assert.notEqual(s.verdict.limited, true, 'a timer badge must not read as Drops ?');
  assert.equal(s.verdict.code, 'stalled', JSON.stringify(s.verdict));
  assert.equal(await badgeText(), '!');
  assert.match(await pillText(alpha), /^Drops not counting for /);
  await popup.bringToFront();
  await popup.waitForFunction(() => /The Two Rings/.test(document.getElementById('drops').textContent));
  assert.equal(await popup.isVisible('#drops-section'), true, 'a timer badge is listed with the other drops');
  await shot('21-badge-flat');
  await sw.evaluate(() => { self.__badgeMinutes = 4; });
  await advance(1);
  s = await poll();
  assert.equal(s.verdict.code, 'earning', JSON.stringify(s.verdict));
  assert.equal(s.verdict.channel, 'AlphaTV');
  assert.equal(s.streams.find((t) => t.login === 'alphatv').channelState, 'eligible');
  await shot('22-badge-earning');
  // NOTE: keep the directory check fresh until the All Drops section installs its /drops/campaigns route; seen 2026-12-01
  await popup.evaluate(async () => {
    const now = Date.now();
    await chrome.storage.local.set({ directory: { campaigns: [], at: null, triedAt: now, error: null } });
  });
  await popup.click('#tab-badges');
  await popup.waitForFunction(() => /The Two Rings/.test(document.getElementById('view-badges').textContent));
  const badgesShown = await popup.textContent('#view-badges');
  assert.match(badgesShown, /AlphaTV/);
  assert.match(badgesShown, /The Big Three-O/);
  assert.match(badgesShown, /Subscribe or gift a sub to earn/);
  assert.match(badgesShown, /Watch 2h 56m to earn/);
  assert.doesNotMatch(badgesShown, /Bravo/, 'a channel with no badges is left out here');
  assert.equal(await popup.locator('#view-badges .bar').count(), 1, 'only the watch drop has a bar');
  assert.equal(await popup.isVisible('#verdict'), false);
  await shot('23-badges-tab');
  await popup.click('#tab-mine');
  assert.equal(await popup.isVisible('#verdict'), true);
  await alpha.bringToFront();
  await alpha.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-panel')?.style.visibility === '');
  await alpha.click('#drops-tracker-panel #tab-badges');
  await alpha.waitForFunction(() => /The Two Rings/.test(document.getElementById('drops-tracker-panel').shadowRoot.getElementById('view-badges').textContent));
  await alpha.screenshot({ path: join(out, '24-badges-in-chat.png') });
  const chatBadgeFit = await alpha.evaluate(() => { const h = document.getElementById('drops-tracker-panel'); return h.scrollHeight - h.clientHeight; });
  assert.equal(chatBadgeFit, 0, 'the Badges tab must not scroll');
  await alpha.keyboard.press('Escape');
  await bravo.bringToFront();
  await bravo.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await bravo.waitForFunction(() => document.getElementById('drops-tracker-panel')?.style.visibility === '');
  await bravo.click('#drops-tracker-panel #tab-badges');
  await bravo.waitForFunction(() => /No badge drops on this channel/.test(document.getElementById('drops-tracker-panel').shadowRoot.getElementById('view-badges').textContent));
  await bravo.click('#drops-tracker-panel #tab-mine');
  assert.equal(await bravo.textContent('#drops-tracker-panel #drops-label'), 'Watch Drops on AlphaTV');
  assert.match(await bravo.textContent('#drops-tracker-panel #drops'), /The Two Rings/);
  assert.equal(await bravo.locator('#drops-tracker-panel #drops .card').count(), s.active.filter((d) => s.streams.find((t) => t.login === 'alphatv').campaignIds.includes(d.campaignId)).length);
  // NOTE: a campaign on this tab hid the drop rising on the other one (GTAVI, then Gold Recap), seen 2026-12-10
  const onBravo = (minutes, required) => popup.evaluate(async ([m, r]) => {
    const { state } = await chrome.storage.local.get('state');
    const own = { id: 'sitewide-drop', name: 'Sitewide Badge', campaignId: 'sitewide', campaign: 'Sitewide', game: 'Special Events', image: null, minutes: m, required: r, remaining: Math.max(0, r - m), pct: Math.min(100, Math.floor((m / r) * 100)), endsAt: null, atRisk: false };
    const streams = state.streams.map((x) => (x.login === 'bravo' ? { ...x, campaignIds: ['sitewide'], channelState: m < r ? 'reward' : 'finished', credited: false } : { ...x, credited: x.login === 'alphatv' }));
    await chrome.storage.local.set({ state: { ...state, streams, active: [own, ...state.active.filter((d) => d.campaignId !== 'sitewide')] } });
  }, [minutes, required]);
  const bravoView = () => bravo.evaluate(() => {
    const root = document.getElementById('drops-tracker-panel').shadowRoot;
    const of = (id) => ({ hidden: root.getElementById(`${id}-section`).hidden, label: root.getElementById(`${id}-label`).textContent, text: root.getElementById(id).textContent });
    return { drops: of('drops'), also: of('also'), chip: document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').title };
  });
  const before = (await popup.evaluate(() => chrome.storage.local.get('state'))).state;
  await onBravo(12, 60);
  await bravo.waitForFunction(() => /Sitewide Badge/.test(document.getElementById('drops-tracker-panel').shadowRoot.getElementById('drops').textContent));
  let both = await bravoView();
  assert.deepEqual([both.drops.label, both.also.hidden, both.also.label], ['Watch Drops', false, 'Watch Drops on AlphaTV']);
  assert.match(both.also.text, /The Two Rings/);
  assert.doesNotMatch(both.chip, /Sitewide Badge/, 'the chip is about the rising drop');
  await bravo.screenshot({ path: join(out, '24b-own-and-other-channel.png') });
  await onBravo(2940, 20);
  await bravo.waitForFunction(() => document.getElementById('drops-tracker-panel').shadowRoot.getElementById('also-section').hidden);
  both = await bravoView();
  assert.equal(both.drops.label, 'Watch Drops on AlphaTV');
  assert.match(both.drops.text, /The Two Rings/);
  assert.doesNotMatch(both.drops.text, /Sitewide Badge|Watch time reached/);
  assert.doesNotMatch(both.chip, /Sitewide Badge/);
  await bravo.screenshot({ path: join(out, '24c-reached-drop-other-channel.png') });
  await popup.evaluate((state) => chrome.storage.local.set({ state }), before);
  step('a campaign on this tab, unfinished or long reached, never hides the drop rising on another');
  await bravo.keyboard.press('Escape');
  step('a channel with no drops lists only what another open tab is earning, and names that tab');
  // NOTE: Twitch's panel offered a drop with no reported minutes at 0 of 60 while this listed nothing (2026-11-19)
  await alpha.bringToFront();
  await alpha.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-panel')?.style.visibility === '');
  await alpha.click('#drops-tracker-panel #tab-mine');
  // NOTE: set after opening, because opening the panel can start a poll, which would rebuild the list; seen 2026-11-19
  await popup.evaluate(async () => {
    const { state } = await chrome.storage.local.get('state');
    const campaignId = state.streams.find((t) => t.login === 'alphatv').campaignIds[0];
    const row = { id: 'e2e-pending', name: 'Not Yet Counted', campaignId, campaign: 'x', game: 'x', image: null, minutes: null, required: 60, endsAt: null };
    const reached = { id: 'e2e-reached', name: 'Already Reached', campaignId, campaign: 'x', game: 'x', image: null, minutes: 250, required: 60, remaining: 0, pct: 100, endsAt: null, atRisk: false };
    await chrome.storage.local.set({ state: { ...state, active: [...state.active, reached], pending: [row] } });
  });
  await alpha.waitForFunction(() => /Not Yet Counted/.test(document.getElementById('drops-tracker-panel').shadowRoot.getElementById('drops').textContent));
  const pendingCard = await alpha.evaluate(() => {
    const card = [...document.getElementById('drops-tracker-panel').shadowRoot.querySelectorAll('#drops .card')].find((c) => /Not Yet Counted/.test(c.textContent));
    return { text: card.textContent, bars: card.querySelectorAll('.bar').length };
  });
  assert.match(pendingCard.text, /Watch up to 1h to earn/);
  assert.doesNotMatch(pendingCard.text, /null|NaN|undefined/);
  assert.equal(pendingCard.bars, 0, 'no minutes reported, so no bar');
  const reachedText = await alpha.evaluate(() => [...document.getElementById('drops-tracker-panel').shadowRoot.querySelectorAll('#drops .card')].find((c) => /Already Reached/.test(c.textContent)).textContent);
  assert.match(reachedText, /Watch time reached/, 'a drop at its requirement does not say "Watch 0m to earn"');
  // NOTE: time comes from the channel page's clock, the popup's runs ahead with the fake polls; Twitch's panel shows "Day complete", "Day opens in 4h" (2026-11-22)
  const pageNow = await alpha.evaluate(() => Date.now());
  await popup.evaluate(async (opensAt) => {
    const { state } = await chrome.storage.local.get('state');
    const campaignId = state.streams.find((t) => t.login === 'alphatv').campaignIds[0];
    const rest = { id: 'e2e-rest', name: 'Done For Today', campaignId, campaign: 'x', game: 'x', image: null, required: 60, opensAt };
    await chrome.storage.local.set({ state: { ...state, resting: [rest] } });
  }, pageNow + 90000);
  await alpha.waitForFunction(() => /Done For Today/.test(document.getElementById('drops-tracker-panel').shadowRoot.getElementById('drops').textContent));
  const restCard = () => alpha.evaluate(() => {
    const card = [...document.getElementById('drops-tracker-panel').shadowRoot.querySelectorAll('#drops .card')].find((c) => /Done For Today/.test(c.textContent));
    const pill = card.querySelector('.timer-pill');
    return { text: card.textContent, fill: card.querySelector('.bar i')?.style.width, left: pill?.querySelector('.timer-left')?.textContent, clock: !!pill?.querySelector('svg'), minutes: card.querySelectorAll('.bar-min').length };
  });
  const rest1 = await restCard();
  assert.match(rest1.text, /Day complete, 60\/60\. Opens again at \d{1,2}:\d{2}/);
  assert.equal(rest1.fill, '100%', 'a full bar');
  assert.equal(rest1.minutes, 0, 'the timer takes the minutes\' place');
  assert.ok(rest1.clock, 'with a clock');
  assert.match(rest1.left, /^1m [0-3]?\ds$/, `about 1m 30s left, got ${rest1.left}`);
  await until(alpha, (l) => {
    const pill = document.getElementById('drops-tracker-panel').shadowRoot.querySelector('#drops .timer-pill .timer-left');
    return pill && pill.textContent !== l;
  }, rest1.left);
  await alpha.locator('#drops-tracker-panel').screenshot({ path: join(out, '29-day-timer.png') });
  step('a drop done for today stays listed, full, with a ticking timer to the next day');
  await alpha.keyboard.press('Escape');
  step('a drop with no minutes reported is listed with the full requirement and no bar; one at its requirement says so');
  await popup.bringToFront();
  step('Badges tab: shows sub and watch drops with progress, follows the channel, and says when there are none');

  const ccFx = loadFixture(root, 'channel-campaigns-2026-11-19.json');
  // NOTE: loadFixture shifts from 2026-11-06, so a capture from 11-19 would not have started yet; seen 2026-11-19
  for (const x of ccFx.answer.data.channelDropCampaigns) x.startAt = new Date(Date.now() - 86400000).toISOString();
  const invFx = loadFixture(root, 'reward-inventory-2026-11-19.json');
  await sw.evaluate(([cc, inv]) => {
    const badgeInv = structuredClone(inv.answer);
    const [camp] = badgeInv.data.currentUser.inventory.viewerRewardDropCampaignsInProgress;
    camp.id = '2599eac2-414e-4165-8dfb-9184ea99f927';
    camp.rewardGroups[0].id = 'afe7886c-e437-11f1-8716-0a58a9feac02';
    camp.rewardGroups[0].self.currentMinutesWatched = 45;
    // NOTE: the captured badge's groups name its own channel, so they are served here as AlphaTV; seen 2026-11-22
    const ccHere = structuredClone(cc.answer);
    for (const x of ccHere.data.channelDropCampaigns) {
      for (const g of x.rewardGroups) if (g.progressCriteria?.channels) g.progressCriteria.channels = [{ id: '10000001' }];
    }
    self.__transform = (answer, ops) => answer.map((a, i) => {
      switch (ops[i].operationName) {
        case 'DropsHighlightService_AvailableDrops': return { data: { channel: { viewerDropCampaigns: [] } } };
        case 'ChannelDropsCampaigns': return ops[i].variables.channelID === '10000001' ? ccHere : { data: { channelDropCampaigns: [] } };
        case 'ViewerRewardDropInventory': return badgeInv;
        default: return a;
      }
    });
  }, [ccFx, invFx]);
  await advance(1);
  s = await poll();
  await popup.evaluate(async () => {
    await chrome.storage.local.set({ directory: { campaigns: [], at: null, triedAt: Date.now(), error: null } });
  });
  await popup.click('#tab-badges');
  await popup.waitForFunction(() => /Foxtrot Watch Badge/.test(document.getElementById('view-badges').textContent));
  const ccShown = await popup.textContent('#view-badges');
  assert.match(ccShown, /Foxtrot Sub Badge/);
  assert.match(ccShown, /Subscribe or gift a sub to earn/);
  assert.match(ccShown, /Watch 2h 15m to earn/, '45 of 180 from the reward inventory');
  assert.doesNotMatch(ccShown, /no open channel lists/, 'placed, so not reported as missing');
  assert.equal(await popup.locator('#view-badges .bar').count(), 1, 'only the watch drop has a bar');
  step('Badges tab: a badge only ChannelDropsCampaigns lists, with minutes from the reward inventory');

  await popup.waitForSelector('#unearned-list .dir-row');
  const unearned = () => popup.$$eval('#unearned-list .dir-row', (list) => list.map((r) => [...r.querySelectorAll('p')].map((p) => p.textContent)));
  const [gtaRow, ...others] = await unearned();
  assert.equal(others.length, 0);
  assert.equal(gtaRow[0], 'GTAVI Launch Celebration');
  assert.equal(gtaRow[1], 'Not all earned');
  assert.equal(gtaRow[2], 'Done for today, then 1h on 5 more days');
  assert.deepEqual(gtaRow.slice(3), ['Golden Iguana: watch 1h', 'GTA DVD Chest: cannot tell if earned, done for today, then 1h on 5 more days', 'Some badges may need more than watching.']);
  const gtaPill = await popup.$eval('#unearned-list .dir-row .left-pill', (p) => [p.textContent, /^Ends /.test(p.title)]);
  assert.match(gtaPill[0], /^\d+[DHM]$/);
  assert.equal(gtaPill[1], true);
  assert.equal(await popup.locator('#unearned-list .tag').count(), 0, 'done for today: not Next');
  assert.equal(await popup.isVisible('#unearned-close'), false, 'nothing is Next');
  assert.equal(await popup.textContent('#unearned-status'), 'Sitewide list not loaded');
  assert.equal(await popup.getAttribute('#unearned-load', 'aria-label'), 'Refresh badge list');
  assert.equal(ctx.pages().filter((p) => p.url().includes('/drops/campaigns')).length, 0, 'fresh placeholder opens no page');
  const seenStored = await popup.evaluate(async () => (await chrome.storage.local.get('seenBadges')).seenBadges);
  assert.equal(/alphatv|10000001|Foxtrot/i.test(JSON.stringify(seenStored)), false, 'no channel is kept');
  assert.equal(await popup.$eval('#unearned-list .dir-links a', (a) => a.href), 'https://www.twitch.tv/directory/game/Grand%20Theft%20Auto%20VI');
  await popup.click('#unearned-list .dir-row summary');
  assert.equal(await popup.isVisible('#unearned-list .dir-more'), true);
  await shot('28-badges-not-earned');
  // NOTE: Foxtrot's own sub badge is a channel's, not a global one; GTAVI's sub chests come without their pool here, so they cannot be told from emote chests; seen 2026-11-29
  assert.equal(await popup.isHidden('#subs'), true, 'no Sub badges section from a poll');
  assert.equal(await popup.locator('#sub-list .sub-card').count(), 0);
  const subsStored = await popup.evaluate(async () => (await chrome.storage.local.get('seenSubBadges')).seenSubBadges);
  assert.equal((subsStored || []).length, 0, 'a channel\'s own sub badge is not remembered');
  // NOTE: one stored by the first build of this list (scope channel) is not shown either; seen 2026-11-29
  await popup.evaluate(() => chrome.storage.local.set({ seenSubBadges: [{ id: 'g-nov', campaignId: 'c-nov', campaign: 'Goodbye November 2026', name: 'Goodbye November 2026', art: [], rewardIds: [], subs: 2, endAt: Date.now() + 86400000, scope: 'channel', at: Date.now() }] }));
  await popup.waitForTimeout(300);
  assert.equal(await popup.isHidden('#subs'), true, 'a stored channel badge does not show the section');
  assert.equal(await popup.locator('#sub-list .sub-card').count(), 0);
  await popup.evaluate(() => chrome.storage.local.remove('seenSubBadges'));
  step('Sub badges: a channel\'s own sub badge is left out, so a poll alone shows no section');
  const osrsFx = loadFixture(root, 'highlight-omitted-2026-11-22.json');
  const pokeFx = loadFixture(root, 'pokemon-campaigns-2026-11-23.json');
  const nowThere = await popup.evaluate(() => Date.now());
  const dated = (list, end) => ({ data: { channelDropCampaigns: list.map((c) => ({ ...c, startAt: new Date(nowThere - 86400000).toISOString(), ...(end ? { endAt: new Date(end).toISOString() } : {}) })) } });
  const osrsEnd = nowThere + 20 * 60000;
  const moreSeen = [
    ...parseSeenBadges(dated(osrsFx.channelCampaigns.data.channelDropCampaigns, osrsEnd), '459931', nowThere),
    ...parseSeenBadges(dated(pokeFx.list.slice(0, 1)), '509658', nowThere),
  ].map((c) => ({ ...c, at: nowThere }));
  assert.equal(moreSeen.length, 2);
  await popup.evaluate(async (extra) => {
    const { seenBadges } = await chrome.storage.local.get('seenBadges');
    await chrome.storage.local.set({ seenBadges: [...seenBadges, ...extra] });
  }, moreSeen);
  const bones = { ...osrsFx.inventory, startAt: new Date(nowThere - 86400000).toISOString(), endAt: new Date(osrsEnd).toISOString() };
  bones.timeBasedDrops = bones.timeBasedDrops.map((d) => ({ ...d, startAt: bones.startAt, endAt: bones.endAt }));
  await sw.evaluate((camp) => {
    const before = self.__transform;
    self.__transform = (answer, ops) => before(answer, ops).map((a, i) => {
      if (ops[i].operationName !== 'Inventory') return a;
      const inv = a.data.currentUser.inventory;
      return { data: { currentUser: { inventory: { ...inv, dropCampaignsInProgress: [...inv.dropCampaignsInProgress, camp] } } } };
    });
  }, bones);
  await popup.waitForFunction(() => document.querySelectorAll('#unearned-list .dir-row').length === 3);
  await popup.focus('#unearned-list .dir-row[data-id="b7669f9e-c69c-4a9b-a3b2-36266c1bdfc0"] summary');
  await advance(1, 1);
  s = await poll();
  assert.equal(s.verdict.code, 'earning');
  await popup.waitForFunction(() => /Cannot finish before it ends/.test(document.getElementById('unearned-list').textContent));
  const heads = await popup.$$eval('#unearned-list .dir-row', (list) => list.map((r) => [...r.querySelectorAll('.row-top p, .row-top .tag')].map((p) => p.textContent)));
  assert.deepEqual(heads, [
    ['GTAVI Launch Celebration', 'Not all earned', 'Done for today, then 1h on 5 more days'],
    ['Pokemon Evolutions', 'Next', '0 of 9 owned', 'Each badge: watch 20m on 3 days'],
    ['RuneScape Bones', 'OSRS Hardcore Worlds', 'Watch 59m more, 1 of 60 min done', 'Cannot finish before it ends'],
  ]);
  const watchPills = await popup.$$eval('#unearned-list .dir-row .left-pill', (list) => list.map((p) => [p.textContent, /^Ends /.test(p.title), getComputedStyle(p).backgroundColor]));
  assert.equal(watchPills.length, 3, 'every watch badge row shows an expiry timer pill');
  assert.equal(watchPills[2][2], 'rgb(255, 189, 188)', 'under a day left uses the red tint');
  assert.equal(await popup.textContent('#unearned-close'), 'Close AlphaTV first: Twitch counts one channel at a time.');
  assert.equal(await popup.evaluate(() => document.activeElement?.closest('.dir-row')?.dataset.id), 'b7669f9e-c69c-4a9b-a3b2-36266c1bdfc0', 'the keyboard stays on its row through a redraw');
  await popup.evaluate(() => { for (const r of document.querySelectorAll('#unearned-list .dir-row')) r.open = false; });
  await popup.waitForTimeout(100);
  await popup.locator('#view-badges').screenshot({ path: join(out, '28b-next-badge.png') });
  await popup.evaluate(() => { document.getElementById('unearned-list').scrollTop = 1000; });
  await popup.screenshot({ path: join(out, '28c-next-badge-too-late.png') });
  const wide = await popup.evaluate(() => [...document.querySelectorAll('#unearned-list, #unearned-list .dir-row, #unearned-list .tag')].filter((x) => x.scrollWidth > x.clientWidth + 1).length);
  assert.equal(wide, 0, 'nothing is cut off sideways');
  await popup.evaluate(() => { document.querySelector('#unearned-list .dir-row[data-id="b7669f9e-c69c-4a9b-a3b2-36266c1bdfc0"]').open = true; });
  await popup.evaluate(async (ids) => {
    const { seenBadges } = await chrome.storage.local.get('seenBadges');
    await chrome.storage.local.set({ seenBadges: seenBadges.filter((c) => !ids.includes(c.id)) });
  }, moreSeen.map((c) => c.id));
  await popup.waitForFunction(() => document.querySelectorAll('#unearned-list .dir-row').length === 1);
  step('Badges not earned yet: watch time, Next, done for today, too late, and the line to close the earning channel');

  const watchLine = () => popup.$eval('#unearned-list .dir-row[data-id="b7669f9e-c69c-4a9b-a3b2-36266c1bdfc0"]', (r) => r.querySelectorAll('.row-top p')[2].textContent);
  const loginAs = (value) => sw.evaluate((v) => chrome.cookies.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: v, domain: '.twitch.tv', secure: true }), value);
  await sw.evaluate(() => {
    self.__plain = self.__transform;
    self.__transform = (answer, ops) => self.__plain(answer, ops).map((a, i) => (ops[i].operationName === 'ViewerRewardDropInventory' ? { errors: [{ message: 'service error' }], data: null } : a));
  });
  await advance(1, 1);
  await poll();
  assert.equal(await watchLine(), 'Done for today, then 1h on 5 more days', 'the same account keeps it through a failed answer');
  await loginAs('e2eotheraccount000000000000000');
  await advance(1, 1);
  await poll();
  await popup.waitForFunction(() => /Each badge: watch 1h|Watch 1h/.test(document.getElementById('unearned-list').textContent));
  assert.doesNotMatch(await popup.textContent('#unearned-list'), /Done for today|done for today/);
  const kept = await sw.evaluate(async () => JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.session.get(null)]));
  assert.doesNotMatch(kept, /e2eotheraccount|e2einvalidtoken/, 'the sign-in itself is stored nowhere');
  assert.equal(await sw.evaluate(async () => 'loginPrint' in (await chrome.storage.local.get(null))), false, 'the fingerprint is in memory only');
  await sw.evaluate(() => { self.__transform = self.__plain; });
  await loginAs('e2einvalidtoken0000000000000000');
  await advance(1, 1);
  await poll();
  await popup.waitForFunction(() => /Done for today, then 1h on 5 more days/.test(document.getElementById('unearned-list').textContent));
  step('another account signing in: the last one\'s progress is gone at once, and the sign-in is stored nowhere');
  await sw.evaluate(() => {
    const before = self.__transform;
    self.__transform = (answer, ops) => before(answer, ops).map((a, i) => (ops[i].operationName !== 'Inventory' ? a : {
      data: { currentUser: { inventory: { ...a.data.currentUser.inventory, gameEventDrops: [...a.data.currentUser.inventory.gameEventDrops, { id: '8aada31e-d18c-11f1-a5bd-0a58a9feac02' }] } } },
    }));
  });
  await advance(1);
  await poll();
  await popup.waitForFunction(() => /Cannot tell if earned/.test(document.getElementById('unearned-list').textContent));
  assert.equal(await popup.isVisible('#unearned-list .dir-more'), true, 'an opened row stays open through a redraw');
  assert.doesNotMatch(await popup.textContent('#unearned-list'), /Golden Iguana/, 'owned, so not listed');
  await popup.evaluate(() => chrome.storage.local.set({ claimedGroups: [{ campaignId: 'b7669f9e-c69c-4a9b-a3b2-36266c1bdfc0', groupId: '2283245e-d15c-11f1-8cdd-0a58a9feac02', endAt: Date.now() + 86400000, at: Date.now() }] }));
  await popup.waitForFunction(() => document.getElementById('unearned-list').hidden);
  assert.equal(await popup.textContent('#unearned-none'), 'None among the campaigns seen so far.');
  await popup.evaluate(() => chrome.storage.local.remove('claimedGroups'));
  step('Badges not earned yet: missing, unknown, owned and finished, links, opened rows kept, no page opened');
  await sw.evaluate(() => { self.__transform = null; self.__minutes += 1; });
  await advance(1);
  s = await poll();
  step('timer badge: listed in My Drops, flat minutes warn with a red !, rising minutes read as earning');

  let alphaLoads = 0;
  let bravoLoads = 0;
  const onAlphaLoad = () => { alphaLoads++; };
  const onBravoLoad = () => { bravoLoads++; };
  alpha.on('load', onAlphaLoad);
  bravo.on('load', onBravoLoad);
  const flatPoll = async () => {
    await advance(1);
    await alpha.waitForFunction(() => document.querySelector('video')?.readyState >= 2 && document.querySelector('video').currentTime > 0.1);
    await alpha.waitForTimeout(120);
    s = await poll();
    await alpha.waitForTimeout(150);
  };
  await alpha.evaluate(() => { const v = document.querySelector('video'); if (!v.srcObject) location.reload(); });
  await alpha.waitForFunction(() => document.querySelector('video')?.currentTime > 0.3);
  alphaLoads = 0;
  await popup.bringToFront();
  assert.equal(await popup.isChecked('#auto-reload'), false, 'off, as switched off at the start');
  await advance(1, 1);
  await poll();
  for (let i = 0; i < 9; i++) await flatPoll();
  assert.equal(s.verdict.code, 'stalled', JSON.stringify(s.verdict));
  assert.equal(alphaLoads, 0, 'off means never, however long it is hung');
  await popup.click('#tab-settings');
  await popup.locator('.toggle').nth(1).click();
  assert.equal(await popup.isChecked('#auto-reload'), true);
  await popup.click('#tab-mine');
  assert.equal((await popup.evaluate(async () => (await chrome.storage.local.get('settings')).settings)).autoReload, true);
  await flatPoll();
  await alpha.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1);
  assert.equal(alphaLoads, 1, 'reloads the hung tab once switched on, past the wait');
  await popup.bringToFront();
  await popup.waitForFunction(() => /Auto-reloaded 1 of 3/.test(document.getElementById('auto-reload-note').textContent));
  await popup.screenshot({ path: join(out, '25-auto-reloaded.png'), fullPage: true });
  for (let i = 0; i < 9; i++) await flatPoll();
  assert.equal(alphaLoads, 1, 'waits 10 minutes between tries');
  await flatPoll();
  assert.equal(alphaLoads, 2);
  for (let i = 0; i < 10; i++) await flatPoll();
  assert.equal(alphaLoads, 3);
  for (let i = 0; i < 12; i++) await flatPoll();
  assert.equal(alphaLoads, 3, 'stops at the limit for one hang');
  await popup.bringToFront();
  await popup.waitForFunction(() => /did not help/.test(document.getElementById('auto-reload-note').textContent));
  assert.equal(bravoLoads, 0, 'never reloads a tab that is not the hung one');
  await advance(1, 1);
  s = await poll();
  assert.equal(s.verdict.code, 'earning', JSON.stringify(s.verdict));
  await popup.waitForFunction(() => /Minutes came back \d+m after an auto-reload/.test(document.getElementById('auto-reload-note').textContent));
  await popup.click('#tab-settings');
  await popup.locator('.toggle').nth(1).click();
  assert.equal(await popup.isChecked('#auto-reload'), false);
  await popup.click('#tab-mine');
  alpha.off('load', onAlphaLoad);
  bravo.off('load', onBravoLoad);
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-chip'));
  step('auto-reload: off when switched off, reloads only the hung tab, 10 minutes apart, stops at 3, reports recovery');

  // NOTE: Bravo was paused at step 4; the log is checked with both playing; seen 2026-11-09
  await bravo.evaluate(() => document.querySelector('video').play());
  await bravo.waitForFunction(() => !document.querySelector('video').paused);
  await alpha.bringToFront();
  await alpha.waitForFunction(() => document.querySelector('video')?.currentTime > 0.3);
  await popup.evaluate(() => chrome.storage.local.remove('minuteLog'));
  await advance(1, 1);
  await poll();
  await advance(1, 1);
  await poll();
  const logged = await popup.evaluate(async () => (await chrome.storage.local.get('minuteLog')).minuteLog);
  assert.ok(logged?.length >= 1, 'a watched minute must be logged');
  const minuteSeen = logged[logged.length - 1];
  assert.equal(minuteSeen.c, 'alphatv');
  assert.equal(minuteSeen.d, 1);
  assert.equal(minuteSeen.e, 1, 'only one of the two channels can earn');
  assert.equal(minuteSeen.p, 2, 'both fake streams are playing');
  assert.equal(minuteSeen.pm, 1, 'the fake player is muted');
  assert.equal(minuteSeen.v0, 0, 'its volume is not zero');
  assert.equal(minuteSeen.tm, 0);
  assert.equal(minuteSeen.q, 36, 'the fake video is 36px tall');
  assert.equal(minuteSeen.ad, 0);
  assert.equal(typeof minuteSeen.s, 'number');
  await popup.evaluate(async () => {
    const minuteLog = [];
    for (let m = 0; m < 12; m++) minuteLog.push({ m, d: 1, e: 1, p: 1, h: 0, pm: 0, v0: 0, tm: 0, q: 720, s: 100, ad: 0 });
    for (let m = 12; m < 24; m++) minuteLog.push({ m, d: 0, e: 1, p: 2, h: 0, pm: 0, v0: 0, tm: 0, q: 720, s: 100, ad: 0 });
    for (let m = 24; m < 27; m++) minuteLog.push({ m, st: 'paused', d: 0, e: 1, p: 1, h: 1, pm: 1, v0: 0, tm: 0, q: 720, s: 0, ad: 0 });
    await chrome.storage.local.set({ minuteLog });
  });
  await popup.bringToFront();
  await popup.waitForFunction(() => /Lost minutes: 12 of 24 watched/.test(document.getElementById('log-summary').textContent));
  await popup.click('#tab-settings');
  assert.equal(await popup.isVisible('#verdict'), false, 'the tabs show one view at a time');
  await popup.click('#log-section summary');
  const logText = await popup.textContent('#log-rows');
  assert.match(logText, /Two or more streams playing: 0 of 12 counted \(0%\)/);
  assert.match(logText, /One stream playing: 12 of 12 counted \(100%\)/);
  assert.equal(await popup.textContent('#log-paused'), '3 paused minutes left out.');
  await popup.screenshot({ path: join(out, '26-minute-log.png'), fullPage: true });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `chrome-extension://${extId}` }).catch(() => {});
  await popup.click('#log-copy');
  await popup.waitForFunction(() => /Copied|Copy failed/.test(document.getElementById('log-copy').textContent));
  const copied = await popup.textContent('#log-copy');
  console.log(`   copy from the toolbar panel: ${copied}`);
  await popup.click('#log-clear');
  await popup.waitForFunction(() => /No watched minutes logged yet/.test(document.getElementById('log-rows').textContent));
  assert.equal(await popup.textContent('#log-summary'), 'Lost minutes');
  assert.equal(await popup.isVisible('#log-paused'), false);

  await popup.click('#debug-status summary');
  const debugShown = await popup.textContent('#debug-rows');
  assert.match(debugShown, /Verdict/);
  assert.match(debugShown, /Last check/);
  assert.match(debugShown, new RegExp(`Version${JSON.parse(readFileSync(join(ext, 'manifest.json'))).version.replace(/\./g, '\\.')}`));
  assert.match(await popup.textContent('#debug-streams'), /AlphaTV.*eligible.*playing/);
  await popup.screenshot({ path: join(out, '27-debug-tab.png'), fullPage: true });
  const beforeCheck = (await state()).lastPollAt;
  await advance(1);
  await popup.click('#debug-poll');
  await until(popup, async (t) => (await chrome.storage.local.get('state')).state.lastPollAt > t, beforeCheck, { timeout: 8000 });
  // NOTE: reading the clipboard back is refused in this test browser, so see the text on its way in; seen 2026-11-07
  await popup.evaluate(() => {
    const real = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = (text) => { window.__copied = text; return real(text); };
  });
  await popup.click('#debug-copy');
  await popup.waitForFunction(() => /Copied|Copy failed/.test(document.getElementById('debug-copy').textContent));
  assert.equal(await popup.textContent('#debug-copy'), 'Copied', 'the toolbar panel must be able to copy');
  const pasted = JSON.parse(await popup.evaluate(() => window.__copied));
  assert.equal(typeof pasted.state.verdict.code, 'string');
  assert.ok(pasted.state.streams.length >= 2);
  assert.equal(pasted.settings.autoReload, false);
  assert.ok(Object.keys(pasted.hashes.working).length > 0, 'the working query hashes are what a Twitch change needs');
  assert.equal(JSON.stringify(pasted).includes('e2einvalidtoken'), false, 'the login token must never be copied');
  await popup.click('#tab-mine');
  assert.equal(await popup.isVisible('#auto-reload'), false, 'settings live in the Settings tab');
  step('minute log: records real player state each minute, compares conditions, clears');
  await alpha.bringToFront();
  await alpha.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-panel')?.style.visibility === '');
  await alpha.click('#drops-tracker-panel #tab-settings');
  await alpha.waitForSelector('#drops-tracker-panel #auto-reload-note', { state: 'attached' });
  // NOTE: with Developer mode on, its two closed sections may push the tab past the panel so it scrolls; with it off the tab must fit (2026-11-19)
  const settingsFit = () => alpha.evaluate(() => {
    const h = document.getElementById('drops-tracker-panel');
    return { over: h.scrollHeight - h.clientHeight, scrolls: getComputedStyle(h).overflowY === 'auto' };
  });
  const devFit = await settingsFit();
  assert.ok(devFit.over === 0 || devFit.scrolls, `Developer mode: ${devFit.over}px over and the panel does not scroll`);
  await alpha.screenshot({ path: join(out, '28-debug-in-chat.png') });
  await alpha.click('#drops-tracker-panel .toggle:has(#dev-mode)');
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-panel').shadowRoot.getElementById('debug-sections').hidden);
  const plainFit = await settingsFit();
  assert.equal(plainFit.over, 0, 'with Developer mode off the Settings tab must not scroll');
  await alpha.click('#drops-tracker-panel .toggle:has(#dev-mode)');
  await alpha.waitForFunction(() => !document.getElementById('drops-tracker-panel').shadowRoot.getElementById('debug-sections').hidden);
  await alpha.keyboard.press('Escape');
  await popup.bringToFront();
  step('Settings tab with Developer mode: holds the settings and log, shows real state, runs a check, copies with no token');

  const realNow = Date.now();
  const inDays = (d) => new Date(realNow + d * 86400000).toISOString();
  const liveCampaign = (i, patch = {}) => ({
    ...structuredClone(dashboard.data.currentUser.dropCampaigns[0]),
    id: `live-${i}`,
    name: `Campaign ${i}`,
    startAt: inDays(-1),
    endAt: inDays(1 + i / 10),
    game: { boxArtURL: null, displayName: `Game ${i}`, id: String(i) },
    ...patch,
  });
  const buildDashboard = (count, extra = []) => [
    { data: {} },
    {
      data: {
        currentUser: {
          id: '0',
          login: 'fixture',
          dropCampaigns: [
            ...Array.from({ length: count }, (_, i) => liveCampaign(i)),
            liveCampaign(900, { id: fx.campaigns[1].id, name: 'Mine', game: { boxArtURL: null, displayName: 'Tracked Game', id: '900' }, endAt: inDays(30) }),
            liveCampaign(901, { name: 'Over', game: { boxArtURL: null, displayName: 'Expired Game', id: '901' }, status: 'EXPIRED', endAt: inDays(-1) }),
            liveCampaign(902, { name: 'Lag', game: { boxArtURL: null, displayName: 'Ended Still Active', id: '902' }, endAt: inDays(-0.01) }),
            ...extra,
          ],
        },
        rewardCampaignsAvailableToUser: [{ ...structuredClone(dashboard.data.rewardCampaignsAvailableToUser[0]), startsAt: inDays(-1), endsAt: inDays(60) }],
      },
    },
  ];
  let dashboardBody = buildDashboard(115);
  await ctx.route('https://gql.twitch.tv/**', (r) => {
    if (!r.request().postData()?.includes('ViewerDropsDashboard')) return r.fallback();
    const headers = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
    if (dashboardMode === 'integrity') {
      return r.fulfill({ headers, body: JSON.stringify([{ data: {} }, { errors: [{ message: 'failed integrity check', extensions: { code: 'IntegrityCheckFailed' }, path: ['currentUser', 'dropCampaigns'] }], data: { currentUser: { id: '0', login: 'x', dropCampaigns: null }, rewardCampaignsAvailableToUser: [] } }]) });
    }
    return r.fulfill({ headers, body: JSON.stringify(dashboardBody) });
  });

  // NOTE: the DropChannelCampaignsProgress answer is constructed from the query's fields (2026-11-22)
  const dayAnswer = [{ data: { ok: 'other' } }, { data: { channelDropCampaignsProgress: [{ id: 'e2e-gta', endAt: inDays(30), rewardGroups: [{ id: 'e2e-dvd', progressCriteria: { requirementType: 'WATCH', requirements: { minutesWatched: 60 }, repeatableConfig: { repeatableTimes: 6 } }, rewards: [{ id: 'chest', name: 'GTA DVD Chest', distributionType: 'POOL', pool: { id: 'pool', rewards: ['Purple Chain', 'Bronze Chain', 'Silver Chain', 'Gold Chain', 'Diamond Chain', 'Miami Chain'].map((name, i) => ({ id: `r${i}`, name, thumbnailURL: `https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/e2e${i}.png` })) } }], self: { status: 'IN_PROGRESS', currentMinutesWatched: 48, grantCount: 4 } }, { id: 'e2e-ball', progressCriteria: { requirementType: 'WATCH', requirements: { minutesWatched: 20 }, repeatableConfig: { repeatableTimes: 3 } }, rewards: [{ id: 'ball', name: 'Ball', distributionType: 'POOL' }], self: { status: 'CLAIMED', currentMinutesWatched: 20, grantCount: 3 } }] }] } }];
  dayAnswer[1].data.channelDropCampaignsProgress[0].name = 'GTAVI Launch Celebration';
  dayAnswer[1].data.channelDropCampaignsProgress[0].rewardGroups.push(...[1, 2].map((n) => ({
    id: `e2e-sub${n}`,
    name: `GTA Sub ${n} Badge`,
    progressCriteria: { requirementType: 'SUB', requirements: { minutesWatched: null, subs: n }, repeatableConfig: null },
    rewards: [{ id: 'subchest', name: 'GTA Sub Badge Chest', distributionType: 'POOL', pool: { id: 'subpool', rewards: [0, 1, 2].map((i) => ({ id: `sb${i}`, name: `Sub badge ${i}`, distributionType: 'BADGE', thumbnailURL: `https://static-cdn.jtvnw.net/badges/v1/e2e-sub${i}/3` })) } }],
    self: { status: n === 1 ? 'CLAIMED' : 'IN_PROGRESS', nextEligibleAt: null },
  })));
  // NOTE: unserved, these made-up pool art URLs went to the real CDN, failed and removed themselves, racing the count; seen 2026-11-29
  const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  await ctx.route('https://static-cdn.jtvnw.net/badges/v1/e2e-sub*/**', (r) => r.fulfill({ contentType: 'image/png', body: PIXEL }));
  await ctx.route('https://gql.twitch.tv/**', (r) => {
    if (!r.request().postData()?.includes('E2EOtherOperation')) return r.fallback();
    return r.fulfill({ headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' }, body: JSON.stringify(dayAnswer) });
  });
  const dayPage = await ctx.newPage();
  await dayPage.goto('https://www.twitch.tv/e2e_days');
  const pageGot = await dayPage.evaluate(async () => {
    const r = await fetch('https://gql.twitch.tv/gql', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify([{ operationName: 'E2EOtherOperation' }, { operationName: 'DropChannelCampaignsProgress', variables: { channelID: '1' } }]) });
    return r.json();
  });
  assert.deepEqual(pageGot, dayAnswer, 'the page gets the whole answer');
  await until(popup, async () => (await chrome.storage.local.get('dayRewards')).dayRewards?.length === 1);
  const dayStored = await popup.evaluate(async () => (await chrome.storage.local.get('dayRewards')).dayRewards);
  assert.deepEqual(dayStored.map((x) => [x.campaignId, x.groupId, x.days.map((d) => d.name)[4], x.days[4].image]), [['e2e-gta', 'e2e-dvd', 'Diamond Chain', 'https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/e2e4.png']]);
  assert.equal(JSON.stringify(dayStored).includes('grantCount'), false, 'no progress kept');
  const claimStored = await popup.evaluate(async () => (await chrome.storage.local.get('claimedGroups')).claimedGroups);
  assert.deepEqual(claimStored.map((x) => Object.keys(x).sort()), [['at', 'campaignId', 'endAt', 'groupId']]);
  assert.deepEqual([claimStored[0].campaignId, claimStored[0].groupId], ['e2e-gta', 'e2e-ball']);
  await until(popup, async () => (await chrome.storage.local.get('subClaimed')).subClaimed?.length === 1);
  const pageSubs = await popup.evaluate(async () => (await chrome.storage.local.get('seenSubBadges')).seenSubBadges.filter((b) => b.campaignId === 'e2e-gta'));
  assert.deepEqual(pageSubs.map((b) => [b.id, b.name, b.subs, b.art.length]), [['e2e-sub1', 'GTA Sub 1 Badge', 1, 3], ['e2e-sub2', 'GTA Sub 2 Badge', 2, 3]]);
  assert.equal(JSON.stringify(pageSubs).includes('IN_PROGRESS'), false, 'no progress kept with the badges');
  const subNow = await popup.evaluate(() => Date.now());
  const subIn = (d) => new Date(subNow + d * 86400000).toISOString();
  const subCampaign = (id, name, game, owner, end, drops) => ({
    ...structuredClone(dashboard.data.currentUser.dropCampaigns[0]),
    id, name, startAt: subIn(-1), endAt: subIn(end), status: 'ACTIVE',
    game: { boxArtURL: `https://static-cdn.jtvnw.net/ttv-boxart/${id}-120x160.jpg`, displayName: game, id },
    owner: { name: owner },
    timeBasedDrops: drops.map(([dropId, subs, minutes = 0]) => ({ id: dropId, requiredMinutesWatched: minutes, requiredSubs: subs, requiredTurboSubs: 0 })),
  });
  const sitewideSubs = { data: { currentUser: { id: '0', login: 'fixture', dropCampaigns: [
    subCampaign('e2e-osrs', 'OSRS Hardcore Worlds', 'Old School RuneScape', 'Twitch Gaming', 1.5, [['e2e-plush', 1]]),
    subCampaign('e2e-osrs-watch', 'OSRS Hardcore Worlds', 'Old School RuneScape', 'Twitch Gaming', 1.5, [['e2e-bones', 0, 60]]),
    subCampaign('e2e-doom', 'DOOM: The Dark Ages Badge', 'DOOM: The Dark Ages', 'Twitch Gaming', 12, [['e2e-doom1', 1]]),
    // NOTE: Riot's sub drop is another owner's, so it is left out of the global sub badges; seen 2026-11-29
    subCampaign('e2e-riot', 'Worlds - Sub Drop Pt. 2', 'League of Legends', 'Riot Games', 2, [['e2e-riot1', 1]]),
    subCampaign('e2e-horde', 'Horde and Alliance Badges', 'World of Warcraft', 'Twitch Gaming', 2, [['e2e-horde1', 1]]),
    subCampaign('e2e-clixmas', 'Clixmas', 'Special Events', 'Twitch Gaming', 3, [['e2e-clix1', 0, 180]]),
    subCampaign('e2e-tga', 'The Game Awards 2026', 'The Game Awards', 'Twitch Gaming', 2, [['e2e-tga1', 0, 30]]),
  ] }, rewardCampaignsAvailableToUser: [] } };
  assert.equal(await sw.evaluate(() => self.__earnedAsks ?? 0), 0, 'earned rewards not asked with no global sub badge listed');
  // NOTE: matched by name against the real GlobalBadges answer, as acceptCapture does (2026-11-29)
  const globalsFx = loadFixture(root, 'global-badges-2026-11-29.json');
  globalsFx.data.badges.push(...loadFixture(root, 'event-badges-2026-12-10.json').globalBadges.data.badges);
  await popup.evaluate(async ([item, globals]) => {
    const { parseDirectory, parseGlobalBadges, matchGlobalBadges } = await import(chrome.runtime.getURL('lib/twitch.js'));
    const now = Date.now();
    await chrome.storage.local.set({ directory: matchGlobalBadges({ ...parseDirectory(item, now), at: now, triedAt: now, error: null }, parseGlobalBadges(globals)) });
  }, [sitewideSubs, globalsFx]);
  // NOTE: with a global sub badge listed, opening the Badges tab asks the earned rewards at once, with no poll of ours (2026-11-29)
  const tabBefore = await popup.$eval('.tabs [aria-selected="true"]', (t) => t.id);
  await popup.click('#tab-badges');
  await until(popup, async () => (await chrome.storage.local.get('state')).state.subEarned?.groups?.length === 1);
  assert.equal(await sw.evaluate(() => self.__earnedAsks), 1, 'asked when the Badges tab opened');
  assert.deepEqual((await state()).subEarned.groups, [{ campaignId: 'e2e-horde', id: null, rewardId: 'e2e-horde-r' }], 'earned rewards kept from the poll');
  await poll();
  assert.equal(await sw.evaluate(() => self.__earnedAsks), 1, 'not asked again within EARNED_EVERY_MS');
  await popup.waitForFunction(() => /GTA Sub 2 Badge/.test(document.getElementById('sub-list').textContent));
  await popup.waitForFunction(() => /OSRS Hardcore Worlds/.test(document.getElementById('sub-list').textContent));
  const globalRows = await popup.$$eval('#sub-list .sub-card', (list) => list.map((c) => [...c.querySelectorAll('p')].map((p) => p.textContent)).filter((t) => t[1] !== 'GTAVI Launch Celebration'));
  assert.deepEqual(globalRows, [
    ['OSRS Hardcore Worlds', 'Old School RuneScape', 'Subscribe or gift a sub'],
    ['DOOM: The Dark Ages', 'DOOM: The Dark Ages Badge', 'Subscribe or gift a sub'],
  ], 'Twitch Gaming\'s sub drops, fewest subs then soonest end; Riot\'s, the watch drop and the earned Horde left out; DOOM\'s badge found by name');
  await popup.waitForFunction(() => /Clixmas/.test(document.getElementById('unearned-list').textContent));
  const eventRows = await popup.$$eval('#unearned-list .dir-row', (list) => list.map((r) => ({ name: r.querySelector('.strong').textContent, badge: !!r.querySelector('.art'), src: r.querySelector('.row-top img')?.getAttribute('src') ?? null })).filter((r) => /Clixmas|Game Awards/.test(r.name)));
  assert.deepEqual(eventRows, [
    { name: 'The Game Awards 2026', badge: false, src: 'https://static-cdn.jtvnw.net/ttv-boxart/e2e-tga-120x160.jpg' },
    { name: 'Clixmas', badge: true, src: 'https://static-cdn.jtvnw.net/badges/v1/0ae5be58-e857-48be-bcba-79237374eee1/3' },
  ],'an event badge found by name shows its icon; one with no badge keeps the category picture');
  // NOTE: the Game Awards row marked as holding no badge (an emote), as a Load saves it: hidden, and when it was the only row the list says so. seen 2026-12-10
  const beforeMark = await popup.evaluate(async () => chrome.storage.local.get(['directory', 'seenBadges']));
  await popup.evaluate(async (kept) => chrome.storage.local.set({ seenBadges: [], directory: { ...kept.directory, campaigns: kept.directory.campaigns.filter((c) => c.name === 'The Game Awards 2026').map((c) => ({ ...c, noBadge: true })) } }), beforeMark);
  await until(popup, () => !document.getElementById('unearned-none').hidden);
  assert.equal(await popup.textContent('#unearned-none'), 'None among the campaigns seen so far.', 'the only row hidden: the list says there is none');
  assert.equal(await popup.$$eval('#unearned-list .dir-row', (list) => list.length), 0);
  await popup.evaluate(async (kept) => chrome.storage.local.set({ directory: kept.directory, ...(kept.seenBadges ? { seenBadges: kept.seenBadges } : {}) }), beforeMark);
  await popup.waitForFunction(() => /Clixmas/.test(document.getElementById('unearned-list').textContent));
  await popup.locator('#unearned-list .dir-row', { hasText: 'Clixmas' }).scrollIntoViewIfNeeded();
  await popup.locator('#unearned-list').screenshot({ path: new URL('../dist/badges-tab-event-badge-icon.png', import.meta.url).pathname.replace(/^\/(\w:)/, '$1') });
  const globalArt = await popup.$$eval('#sub-list .sub-card', (list) => list.slice(0, 2).map((c) => c.querySelector('.art img')?.getAttribute('src') ?? null));
  assert.equal(globalArt[1], 'https://static-cdn.jtvnw.net/badges/v1/80e404b7-673b-4ca8-ab69-1779f9685eec/3');
  const pills = await popup.$$eval('#sub-list .sub-card .left-pill', (list) => list.map((p) => [p.textContent, /^Ends /.test(p.title), getComputedStyle(p).backgroundColor]));
  assert.deepEqual(pills.slice(0, 2), [['2D', true, 'rgb(255, 224, 163)'], ['12D', true, 'rgb(184, 240, 207)']]);
  const subLinks = await popup.$$eval('#sub-list .sub-card', (list) => list.map((c) => { const a = c.querySelector('.dir-links a'); return a && [a.textContent, a.href, a.target]; }));
  assert.deepEqual(subLinks.slice(0, 2), [
    ['Browse Old School RuneScape', 'https://www.twitch.tv/directory/game/Old%20School%20RuneScape', '_blank'],
    ['Browse DOOM: The Dark Ages', 'https://www.twitch.tv/directory/game/DOOM%3A%20The%20Dark%20Ages', '_blank'],
  ]);
  const subRows = await popup.$$eval('#sub-list .sub-card', (list) => list.map((c) => ({ text: [...c.querySelectorAll('p')].map((p) => p.textContent), pool: c.querySelectorAll('.pool img').length, open: !!c.querySelector('.open') })));
  const gtaSub = subRows.find((r) => r.text[0] === 'GTA Sub 2 Badge');
  assert.deepEqual(gtaSub, { text: ['GTA Sub 2 Badge', 'GTAVI Launch Celebration', 'Subscribe or gift 2 subs'], pool: 3, open: false });
  assert.equal(subRows.some((r) => r.text[0] === 'GTA Sub 1 Badge'), false, 'claimed, so not listed');
  assert.deepEqual(await popup.$$eval('#subs .section-head p', (list) => list.filter((p) => !p.hidden).map((p) => p.textContent)), ['Sub badges', 'Subscribe or gift to earn']);
  assert.notEqual(await popup.$eval('#sub-list', (x) => getComputedStyle(x).maxHeight), 'none', 'Sub badges list has a bounded scroll container');
  assert.equal(await popup.$$eval('#sub-list .sub-card', (cards) => getComputedStyle(cards[1]).marginTop), '6px', 'sub cards keep compact 6px spacing over .card + .card');
  assert.equal(await popup.locator('#subs .bar, #subs input, #subs .toggle').count(), 0, 'no toggle and no bar');
  assert.equal(await popup.locator('#sub-list .sub-card .art').count(), subRows.length, 'a badge art slot each');
  assert.equal(/e2e_days|10000001|"1"/i.test(JSON.stringify(pageSubs)), false, 'no channel is kept');
  await popup.evaluate(() => { document.getElementById('subs').scrollIntoView(); });
  await popup.waitForTimeout(300);
  await popup.locator('#view-badges').screenshot({ path: join(out, '28d-sub-badges.png') });
  const subsWide = await popup.evaluate(() => [...document.querySelectorAll('#subs, #subs .sub-card, #subs p')].filter((x) => x.scrollWidth > x.clientWidth + 1).length);
  assert.equal(subsWide, 0, 'nothing in Sub badges is cut off sideways');
  await popup.click(`#${tabBefore}`);
  await popup.click('#tab-badges');
  await popup.waitForTimeout(1500);
  assert.equal(await sw.evaluate(() => self.__earnedAsks), 1, 'not asked again within EARNED_OPEN_MS');
  await popup.click(`#${tabBefore}`);
  await dayPage.close();
  await popup.evaluate(() => chrome.storage.local.remove(['dayRewards', 'claimedGroups', 'seenSubBadges', 'subClaimed', 'directory']));
  step('channel page: the hook passes its answers through whole, keeps a reward drop\'s day names and which groups are finished');
  step('Sub badges: chests from the channel page with their pool, a claimed one left out');
  step('Sub badges: the global ones from the saved sitewide list, without opening a channel');
  // NOTE: real Twitch clears an invalid token whenever it sees one, so put it back before each step that needs it; seen 2026-11-07
  const fakeLogin = () => sw.evaluate(() => chrome.cookies.set({ url: 'https://www.twitch.tv', name: 'auth-token', value: 'e2einvalidtoken0000000000000000', domain: '.twitch.tv', secure: true }));
  const campaignTabs = () => ctx.pages().filter((p) => p.url().includes('/drops/campaigns')).length;
  const dirRows = (page) => page.$$eval('#dir-list .dir-row', (rows) => rows.map((r) => r.querySelector('.strong').textContent));

  await popup.bringToFront();
  assert.equal(await popup.isVisible('#view-mine'), true, 'must open on My Drops so a warning is seen first');
  assert.equal(campaignPageLoads, 0, 'nothing loads until the tab is opened');
  await sw.evaluate(() => { self.__created = []; chrome.tabs.onCreated.addListener((t) => self.__created.push(t.active)); });
  await popup.click('#tab-all');
  await popup.waitForSelector('#dir-list .dir-row', { timeout: 15000 });
  let dirText = await popup.textContent('#dir-status');
  assert.match(dirText, /^117 active, updated /, 'expired and ended campaigns must not count');
  let rows = await dirRows(popup);
  assert.equal(rows[0], 'Tracked Game', 'your campaign comes first');
  assert.equal(rows[1], 'Pokémon Night Out Campaign', 'then the sitewide reward');
  assert.equal(rows.includes('Expired Game'), false);
  assert.equal(rows.includes('Ended Still Active'), false);
  assert.match(await popup.textContent('#dir-list .dir-row .tag'), /^Next drop \d+%$/);
  assert.equal(campaignPageLoads, 1);
  assert.deepEqual(await sw.evaluate(() => self.__created), [false], 'the tab must open in the background');
  await until(popup, async () => (await chrome.tabs.query({ url: 'https://www.twitch.tv/drops/campaigns*' })).length === 0);
  assert.equal(campaignTabs(), 0, 'the background tab must close itself');
  step('All Drops: opened from a background tab that closes itself; yours first, expired and ended left out');

  await popup.waitForTimeout(300);
  await popup.setViewportSize({ width: 326, height: 600 });
  const popupFit = await popup.evaluate(() => {
    const list = document.getElementById('dir-list');
    return { page: document.documentElement.scrollHeight, listMax: getComputedStyle(list).maxHeight, scrolls: list.scrollHeight > list.clientHeight, height: list.clientHeight, width: document.querySelector('.panel').offsetWidth, sideways: list.scrollWidth - list.clientWidth };
  });
  assert.ok(popupFit.page <= 600, `popup must fit its 600px limit: ${JSON.stringify(popupFit)}`);
  assert.equal(popupFit.scrolls, true);
  assert.equal(popupFit.width, 326);
  assert.equal(popupFit.sideways, 0);
  assert.notEqual(popupFit.listMax, 'none', 'the CSS size must really apply in a browser');
  await popup.screenshot({ path: join(out, '17-all-drops.png') });
  step(`117 campaigns fit: list scrolls inside (${popupFit.height}px), panel ${popupFit.page}px with no scroll of its own`);

  await popup.fill('#dir-search', 'game 11');
  await popup.waitForFunction(() => document.querySelectorAll('#dir-list .dir-row').length < 10);
  assert.match(await popup.textContent('#dir-status'), /^\d+ of 117 active/);
  await popup.click('#dir-list .dir-row summary');
  const opened = await popup.$eval('#dir-list .dir-row', (r) => ({ open: r.open, links: [...r.querySelectorAll('a')].map((a) => [a.textContent, a.href]) }));
  assert.equal(opened.open, true);
  assert.deepEqual(opened.links.map((l) => l[0]), ['Browse streams', 'Link account']);
  assert.match(opened.links[0][1], /^https:\/\/www\.twitch\.tv\/directory\/game\/Game%2011/);
  await popup.waitForTimeout(1500);
  assert.equal(await popup.$eval('#dir-list .dir-row', (r) => r.open), true, 'the 1s refresh must not close an open row');
  await popup.screenshot({ path: join(out, '18-all-drops-search.png') });
  await popup.fill('#dir-search', 'zzzz');
  await popup.waitForFunction(() => /No active Drops match/.test(document.getElementById('dir-list').textContent));
  await popup.fill('#dir-search', '');
  step('search filters and says when nothing matches; an open row survives the 1s refresh');

  await popup.click('#tab-mine');
  assert.equal(await popup.isVisible('#verdict'), true);
  await popup.click('#tab-all');
  await popup.waitForSelector('#dir-list .dir-row');
  await popup.waitForTimeout(400);
  assert.equal(campaignPageLoads, 1, 'a fresh list must not open another tab');
  step('reopening the tab uses the saved list and opens nothing');

  dashboardMode = 'integrity';
  await fakeLogin();
  await popup.click('#dir-refresh');
  await popup.waitForFunction(() => !document.getElementById('dir-error').hidden, null, { timeout: 15000 });
  assert.match(await popup.textContent('#dir-error'), /changed how this list loads/);
  assert.equal((await dirRows(popup)).length, 117, 'a failure must keep the last list');
  await until(popup, async () => (await chrome.tabs.query({ url: 'https://www.twitch.tv/drops/campaigns*' })).length === 0);
  await popup.screenshot({ path: join(out, '19-all-drops-failed.png') });
  step('integrity failure: says so, keeps the last list, closes the tab');

  dashboardMode = 'silent';
  await fakeLogin();
  await popup.click('#dir-refresh');
  await popup.waitForFunction(() => /did not answer/.test(document.getElementById('dir-error').textContent), null, { timeout: 35000 });
  assert.equal(await popup.$eval('#foot-link', (a) => a.href), 'https://www.twitch.tv/drops/campaigns', 'the fallback link must be there');
  await until(popup, async () => (await chrome.tabs.query({ url: 'https://www.twitch.tv/drops/campaigns*' })).length === 0);
  const beforeRetry = campaignPageLoads;
  await popup.click('#tab-mine');
  await popup.click('#tab-all');
  await popup.waitForTimeout(600);
  assert.equal(campaignPageLoads, beforeRetry, 'a recent failure must not reopen a tab on every click');
  step('Twitch\'s page never answering: times out, tab closed, offers the link, no retry on every click');

  dashboardMode = 'ok';
  dashboardBody = buildDashboard(3, [liveCampaign(903, { game: { boxArtURL: null, displayName: 'New <b>Game</b>', id: '903' } })]);
  const visit = await ctx.newPage();
  await visit.goto('https://www.twitch.tv/drops/campaigns');
  await visit.waitForFunction(() => document.title === 'read:2', null, { timeout: 8000 });
  await popup.bringToFront();
  await popup.waitForFunction(() => document.querySelectorAll('#dir-list .dir-row').length === 6, null, { timeout: 8000 });
  assert.equal(await popup.isVisible('#dir-error'), false, 'a good answer clears the failure');
  const injected = await popup.$$eval('#dir-list b', (b) => b.length);
  assert.equal(injected, 0, 'names from Twitch must never become markup');
  await visit.close();
  step('visiting Twitch\'s page refreshes the list by itself and clears the failure; names cannot inject markup');

  await popup.evaluate(async () => {
    const { directory } = await chrome.storage.local.get('directory');
    await chrome.storage.local.set({ directory: { ...directory, at: directory.at - 3 * 3600000, triedAt: directory.at - 3 * 3600000 } });
  });
  await fakeLogin();
  const beforeBadges = campaignPageLoads;
  await popup.click('#tab-badges');
  await popup.waitForFunction(() => /Includes Pokémon Night Out Themed Poke Ball/.test(document.getElementById('unearned-list').textContent));
  assert.match(await popup.textContent('#unearned-list'), /Pokémon Night Out Campaign/, 'the row keeps the campaign name');
  assert.doesNotMatch(await popup.textContent('#unearned-list'), /Open a channel in it/, 'no row asks for a visit any more');
  assert.doesNotMatch(await popup.$eval('#unearned-list .dir-row .strong', (n) => n.textContent), /Poke Ball/, 'the one reward the list names is not the row\'s name: it is not all of it');
  await popup.waitForFunction(() => /^Sitewide list updated \d+s ago$/.test(document.getElementById('unearned-status').textContent), null, { timeout: 15000 });
  assert.equal(campaignPageLoads, beforeBadges + 1, 'opening Badges when stale auto-loads once');
  await popup.screenshot({ path: join(out, '29-badges-sitewide-unseen.png') });
  // WARNING: 6 minutes passes RESOLVE_GAP_MS (5m, extension/background.js) while the directory (30m) stays fresh, seen 2026-12-01
  await advance(6, 0);
  await popup.evaluate(async () => {
    const { directory } = await chrome.storage.local.get('directory');
    await chrome.storage.local.set({
      directory: {
        ...directory,
        campaigns: [
          ...directory.campaigns,
          { kind: 'drop', id: 'e2e-tg-hold', name: 'Slow Game Badge', game: 'Slow Game', owner: 'Twitch Gaming', art: null, startAt: Date.now() - 1000, endAt: Date.now() + 86400000, drops: 1, minutes: 30, subs: false },
        ],
      },
    });
  });
  await sw.evaluate(() => {
    self.__gameLiveCalls = 0;
    self.__gameLiveGate = new Promise((r) => { self.__releaseGameLive = r; });
  });
  await popup.click('#tab-mine');
  await popup.click('#tab-badges');
  for (let i = 0; i < 30 && !(await sw.evaluate(() => self.__gameLiveCalls)); i++) await popup.waitForTimeout(50);
  assert.equal(await sw.evaluate(() => self.__gameLiveCalls), 1, 'fresh Badges open kicks off signed-out resolution for unresolved Twitch Gaming games');
  assert.equal(campaignPageLoads, beforeBadges + 1, 'reopening Badges while fresh opens nothing');
  assert.deepEqual(
    await popup.$eval('#unearned-load', (b) => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }),
    [24, 24],
    'refresh icon stays 24x24 over .round',
  );
  await fakeLogin();
  await popup.focus('#unearned-load');
  await popup.keyboard.press('Enter');
  await popup.waitForFunction(() => document.getElementById('unearned-load').getAttribute('aria-disabled') === 'true');
  assert.equal(await popup.$eval('#unearned-load', (b) => getComputedStyle(b).opacity), '0.5', 'and is dimmed');
  await popup.keyboard.press('Enter');
  assert.equal(await popup.evaluate(() => document.activeElement?.id), 'unearned-load', 'the focus stays on Refresh while it loads');
  await popup.locator('#view-badges').screenshot({ path: join(out, '29b-badges-loading.png') });
  await popup.waitForFunction(() => document.getElementById('unearned-load').getAttribute('aria-disabled') === 'false', null, { timeout: 15000 });
  assert.equal(await popup.evaluate(() => document.activeElement?.id), 'unearned-load', 'and after it');
  assert.equal(campaignPageLoads, beforeBadges + 2, 'forced Refresh runs even while GameLive is in flight');
  await until(popup, async () => (await chrome.tabs.query({ url: 'https://www.twitch.tv/drops/campaigns*' })).length === 0);
  await sw.evaluate(() => { self.__releaseGameLive?.(); self.__gameLiveGate = null; self.__releaseGameLive = null; });
  dashboardMode = 'integrity';
  await fakeLogin();
  await popup.click('#unearned-load');
  await popup.waitForFunction(() => /changed how this list loads/.test(document.getElementById('unearned-error').textContent), null, { timeout: 15000 });
  assert.match(await popup.textContent('#unearned-list'), /Pokémon Night Out Campaign/, 'a failure keeps the list');
  await until(popup, async () => (await chrome.tabs.query({ url: 'https://www.twitch.tv/drops/campaigns*' })).length === 0);
  dashboardMode = 'ok';
  await popup.click('#tab-all');
  step('Badges tab: auto-loads when stale, skips when fresh, refresh icon forces reload, failure keeps the list');

  await sw.evaluate(() => chrome.cookies.remove({ url: 'https://www.twitch.tv', name: 'auth-token' }));
  const beforeOut = campaignPageLoads;
  await popup.click('#dir-refresh');
  await popup.waitForFunction(() => /Log in/.test(document.getElementById('dir-error').textContent));
  assert.equal(campaignPageLoads, beforeOut);
  step('signed out: says so and opens nothing');

  dashboardBody = buildDashboard(115);
  await fakeLogin();
  await popup.click('#dir-refresh');
  await popup.waitForFunction(() => document.querySelectorAll('#dir-list .dir-row').length === 117, null, { timeout: 15000 });
  await alpha.bringToFront();
  await alpha.setViewportSize({ width: 400, height: 720 });
  await alpha.evaluate(() => {
    window.__keys = 0;
    document.addEventListener('keydown', () => { window.__keys++; });
    document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click();
  });
  await alpha.waitForFunction(() => document.getElementById('drops-tracker-panel')?.style.visibility === '');
  await alpha.click('#drops-tracker-panel #tab-all');
  await alpha.waitForSelector('#drops-tracker-panel #dir-list .dir-row');
  const chatFit = await alpha.evaluate(() => {
    const host = document.getElementById('drops-tracker-panel');
    const list = host.shadowRoot.getElementById('dir-list');
    const chip = document.getElementById('drops-tracker-chip').getBoundingClientRect();
    const r = host.getBoundingClientRect();
    return { extraY: host.scrollHeight - host.clientHeight, extraX: host.scrollWidth - host.clientWidth, top: r.top, gap: chip.top - r.bottom, scrolls: list.scrollHeight > list.clientHeight, width: host.shadowRoot.querySelector('.panel').offsetWidth, avail: host.style.getPropertyValue('--dt-avail') };
  });
  assert.deepEqual([chatFit.extraY, chatFit.extraX], [0, 0], `chat panel must not scroll: ${JSON.stringify(chatFit)}`);
  assert.ok(chatFit.top >= 0 && chatFit.gap >= 0, JSON.stringify(chatFit));
  assert.equal(chatFit.scrolls, true);
  await alpha.screenshot({ path: join(out, '20-all-drops-in-chat.png') });
  await alpha.click('#drops-tracker-panel #dir-search');
  await alpha.keyboard.type('fm');
  assert.equal(await alpha.inputValue('#drops-tracker-panel #dir-search'), 'fm');
  assert.equal(await alpha.evaluate(() => window.__keys), 0, 'typed letters must not reach Twitch\'s page shortcuts');
  await alpha.click('#drops-tracker-panel #tab-badges');
  await alpha.waitForSelector('#drops-tracker-panel #unearned-list .dir-row');
  await alpha.locator('#drops-tracker-panel #unearned-list .dir-row summary').first().click();
  const unearnedFit = await alpha.evaluate(() => { const h = document.getElementById('drops-tracker-panel'); return [h.scrollHeight - h.clientHeight, h.scrollWidth - h.clientWidth]; });
  assert.deepEqual(unearnedFit, [0, 0], 'the Badges tab must not scroll');
  await alpha.screenshot({ path: join(out, '30-badges-not-earned-in-chat.png') });
  await alpha.click('#drops-tracker-panel #tab-all');
  await alpha.click('#drops-tracker-panel #dir-search');
  await alpha.keyboard.press('Escape');
  await alpha.waitForFunction(() => !document.getElementById('drops-tracker-panel'));
  step(`in chat: list fits above the chip (${chatFit.avail} free), typing stays out of Twitch's shortcuts, Escape still closes`);

  await popup.bringToFront();
  await popup.evaluate(async () => {
    const t = await chrome.tabs.create({ url: 'https://www.twitch.tv/drops/campaigns', active: false });
    await chrome.storage.local.set({ directoryTab: t.id });
  });
  await fakeLogin();

  await sw.evaluate(() => { self.__realFakeFetch = self.fetch; self.fetch = async () => { throw new TypeError('offline'); }; });
  s = await poll();
  assert.equal(s.verdict.code, 'error');
  assert.equal(await badgeText(), '?');
  assert.equal(s.active.length, 1);
  await shot('5-network-error');
  step('network failure: Cannot read Twitch, not Stalled, last data kept');

  const stored = await popup.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));
  assert.ok(!stored.includes('e2einvalidtoken'), 'token leaked into storage');
  step('auth token is not in extension storage');

  await alpha.bringToFront();
  await alpha.evaluate(() => { document.getElementById('drops-tracker-chip').dataset.old = 'yes'; });
  // NOTE: chrome.runtime.reload() leaves a command-line-loaded extension unloaded (ERR_BLOCKED_BY_CLIENT), so use the brave://extensions Reload call; seen 2026-11-07
  const extensionsPage = await ctx.newPage();
  await extensionsPage.goto('chrome://extensions/');
  // NOTE: with Developer mode off the browser disables an unpacked extension on reload (unsupportedDeveloperExtension); seen 2026-11-07
  await extensionsPage.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }));
  await extensionsPage.evaluate((id) => chrome.developerPrivate.reload(id, { failQuietly: false }), extId);
  await alpha.bringToFront();
  await alpha.waitForFunction(() => {
    const c = document.querySelectorAll('#drops-tracker-chip');
    return c.length === 1 && !c[0].dataset.old;
  }, null, { timeout: 15000 }).catch(async (e) => {
    const seen = await alpha.evaluate(() => [...document.querySelectorAll('#drops-tracker-chip')].map((c) => ({ old: c.dataset.old, tone: c.dataset.tone })));
    const info = await extensionsPage.evaluate((id) => new Promise((res) => chrome.developerPrivate.getExtensionInfo(id, (x) => res(x && { state: x.state, reasons: x.disableReasons, runtimeErrors: x.runtimeErrors?.map((r) => r.message), manifestErrors: x.manifestErrors?.map((r) => r.message), location: x.location }))), extId).catch((err) => err.message.split('\n')[0]);
    console.log('reload diag chips', JSON.stringify(seen), 'workers', ctx.serviceWorkers().length, 'info', JSON.stringify(info));
    throw e;
  });
  await alpha.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
  await alpha.waitForSelector('#drops-tracker-panel .panel');
  step('extension reload: open tab ends with exactly one working chip, no tab reload needed');
  for (let i = 0; i < 40 && campaignTabs() > 0; i++) await alpha.waitForTimeout(250);
  assert.equal(campaignTabs(), 0, 'a tab left by a dead worker must be closed on the next wake');
  step('a background tab left behind by a dead worker closes on the next wake');

  const staleDir = mkdtempSync(join(tmpdir(), 'drops-e2e-stale-'));
  const staleExt = join(staleDir, 'ext');
  cpSync(ext, staleExt, { recursive: true });
  const staleManifest = JSON.parse(readFileSync(join(staleExt, 'manifest.json')));
  staleManifest.web_accessible_resources[0].resources = staleManifest.web_accessible_resources[0].resources.filter((r) => r !== 'lib/directory.js');
  writeFileSync(join(staleExt, 'manifest.json'), JSON.stringify(staleManifest));
  const staleCtx = await chromium.launchPersistentContext(join(staleDir, 'profile'), {
    executablePath: BROWSER,
    headless: true,
    args: [`--disable-extensions-except=${staleExt}`, `--load-extension=${staleExt}`],
  });
  try {
    await staleCtx.route('https://www.twitch.tv/**', (r) => r.fulfill({ contentType: 'text/html', body: FAKE_CHANNEL }));
    const page = await staleCtx.newPage();
    const uncaught = [];
    page.on('pageerror', (e) => uncaught.push(e.message));
    await page.goto('https://www.twitch.tv/golf');
    await page.waitForFunction(() => document.getElementById('drops-tracker-chip')?.dataset.tone, null, { timeout: 8000 });
    await page.evaluate(() => document.getElementById('drops-tracker-chip').shadowRoot.querySelector('button').click());
    await page.waitForSelector('#drops-tracker-panel #panel-failed', { timeout: 5000 });
    assert.match(await page.textContent('#drops-tracker-panel #panel-failed'), /Reload it on your browser's extensions page/);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.getElementById('drops-tracker-panel'));
    assert.deepEqual(uncaught, []);
    step('panel blocked by a stale manifest: chip stays, click says to reload it on the extensions page, Escape closes it');
  } finally {
    await staleCtx.close();
    rmSync(staleDir, { recursive: true, force: true });
  }

  console.log(`\nE2E PASS. Screenshots in ${out}`);
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}
