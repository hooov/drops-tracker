/** A full day of watching; the oldest entries are dropped past this. */
export const LOG_MAX = 1440;
/** Fewer minutes than this on either side says nothing yet. */
export const MIN_TO_COMPARE = 10;

/**
 * The panel's minute strip, from the tracker's state.timeline (not this log): the last `span`
 * wall-clock minutes, oldest first, each 'gain', 'miss' (watched, nothing credited) or '' (not
 * watching). Twitch credits on its own clock, so a check can find nothing and the next one two
 * (measured 2026-11-09). That surplus fills the nearest earlier misses, so a late minute is not
 * drawn as lost while the count under it (creditRate in tracker.js) says it was counted.
 */
export function timelineCells(timeline, span = 30) {
  if (!timeline?.length) return [];
  const latest = timeline[timeline.length - 1].m;
  const byMinute = new Map(timeline.map((t) => [t.m, t]));
  const cells = [];
  for (let m = latest - span + 1; m <= latest; m++) {
    const t = byMinute.get(m);
    cells.push(t?.g ? 'gain' : t?.w ? 'miss' : '');
    let surplus = (t?.d ?? 0) - 1;
    for (let i = cells.length - 2; i >= 0 && surplus > 0; i--) {
      if (cells[i] === 'miss') { cells[i] = 'gain'; surplus--; }
    }
  }
  return cells;
}

/** What the tracker knew this minute, or null if nothing was being watched. */
export function logEntry(prev, obs, next, now) {
  const m = Math.floor(now / 60000);
  // NOTE: a failed poll is unknown, so it is never counted as lost. seen 2026-11-07
  if (obs.error) return next.tracking ? { m, x: 1 } : null;
  const eligible = (next.streams || []).filter((s) => s.channelState === 'eligible');
  // NOTE: reward channels are logged too though never judged, to learn whether Twitch's readings there rise every minute; they looked like they did not. seen 2026-11-18
  const reward = (next.streams || []).filter((s) => s.channelState === 'reward');
  if (!eligible.length && !reward.length) return null;
  const primary = [...eligible, ...reward].find((s) => s.credited) || eligible[0] || reward[0];
  const raw = (obs.streams || []).find((s) => s.tabId === primary.tabId);
  const player = raw?.player ?? {};
  const tab = raw?.tab ?? {};
  const before = prev?.tabs?.[primary.tabId];
  let speed = null;
  if (before?.lastTime != null && before.login === primary.login && typeof player.currentTime === 'number') {
    const seconds = (now - before.lastTimeAt) / 1000;
    if (seconds >= 5) speed = Math.max(0, Math.min(200, Math.round(((player.currentTime - before.lastTime) / seconds) * 100)));
  }
  const minute = next.timeline?.[next.timeline.length - 1];
  // NOTE: reward readings come from this poll's answers, not the tracker's session choice, which stays empty until something rises. seen 2026-11-18
  const isReward = primary.channelState === 'reward';
  const group = isReward ? (next.rewardInv?.groups || []).find((g) => primary.campaignIds?.includes(g.campaignId)) : null;
  const sessionHere = isReward ? (obs.sessions || []).find((x) => x.login === primary.login)?.minutes : null;
  return {
    m,
    ...(isReward ? { rw: 1, rm: typeof group?.minutes === 'number' ? group.minutes : null, sm: typeof sessionHere === 'number' ? sessionHere : null } : {}),
    d: minute?.m === m ? minute.d ?? 0 : 0,
    e: eligible.length,
    p: next.streams.filter((s) => s.playerState === 'playing').length,
    c: primary.login,
    cr: primary.credited ? 1 : 0,
    st: primary.playerState,
    h: player.hidden ? 1 : 0,
    a: tab.active ? 1 : 0,
    pm: player.playerMuted ? 1 : 0,
    v0: player.volumeZero ? 1 : 0,
    tm: tab.tabMuted ? 1 : 0,
    q: typeof player.videoHeight === 'number' && player.videoHeight > 0 ? player.videoHeight : null,
    s: speed,
    ad: player.ad ? 1 : 0,
  };
}

/** Adds an entry. A second poll in one minute, from opening the panel, replaces the first. */
export function addMinute(log, entry) {
  const list = Array.isArray(log) ? log : [];
  if (!entry) return list;
  const last = list[list.length - 1];
  if (last?.m === entry.m) {
    // NOTE: a failed poll must not wipe what is known about this minute. seen 2026-11-07
    if (entry.x) return list;
    return [...list.slice(0, -1), { ...entry, s: entry.s ?? last.s ?? null }];
  }
  return [...list, entry].slice(-LOG_MAX);
}

const FACTORS = [
  { yes: 'Two or more streams playing', no: 'One stream playing', test: (e) => (e.p >= 2 ? true : e.p === 1 ? false : null) },
  { yes: 'Tab in background', no: 'Tab in front', test: (e) => e.h === 1 },
  { yes: 'Player muted', no: 'Player sound on', test: (e) => e.pm === 1 || e.v0 === 1 },
  { yes: 'Browser tab muted', no: 'Browser tab not muted', test: (e) => e.tm === 1 },
  { yes: 'Below 480p', no: '480p or above', test: (e) => (e.q == null ? null : e.q < 480) },
  { yes: 'Player running slow', no: 'Player at full speed', test: (e) => (e.s == null ? null : e.s < 90) },
  { yes: 'During an ad', no: 'No ad showing', test: (e) => e.ad === 1 },
];

function tally(entries) {
  const watched = entries.length;
  const counted = Math.min(watched, entries.reduce((sum, e) => sum + (e.d || 0), 0));
  return { watched, counted, pct: watched ? Math.round((counted / watched) * 100) : null };
}

/**
 * Credit rate on each side of each condition, biggest gap first. Showing a gap is not showing a
 * cause: conditions overlap, and only `comparable` rows have enough minutes on both sides to read.
 * Paused minutes are left out and counted apart: Twitch is not losing what nobody was playing, and
 * 52 of them in a muted background tab once made both of those read as the cause. A frozen or
 * asleep player stays in, since those are what this is trying to find.
 */
export function compareMinutes(log) {
  // NOTE: reward minutes are left out; whether Twitch's numbers there move every minute is not known. seen 2026-11-18
  const logged = (Array.isArray(log) ? log : []).filter((e) => e && !e.x && e.e > 0 && !e.rw);
  const minutes = logged.filter((e) => e.st !== 'paused');
  const rows = FACTORS.map((f) => {
    const yes = tally(minutes.filter((e) => f.test(e) === true));
    const no = tally(minutes.filter((e) => f.test(e) === false));
    const comparable = yes.watched >= MIN_TO_COMPARE && no.watched >= MIN_TO_COMPARE;
    return { yesLabel: f.yes, noLabel: f.no, yes, no, comparable, gap: comparable ? Math.abs(yes.pct - no.pct) : -1 };
  }).filter((r) => r.yes.watched > 0 || r.no.watched > 0);
  rows.sort((a, b) => b.gap - a.gap);
  return { total: tally(minutes), rows, paused: logged.length - minutes.length };
}
