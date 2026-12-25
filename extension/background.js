import { fetchSnapshot, extractHashes, parseLogin, parseDirectory, parseDayRewards, mergeDayRewards, parseClaimedGroups, mergeClaimedGroups, parseRepeatProgress, mergeRepeatProgress, mergeSeenBadges, parsePageSubBadges, mergeSubBadges, fetchGlobalBadges, matchGlobalBadges, nameable, resolveGlobalBadgeGames, unresolvedGlobalBadgeCampaigns, carryNoBadge, settleNoBadge, loginPrint, TwitchError } from './lib/twitch.js';
import { update, events, badge, warning, rewardsDue } from './lib/tracker.js';
import { normalize, notifiable, refreshDue, autoReloadStep, DROPS_PAGES } from './lib/settings.js';
import { CAMPAIGNS_PAGE, LOAD_TIMEOUT_MS, isFresh, failedDirectory } from './lib/directory.js';
import { logEntry, addMinute } from './lib/minutelog.js';
import { extractOps, addPageOps, pageKind, MAX_PAGE_OPS } from './lib/pageops.js';
import { earnedDue, EARNED_EVERY_MS, EARNED_OPEN_MS } from './lib/badges.js';

let earnedAskedAt = null;
let earnedWanted = false;

const ALARM = 'poll';
const MAX_TABS = 20;
const TWITCH_TABS = ['*://www.twitch.tv/*', '*://m.twitch.tv/*'];
const INJECT_TIMEOUT_MS = 5000;
const POLL_TIMEOUT_MS = 40000;

function limit(promise, ms, message) {
  let timer;
  const expired = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); });
  return Promise.race([promise, expired]).finally(() => clearTimeout(timer));
}

// NOTE: runs inside the Twitch tab, stateless on purpose: no content script to orphan on extension reload, seen 2026-11-07
function readPlayer() {
  const videos = [...document.querySelectorAll('video')];
  const area = (v) => { const r = v.getBoundingClientRect(); return r.width * r.height; };
  const v = videos.sort((a, b) => area(b) - area(a))[0];
  if (!v) return { hasVideo: false, hidden: document.hidden };
  return {
    hasVideo: true,
    paused: v.paused,
    ended: v.ended,
    readyState: v.readyState,
    currentTime: v.currentTime,
    muted: v.muted || v.volume === 0,
    hidden: document.hidden,
    playerMuted: v.muted,
    volumeZero: v.volume === 0,
    videoHeight: v.videoHeight,
    // NOTE: not seen on a real ad yet; if Twitch names these differently this just reads false, seen 2026-11-07
    ad: !!document.querySelector('[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"]'),
  };
}

function paintPill(w, sameEpisode) {
  const ID = 'drops-tracker-pill';
  let host = document.getElementById(ID);
  if (!w) {
    // NOTE: removing it forgets a dismissal, so it is only hidden until the episode ends, seen 2026-12-25.
    if (sameEpisode) host?.style.setProperty('display', 'none');
    else host?.remove();
    return;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = ID;
    host.style.cssText = 'position:fixed;top:56px;left:50%;transform:translateX(-50%);z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      div{display:flex;align-items:center;gap:8px;padding:2px 2px 2px 10px;border-radius:4px;
        background:var(--color-background-float,#323239);color:var(--color-text-base,#efeff1);
        font:600 12px/1.4 var(--font-base,Inter,"Helvetica Neue",Helvetica,Arial,sans-serif);white-space:nowrap;
        box-shadow:var(--shadow-elevation-2,0 4px 8px rgba(0,0,0,.6),0 0 4px rgba(0,0,0,.4))}
      i{width:8px;height:8px;border-radius:50%;background:var(--color-fill-error,#ff4f4d)}
      button{all:unset;cursor:pointer;width:24px;height:24px;border-radius:9000px;text-align:center;line-height:24px;font-size:16px;font-weight:400}
      button:hover{background:var(--color-background-button-text-hover,rgba(83,83,95,.48))}
      button:focus-visible{outline:2px solid var(--color-background-progress-status,#a970ff)}
    </style><div><i></i><span></span><button aria-label="Dismiss">×</button></div>`;
    root.querySelector('button').addEventListener('click', () => {
      host.dataset.dismissed = host.dataset.key;
      host.style.display = 'none';
    });
  }
  // NOTE: the top layer hides anything outside the fullscreen element, so follow it there, seen 2026-11-07
  const parent = document.fullscreenElement || document.documentElement;
  if (host.parentNode !== parent) parent.append(host);
  host.dataset.key = w.key;
  const label = host.shadowRoot.querySelector('span');
  label.textContent = w.short;
  label.title = w.message;
  host.style.display = host.dataset.dismissed === w.key ? 'none' : '';
}

async function paintWarnings(prevWarning, nextWarning, notifiedKey) {
  if (!prevWarning && !nextWarning) return;
  const tabs = (await chrome.tabs.query({ url: TWITCH_TABS })).slice(0, MAX_TABS);
  await Promise.all(tabs.filter((t) => !t.discarded && !t.frozen).map((t) => limit(
    chrome.scripting.executeScript({ target: { tabId: t.id }, func: paintPill, args: [nextWarning, !!notifiedKey] }),
    INJECT_TIMEOUT_MS,
    'Tab did not answer',
  ).catch(() => {})));
}

async function readStreams() {
  const tabs = (await chrome.tabs.query({ url: TWITCH_TABS })).slice(0, MAX_TABS);
  return Promise.all(tabs.map(async (tab) => {
    let player = null;
    if (!tab.discarded && !tab.frozen) {
      try {
        const [res] = await limit(
          chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPlayer }),
          INJECT_TIMEOUT_MS,
          'Tab did not answer',
        );
        player = res?.result ?? null;
      } catch {
        player = null;
      }
    }
    return {
      tabId: tab.id,
      login: parseLogin(tab.url),
      tab: { discarded: !!tab.discarded, frozen: !!tab.frozen, active: !!tab.active, tabMuted: !!tab.mutedInfo?.muted },
      player,
    };
  }));
}

let hashWrites = Promise.resolve();
function updateHashes(change) {
  hashWrites = hashWrites.then(async () => {
    const { hashes } = await chrome.storage.local.get('hashes');
    const next = change(hashes ?? {});
    if (next) await chrome.storage.local.set({ hashes: next });
  }).catch(() => {});
  return hashWrites;
}

function saveWorkingHashes(working) {
  return updateHashes((h) => {
    const same = Object.entries(working).every(([op, hash]) => h.working?.[op] === hash);
    return same ? null : { ...h, working: { ...h.working, ...working } };
  });
}

const PAGE_OPS_FLUSH_MS = 5000;
// NOTE: bound: pendingOps holds one entry per operation name, capped like the stored map, seen 2026-11-19
const pendingOps = new Map();
let pageOpsTimer = null;
function notePageOps(body, tabId) {
  const ops = extractOps(body);
  if (!ops.length) return;
  for (const o of ops) if (pendingOps.size < MAX_PAGE_OPS || pendingOps.has(o.op)) pendingOps.set(o.op, { ...o, tabId });
  pageOpsTimer ??= setTimeout(() => {
    pageOpsTimer = null;
    // NOTE: chained so two flushes never read and write the map over each other, seen 2026-11-19
    pageOpsWrites = pageOpsWrites.then(flushPageOps);
  }, PAGE_OPS_FLUSH_MS);
}
let pageOpsWrites = Promise.resolve();
async function flushPageOps() {
  const batch = [...pendingOps.values()];
  pendingOps.clear();
  try {
    const where = new Map();
    for (const tabId of new Set(batch.map((o) => o.tabId))) {
      const tab = tabId >= 0 ? await chrome.tabs.get(tabId).catch(() => null) : null;
      where.set(tabId, tab?.url ? pageKind(tab.url, !!parseLogin(tab.url)) : 'unknown');
    }
    const { pageOps } = await chrome.storage.local.get('pageOps');
    let next = pageOps;
    for (const [tabId, kind] of where) next = addPageOps(next, batch.filter((o) => o.tabId === tabId), kind, Date.now());
    await chrome.storage.local.set({ pageOps: next });
  } catch {
  }
}

// NOTE: self-repair for rotated hashes: only the request body is requested (no token) and only the operations in PINNED are kept, seen 2026-11-07
chrome.webRequest.onBeforeRequest.addListener((details) => {
  if (!/^https:\/\/(www|m)\.twitch\.tv$/.test(details.initiator ?? '')) return;
  const chunks = details.requestBody?.raw;
  if (!chunks?.length) return;
  const decoder = new TextDecoder();
  const body = chunks.map((c) => (c.bytes ? decoder.decode(c.bytes) : '')).join('');
  notePageOps(body, details.tabId);
  const seen = extractHashes(body);
  if (!Object.keys(seen).length) return;
  updateHashes((h) => {
    const same = Object.entries(seen).every(([op, hash]) => h.learned?.[op] === hash);
    return same ? null : { ...h, learned: { ...h.learned, ...seen } };
  });
}, { urls: ['https://gql.twitch.tv/*'], types: ['xmlhttprequest'] }, ['requestBody']);

// NOTE: no cookie event says the sign-in changed: Chrome sends none for a .twitch.tv cookie to an extension with only www.twitch.tv, tried 2026-11-24
async function checkLogin(token) {
  try {
    const print = await loginPrint(token);
    const { loginPrint: before } = await chrome.storage.session.get('loginPrint');
    return { loginPrint: print, accountChanged: !!before && before !== print };
  } catch {
    return {};
  }
}

async function observe(prev) {
  const cookie = await chrome.cookies.get({ url: 'https://www.twitch.tv', name: 'auth-token' });
  if (!cookie?.value) {
    // NOTE: Twitch's other login cookie still being there means it moved the token, not that you left, seen 2026-11-07
    const other = await chrome.cookies.get({ url: 'https://www.twitch.tv', name: 'twilight-user' });
    return other?.value
      ? { error: { kind: 'api_changed', message: 'Twitch changed how it stores your login' } }
      : { error: { kind: 'auth', message: 'Not logged in to Twitch in this browser' } };
  }
  const login = await checkLogin(cookie.value);
  const tabs = await readStreams();
  const relevant = tabs.filter((t) => t.login || (t.player?.hasVideo && !t.player.paused));
  try {
    const { hashes, dayRewards, claimedGroups, repeatProgress, directory } = await chrome.storage.local.get(['hashes', 'dayRewards', 'claimedGroups', 'repeatProgress', 'directory']);
    const askRewards = rewardsDue(prev, Date.now());
    const askEarned = earnedDue(directory, earnedAskedAt, Date.now(), earnedWanted ? EARNED_OPEN_MS : EARNED_EVERY_MS);
    const snap = await fetchSnapshot(cookie.value, relevant.map((t) => t.login).filter(Boolean), fetch, hashes ?? {}, { askRewards, askEarned });
    // NOTE: only an ask really sent counts; a poll that failed before it (Inventory) leaves both for the next, seen 2026-11-29
    if (snap.askedEarned) {
      earnedAskedAt = Date.now();
      earnedWanted = false;
    }
    await saveWorkingHashes(snap.working);
    return {
      ...login,
      campaigns: snap.campaigns,
      rewards: snap.rewards,
      session: snap.session,
      sessions: snap.sessions,
      rewardGroups: snap.rewardGroups,
      subProgress: snap.subProgress,
      subEarned: snap.earned,
      seenBadges: snap.seenBadges,
      seenSubBadges: snap.seenSubBadges,
      dayRewards: Array.isArray(dayRewards) ? dayRewards : [],
      claimedGroups: Array.isArray(claimedGroups) ? claimedGroups : [],
      // NOTE: the last account's days must not be read for this one; they are cleared after the poll that saw the change, seen 2026-12-10
      repeatProgress: Array.isArray(repeatProgress) && !login.accountChanged ? repeatProgress : [],
      streams: relevant.map((t) => ({ ...t, channel: t.login ? snap.channels[t.login] : null })),
    };
  } catch (e) {
    if (e instanceof TwitchError) return { ...login, error: { kind: e.kind, message: e.message } };
    return { ...login, error: { kind: 'bad_response', message: 'Unexpected data from Twitch' } };
  }
}

async function recordMinute(prev, obs, next, now) {
  const entry = logEntry(prev, obs, next, now);
  if (!entry) return;
  const { minuteLog } = await chrome.storage.local.get('minuteLog');
  await chrome.storage.local.set({ minuteLog: addMinute(minuteLog, entry) });
}

let badgeWrites = Promise.resolve();
function rememberBadges(obs, now) {
  badgeWrites = badgeWrites.then(async () => {
    const { seenBadges } = await chrome.storage.local.get('seenBadges');
    const next = mergeSeenBadges(seenBadges, obs.seenBadges, now);
    const same = Array.isArray(seenBadges) && next.length === seenBadges.length && next.every((c, i) => c === seenBadges[i]);
    // NOTE: bound: MAX_SEEN_BADGES, each dropped when its campaign ends (mergeSeenBadges), seen 2026-12-01
    if (!same && (next.length || seenBadges !== undefined)) await chrome.storage.local.set({ seenBadges: next });
  }).catch(() => {});
  return badgeWrites;
}

async function paintBadge(state, prefs) {
  const b = badge(state, prefs);
  await chrome.action.setBadgeText({ text: b.text });
  await chrome.action.setBadgeBackgroundColor({ color: b.color });
  await chrome.action.setTitle({ title: b.title || 'Drops Tracker' });
  if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: '#ffffff' });
}

function notify(ev) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/128.png',
    title: ev.title,
    message: ev.message,
  });
}

// WARNING: only ever the Drops pages: reloading a stream tab would interrupt the watching that earns the drop, seen 2026-11-07
async function refreshDropsPages(now) {
  const { settings, lastDropsRefreshAt } = await chrome.storage.local.get(['settings', 'lastDropsRefreshAt']);
  const { due, nextLastAt } = refreshDue(normalize(settings), lastDropsRefreshAt ?? null, now);
  if (nextLastAt !== (lastDropsRefreshAt ?? null)) await chrome.storage.local.set({ lastDropsRefreshAt: nextLastAt });
  if (!due) return;
  const tabs = await chrome.tabs.query({ url: DROPS_PAGES });
  await Promise.all(tabs.filter((t) => !t.discarded).map((t) => chrome.tabs.reload(t.id).catch(() => {})));
}

// NOTE: only the tab the verdict names, and only if still on a channel, since it may have moved on since the poll, seen 2026-11-07
async function autoReloadHung(state, now) {
  const { settings, autoReload } = await chrome.storage.local.get(['settings', 'autoReload']);
  const step = autoReloadStep(autoReload, state, normalize(settings), now);
  if (JSON.stringify(step.memo) !== JSON.stringify(autoReload ?? null)) await chrome.storage.local.set({ autoReload: step.memo });
  if (step.tabId == null) return;
  const tab = await chrome.tabs.get(step.tabId).catch(() => null);
  if (tab && parseLogin(tab.url)) await chrome.tabs.reload(step.tabId).catch(() => {});
}

// NOTE: Twitch only gives the All Drops list to its own page (integrity check), so a tab loads it and page-hook.js reads the answer, seen 2026-11-07
let captured = null;
let directoryFlight = null;
let lastResolveAt = 0;
let resolveFlight = null;
const RESOLVE_GAP_MS = 5 * 60000;

// NOTE: the flag lives on the saved campaign and is carried over a reload by acceptCapture, so its bound is the list's (DIRECTORY_MAX) and it goes when the campaign leaves the list or a later Load's lookup no longer shows no badge (settleNoBadge). seen 2026-12-10
async function settleNoBadgeMarks(resolved) {
  const { directory } = await chrome.storage.local.get('directory');
  if (!Array.isArray(directory?.campaigns)) return;
  const campaigns = settleNoBadge(directory.campaigns, resolved);
  if (campaigns.every((c, i) => c === directory.campaigns[i])) return;
  await chrome.storage.local.set({ directory: { ...directory, campaigns } });
}

function resolveGlobalBadgesLater(directory, now, { onlyMissing = false } = {}) {
  if (!directory?.campaigns?.length || directory.error) return null;
  if (onlyMissing) {
    if (resolveFlight) return resolveFlight;
    if (lastResolveAt && now >= lastResolveAt && now - lastResolveAt < RESOLVE_GAP_MS) return null;
  }
  const run = async () => {
    const { seenBadges, seenSubBadges, hashes } = await chrome.storage.local.get(['seenBadges', 'seenSubBadges', 'hashes']);
    const slice = unresolvedGlobalBadgeCampaigns(directory, onlyMissing ? seenBadges : [], onlyMissing ? seenSubBadges : [], now, { skipNoBadge: onlyMissing });
    if (!slice.campaigns.length) return;
    lastResolveAt = now;
    const resolved = await resolveGlobalBadgeGames(slice, fetch, hashes ?? {}, now).catch(() => null);
    if (resolved?.seenBadges?.length) await rememberBadges({ seenBadges: resolved.seenBadges }, now).catch(() => {});
    if (resolved?.seenSubBadges?.length) await rememberSubs(resolved.seenSubBadges, null, false).catch(() => {});
    if (resolved) await settleNoBadgeMarks(resolved).catch(() => {});
  };
  const p = (resolveFlight ? resolveFlight.then(run, run) : run()).catch(() => {}).finally(() => {
    if (resolveFlight === p) resolveFlight = null;
  });
  resolveFlight = p;
  return p;
}

async function acceptCapture(item) {
  const now = Date.now();
  const { directory: prev } = await chrome.storage.local.get('directory');
  let next;
  try {
    next = { ...parseDirectory(item, now), at: now, triedAt: now, error: null };
    next = { ...next, campaigns: carryNoBadge(prev?.campaigns, next.campaigns) };
    if (next.campaigns.some(nameable)) next = matchGlobalBadges(next, await fetchGlobalBadges());
  } catch (e) {
    next = failedDirectory(prev, { kind: e instanceof TwitchError ? e.kind : 'bad_response' }, now);
  }
  await chrome.storage.local.set({ directory: next });
  captured?.(next);
  // WARNING: resolution runs after saving the directory so slow GQL lookups never hold the background tab open or trip LOAD_TIMEOUT_MS, seen 2026-11-29
  if (!next.error) resolveGlobalBadgesLater(next, now);
  return next;
}

const leftoverClosed = (async () => {
  const { directoryTab } = await chrome.storage.local.get('directoryTab');
  if (directoryTab == null) return;
  const tab = await chrome.tabs.get(directoryTab).catch(() => null);
  if (tab && !tab.active && tab.url?.startsWith(CAMPAIGNS_PAGE)) await chrome.tabs.remove(tab.id).catch(() => {});
  await chrome.storage.local.remove('directoryTab');
})().catch(() => {});

async function refreshDirectory(force) {
  await leftoverClosed;
  const { directory: prev } = await chrome.storage.local.get('directory');
  const now = Date.now();
  if (!force && isFresh(prev, now)) {
    resolveGlobalBadgesLater(prev, now, { onlyMissing: true });
    return prev;
  }
  const fail = async (kind) => {
    const next = failedDirectory(prev, { kind }, now);
    await chrome.storage.local.set({ directory: next });
    return next;
  };
  const cookie = await chrome.cookies.get({ url: 'https://www.twitch.tv', name: 'auth-token' });
  if (!cookie?.value) return fail('auth');

  let timer;
  const answer = new Promise((resolve) => {
    captured = resolve;
    timer = setTimeout(() => resolve(null), LOAD_TIMEOUT_MS);
  });
  let tabId = null;
  try {
    const tab = await chrome.tabs.create({ url: CAMPAIGNS_PAGE, active: false });
    tabId = tab.id;
    await chrome.storage.local.set({ directoryTab: tabId });
    return (await answer) ?? await fail('timeout');
  } finally {
    clearTimeout(timer);
    captured = null;
    if (tabId != null) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const where = tab?.pendingUrl || tab?.url || '';
      if (tab && !tab.active && where.startsWith(CAMPAIGNS_PAGE)) await chrome.tabs.remove(tabId).catch(() => {});
      await chrome.storage.local.remove('directoryTab');
    }
  }
}

function loadDirectory(force) {
  directoryFlight ??= refreshDirectory(force).finally(() => { directoryFlight = null; });
  return directoryFlight;
}

let inflight = null;

async function pollOnce() {
  const { state: prev } = await chrome.storage.local.get('state');
  const now = Date.now();
  const obs = await observe(prev).catch(() => ({ error: { kind: 'bad_response', message: 'Unexpected data from Twitch' } }));
  // WARNING: a throw here would freeze the badge on its last good news, so it must become a verdict, seen 2026-11-07
  let next;
  try {
    next = update(prev, obs, now);
  } catch {
    next = update(prev, { accountChanged: obs.accountChanged, error: { kind: 'bad_response', message: 'Unexpected data from Twitch' } }, now);
  }
  const evs = events(prev, next, now);
  await chrome.storage.local.set({ state: next });
  if (obs.loginPrint) await chrome.storage.session.set({ loginPrint: obs.loginPrint }).catch(() => {});
  await recordMinute(prev, obs, next, now).catch(() => {});
  await rememberBadges(obs, now).catch(() => {});
  const forget = obs.accountChanged || (next.verdict.code === 'signed_out' && prev?.verdict?.code !== 'signed_out');
  // WARNING: after saving the state: a worker stopped in between sees the account change again and clears again, seen 2026-11-24
  await rememberSubs(obs.seenSubBadges, null, forget).catch(() => {});
  if (forget) await (dayRewardWrites = dayRewardWrites.then(() => chrome.storage.local.remove('repeatProgress')).catch(() => {}));
  const prefs = normalize((await chrome.storage.local.get('settings')).settings);
  await paintBadge(next, prefs);
  // WARNING: before anything slow: saving above has already marked these as sent, seen 2026-11-07
  evs.filter((e) => notifiable(e, prefs)).forEach(notify);
  await paintWarnings(prev?.notifiedWarning, warning(next, now), next.notifiedWarning);
  await refreshDropsPages(now).catch(() => {});
  await autoReloadHung(next, now).catch(() => {});
  return next;
}

let pollStartedAt = 0;

function poll() {
  if (!inflight) pollStartedAt = Date.now();
  inflight ??= limit(pollOnce(), POLL_TIMEOUT_MS, 'Poll timed out').finally(() => { inflight = null; });
  return inflight;
}

const pollQuietly = () => { poll().catch(() => {}); };

const SOON_GAP_MS = 10000;
let soonTimer = null;
function pollSoon() {
  if (inflight) {
    inflight.catch(() => {}).finally(() => { pollSoon().catch(() => {}); });
    return Promise.resolve(null);
  }
  const wait = pollStartedAt + SOON_GAP_MS - Date.now();
  if (wait <= 0) return poll();
  soonTimer ??= setTimeout(() => { soonTimer = null; pollQuietly(); }, wait);
  return Promise.resolve(null);
}

function ensureAlarm() {
  chrome.alarms.create(ALARM, { periodInMinutes: 1 });
}

// NOTE: alarms normally survive restarts, but losing one would stop tracking for good, so check on every wake, seen 2026-11-07
chrome.alarms.get(ALARM).then((a) => { if (!a) ensureAlarm(); });

async function injectOpenTabs() {
  const tabs = (await chrome.tabs.query({ url: TWITCH_TABS })).slice(0, MAX_TABS);
  await Promise.all(tabs.filter((t) => !t.discarded).map((t) => chrome.scripting
    .executeScript({ target: { tabId: t.id }, files: ['content.js'] })
    .catch(() => {})));
}

chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); pollQuietly(); injectOpenTabs(); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); pollQuietly(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) pollQuietly(); });
chrome.notifications.onClicked.addListener((id) => {
  chrome.notifications.clear(id);
  chrome.tabs.create({ url: 'https://www.twitch.tv/drops/inventory' });
});

let dayRewardWrites = Promise.resolve();
function acceptDayRewards(item) {
  const parsed = parseDayRewards(item);
  const claims = parseClaimedGroups(item);
  let repeats = null;
  try {
    repeats = parseRepeatProgress(item);
  } catch {
  }
  let subs = null;
  try {
    subs = parsePageSubBadges(item, Date.now());
  } catch {
  }
  if (subs?.badges.length || subs?.listed.length) rememberSubs(subs.badges, subs, false).catch(() => {});
  if (!parsed?.length && !claims?.listed.length && !repeats?.length) return Promise.resolve(false);
  dayRewardWrites = dayRewardWrites.then(async () => {
    const stored = await chrome.storage.local.get(['dayRewards', 'claimedGroups', 'repeatProgress']);
    // NOTE: bound: MAX_DAY_GROUPS, MAX_CLAIMED_GROUPS and MAX_REPEAT_GROUPS, enforced by the merges, seen 2026-11-23
    await chrome.storage.local.set({
      ...(repeats?.length ? { repeatProgress: mergeRepeatProgress(stored.repeatProgress, repeats, Date.now()) } : {}),
      ...(parsed?.length ? { dayRewards: mergeDayRewards(stored.dayRewards, parsed, Date.now()) } : {}),
      ...(claims?.listed.length ? { claimedGroups: mergeClaimedGroups(stored.claimedGroups, claims, Date.now()) } : {}),
    });
  }).catch(() => {});
  return dayRewardWrites.then(() => true);
}

function rememberSubs(fresh, claims, forget) {
  dayRewardWrites = dayRewardWrites.then(async () => {
    const now = Date.now();
    const stored = await chrome.storage.local.get(['seenSubBadges', 'subClaimed']);
    const seen = mergeSubBadges(stored.seenSubBadges, fresh, now);
    const was = Array.isArray(stored.seenSubBadges) ? stored.seenSubBadges : null;
    const out = {};
    // NOTE: bound: MAX_SEEN_SUBS (mergeSubBadges) and MAX_CLAIMED_GROUPS (mergeClaimedGroups), seen 2026-11-29
    if (!(was && seen.length === was.length && seen.every((x, i) => x === was[i])) && (seen.length || was)) out.seenSubBadges = seen;
    if (claims?.listed.length) out.subClaimed = mergeClaimedGroups(forget ? [] : stored.subClaimed, claims, now);
    if (Object.keys(out).length) await chrome.storage.local.set(out);
    if (forget && !claims && stored.subClaimed !== undefined) await chrome.storage.local.remove('subClaimed');
  }).catch(() => {});
  return dayRewardWrites;
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === 'poll') {
    (msg.soon === true ? pollSoon() : poll()).then(reply, () => reply(null));
    return true;
  }
  if (msg?.type === 'earned') {
    chrome.storage.local.get('directory').then(({ directory }) => {
      if (!earnedDue(directory, earnedAskedAt, Date.now(), EARNED_OPEN_MS)) return null;
      earnedWanted = true;
      return pollSoon();
    }).then(() => reply(true), () => reply(false));
    return true;
  }
  if (msg?.type === 'directory') {
    loadDirectory(msg.force === true).then(reply, () => reply(null));
    return true;
  }
  if (msg?.type === 'directoryCaptured' && sender.tab && sender.url?.startsWith(CAMPAIGNS_PAGE)) {
    acceptCapture(msg.item).then(() => reply(true), () => reply(false));
    return true;
  }
  if (msg?.type === 'dayRewardsCaptured' && sender.tab && sender.url?.startsWith('https://www.twitch.tv/')) {
    acceptDayRewards(msg.item).then(reply, () => reply(false));
    return true;
  }
  if (msg?.type === 'reloadTab' && Number.isInteger(msg.tabId)) {
    chrome.tabs.reload(msg.tabId).then(() => reply(true), () => reply(false));
    return true;
  }
  return false;
});
