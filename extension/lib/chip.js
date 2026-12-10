import { verdictTone } from './states.js';

/** Age of the last poll past which the tracker itself is taken to have stopped (polls run every minute). */
export const STALE_MS = 3 * 60000;

/** First path segments on twitch.tv that are not channels. */
export const RESERVED = new Set([
  '', 'directory', 'drops', 'settings', 'subscriptions', 'wallet', 'inventory', 'friends', 'following',
  'videos', 'search', 'downloads', 'jobs', 'turbo', 'prime', 'store', 'p', 'u', 'moderator', 'popout',
  'dashboard', 'broadcast', 'embed', 'clips', 'collections', 'team', 'event', 'products',
]);

/** The channel a twitch.tv page is about, or null. Lives here so the chip survives without the panel. */
export function channelFromPath(pathname) {
  const parts = (pathname || '').split('/').filter(Boolean).map((p) => p.toLowerCase());
  if (parts[0] === 'popout' || parts[0] === 'moderator') return parts[1] ?? null;
  return parts[0] && !RESERVED.has(parts[0]) ? parts[0] : null;
}

/**
 * Whether a channel page should ask for a check now rather than wait for the minute's poll:
 * 'new' when the last poll did not see this channel (just opened, or a channel change inside
 * Twitch's page), 'shown' when it saw it as a background tab and it is now in front (the headline
 * picks the tab in front, tracker.js frontFirst), null otherwise. content.js asks once per reason
 * and channel; a page the poll never sees (tab 21 and up) must not ask again and again.
 */
export function checkNeeded(state, login, visible) {
  if (!state || !login || !Array.isArray(state.streams)) return null;
  const here = state.streams.find((s) => s.login === login);
  if (!here) return 'new';
  return visible && here.hidden ? 'shown' : null;
}

/**
 * The drops worth showing on this channel, in the tracker's order. `from` names another tab when
 * those drops are earned there instead. login is null when no channel is in view (the toolbar popup
 * over another site). `also`, when set, is the same for the tab Twitch is crediting while this
 * channel has drops of its own: a rising drop is never hidden by another tab's. All Drops still
 * lists every campaign with its progress.
 */
export function channelDrops(state, login, { pending = false } = {}) {
  const active = state?.active ?? [];
  const streams = state?.streams;
  const reached = (d) => d.remaining <= 0;
  const everything = { drops: [...active.filter((d) => !reached(d)), ...active.filter(reached)], from: null };
  if (!Array.isArray(streams) || streams.some((s) => !Array.isArray(s.campaignIds))) return everything;
  const listed = (list) => active.filter((d) => list.some((s) => s.campaignIds.includes(d.campaignId)));
  // NOTE: Twitch can keep a reached drop in Inventory for days (Gold Recap, 2940 of 20, done for today, not earned for good); it is not something a channel can earn, so alone it counts as none and beside others it goes last, seen 2026-12-10
  const on = (list) => {
    const all = listed(list);
    const toEarn = all.filter((d) => !reached(d));
    return toEarn.length ? [...toEarn, ...all.filter(reached)] : [];
  };
  const here = login ? streams.find((s) => s.login === login) : null;
  // NOTE: a failed lookup says nothing about what this channel can earn, so it must not hide progress, seen 2026-11-07
  if (here?.channelState === 'unknown') return everything;
  // WARNING: opt-in (pending): the chip's percentage needs a drop with minutes; pending, resting and not-yet drops are not progress, seen 2026-11-19
  const unseen = pending && here ? (state.pending || []).filter((d) => here.campaignIds.includes(d.campaignId)) : [];
  const restOn = (list) => (pending ? (state.resting || []).filter((d) => list.some((s) => s.campaignIds.includes(d.campaignId))) : []);
  const resting = here ? restOn([here]) : [];
  const done = here ? listed([here]).filter(reached) : [];
  const earners = streams.filter((s) => s.channelState === 'eligible');
  // NOTE: a reward channel is never "eligible" but one Twitch credits is earning; without it a second tab showed a bare full ring, seen 2026-11-19
  const credited = streams.filter((s) => s.credited && (s.channelState === 'eligible' || s.channelState === 'reward'));
  if (here && (on([here]).length || unseen.length)) {
    const own = { drops: [...(on([here]).length ? on([here]) : done), ...unseen, ...resting], from: null };
    // NOTE: two tabs on one campaign list the same drops; the credited tab's section shows only those this tab does not already list, or every second tab doubled its cards
    const other = credited.some((s) => s.login === login) ? [] : on(credited).filter((d) => !own.drops.includes(d));
    const names = credited.map((s) => s.displayName || s.login).join(', ');
    // NOTE: a campaign offered on every channel (GTAVI's day drop) gave each tab drops of its own, so the one really rising was hidden, seen 2026-12-10
    return other.length ? { ...own, also: { drops: other, from: names } } : own;
  }
  const elsewhere = on(credited).length ? credited : earners;
  const drops = on(elsewhere);
  if (drops.length) return { drops, from: elsewhere.length === 1 && elsewhere[0].login !== login ? elsewhere[0].displayName : null };
  // NOTE: resting and not-yet drops show only when no other tab's progress does, or they would read as that tab's; an empty list read as broken, seen 2026-11-22
  const notYet = pending && here ? (state.upcoming || []).filter((d) => here.campaignIds.includes(d.campaignId)) : [];
  if (done.length || resting.length || notYet.length) return { drops: [...done, ...resting, ...notYet], from: null };
  // NOTE: credited on a tab with nothing left to list (an earned channel badge Twitch kept counting); listing every drop in progress would suggest those are rising, seen 2026-11-09
  const sessionLogin = state.session?.login;
  const sessionTab = sessionLogin ? streams.find((s) => s.login === sessionLogin) : null;
  if (sessionTab) {
    const rest = here ? [] : restOn([sessionTab]);
    return { drops: rest, from: rest.length && sessionTab.login !== login ? sessionTab.displayName || sessionTab.login : null };
  }
  // NOTE: a stream outside this browser is listed only off a channel; on one that cannot earn, other games' drops read as its own, seen 2026-11-09
  return state.verdict?.code === 'earning' && !here ? everything : { drops: [], from: null };
}

/**
 * Drops likely earned (tracker.js leftDrops), as cards for My Drops: without one, the drop being
 * watched vanished from the list under a headline about it (walk-through, 2026-11-23). On a
 * channel, that channel's; off one (the toolbar popup), every open channel's. Not progress, so
 * kept out of channelDrops, which the chip's percentage reads. Bound: one per open tab.
 */
export function leftCards(state, login = null) {
  const streams = Array.isArray(state?.streams) ? state.streams : [];
  const out = [];
  for (const s of streams) {
    const d = s.leftDrop;
    if (!d || s.channelState !== 'finished' || (login && s.login !== login)) continue;
    const id = `left:${d.id ?? d.name}`;
    if (out.some((x) => x.id === id)) continue;
    out.push({ id, name: d.name, campaignId: d.campaignId ?? null, game: s.displayName || s.login, image: null, required: d.required, read: Math.min(d.minutes, d.required), likely: true });
  }
  return out;
}

/**
 * The line under "Checking", in the panel and the chip's title. "First" only before anything has
 * counted: on a drop already at 45 of 120 it read as starting over. And how long a wait is normal,
 * which nothing said (walk-through, 2026-11-23). The pace is the measured one: credit lands about
 * every 60 seconds (tracker.js STALL_MS).
 */
export function waitingText(state, login = null) {
  const earners = (state?.streams || []).filter((s) => s.channelState === 'eligible');
  const here = earners.filter((s) => s.login === login);
  const ids = new Set((here.length ? here : earners).flatMap((s) => s.campaignIds || []));
  const begun = (state?.active || []).some((d) => ids.has(d.campaignId) && d.minutes > 0 && d.remaining > 0);
  return `Waiting for the ${begun ? 'next' : 'first'} minute to land. Twitch adds one about every minute.`;
}

/**
 * What the chip shows. `claims` is how many earned drops wait to be claimed, the same list as the
 * panel's "Ready to claim", drawn as a purple count (inside the ring beside the label, or on its
 * corner when chat is narrow) and never as the ring's colour: amber for a reward waiting read as
 * something wrong (Tyler, 2026-11-09). The word "Claim" stays for campaigns still running.
 */
export function chipView(state, now, login = null, prefs = {}) {
  const seen = prefs.claimReminders === false && state ? { ...state, unclaimed: [] } : state;
  const view = chipViewOf(seen, now, login);
  const claims = (seen?.unclaimed || []).length;
  return { ...view, claims };
}

function chipViewOf(state, now, login) {
  if (!state) return { tone: 'idle', text: 'Drops', pct: null, title: 'Drops Tracker is starting' };
  // NOTE: while Twitch credits an unlisted drop, another listed drop's progress would read as what is rising, seen 2026-11-19
  const cc = state.creditedCampaign;
  // NOTE: a drop done for today is listed (resting), so it is not an unlisted credit, seen 2026-12-10.
  const elsewhere = state.verdict?.code === 'earning' && cc && !(state.active || []).some((d) => d.campaignId === cc) && !(state.resting || []).some((d) => d.campaignId === cc);
  const shown = channelDrops(state, login);
  const top = elsewhere ? undefined : (shown.also ?? shown).drops[0];
  const pct = top ? top.pct : null;
  const unknown = (title) => ({ tone: 'unknown', text: 'Drops ?', mark: '?', pct: null, title });
  if (state.lastPollAt && now - state.lastPollAt > STALE_MS) {
    const min = Math.round((now - state.lastPollAt) / 60000);
    return unknown(`Drops Tracker has not updated for ${min} min, so this may be out of date`);
  }
  const v = state.verdict;
  const tone = verdictTone(v);
  const label = pct != null ? `${pct}%` : null;
  const progress = top ? `${top.name}: ${Math.min(top.minutes, top.required)}/${top.required} min.` : '';
  const waiting = (state.unclaimed || []).filter((u) => u.campaignActive);
  const claim = waiting[0];
  switch (v.code) {
    case 'stalled':
      return { tone, text: `Hung ${Math.max(1, Math.round((now - v.since) / 60000))}m`, pct, title: `${progress} ${v.message}`.trim() };
    case 'signed_out':
      return { tone, text: 'Log in', pct, title: 'Not logged in to Twitch, so Drops cannot be tracked' };
    case 'api_changed':
      return unknown(`${v.message || 'Twitch changed its API'}. Opening your Drops page once may fix this.`);
    case 'error':
      return unknown(`${v.message}. Progress is unknown.`);
    default:
      break;
  }
  const connect = waiting.filter((u) => u.needsConnect).length;
  const connectOnly = waiting.length > 0 && connect === waiting.length;
  let claimNote = '';
  if (waiting.length === 1) claimNote = claim.needsConnect ? `${claim.name} is earned; connect your game account to claim it. ` : `${claim.name} is ready to claim. `;
  else if (waiting.length > 1) {
    claimNote = !connect ? `${waiting.length} drops are ready to claim. `
      : connectOnly ? `${waiting.length} drops are earned and need your game account connected to claim. `
        : `${waiting.length} earned drops to claim or connect. `;
  }
  if (v.lost) return { tone, text: 'Stopped', pct, title: `${claimNote}${progress} ${v.message}`.trim() };
  if (v.limited) {
    if (tone === 'unknown') return { ...unknown(`${claimNote}${progress} ${v.message}`.trim()), pct };
    return { tone, text: v.unproven ? label || 'Drops' : 'Not yet', pct, title: `${claimNote}${progress} ${v.message}`.trim() };
  }
  if (claim && !top) return { tone: 'info', text: connectOnly ? 'Connect' : 'Claim', pct: 100, title: claimNote.trim() };
  const view = runningView(v, tone, state.rate, label, pct, progress, login && login === state.session?.login, waitingText(state, login));
  return claim ? { ...view, title: `${claimNote}${view.title}` } : view;
}

function runningView(v, tone, rate, label, pct, progress, credited, waitLine) {
  if (v.code === 'earning') {
    const where = v.channel ? ` on ${v.channel}` : '';
    if (v.wasted) {
      const title = `${progress} ${v.wasted.message}`.trim();
      // NOTE: "Done" only with nothing else in progress on this tab; a badge still rising keeps its percentage on a quiet minute, seen 2026-11-19
      if (v.wasted.reason === 'earned' && !v.wasted.actionable) return { tone, text: label || 'Done', pct: pct ?? 100, title };
      if (v.wasted.reason === 'earned' && credited) return { tone, text: 'Close tab', pct, title };
      return { tone, text: label || 'Drops', pct, title };
    }
    if (v.slow) {
      const r = v.rate || rate;
      return { tone, text: label || 'Drops', pct, title: `${progress} Earning slowly${where}: ${r.counted} of the last ${r.watched} watched minutes counted.`.trim() };
    }
    return { tone, text: label || 'Drops', pct, title: `${progress} Earning${where}.`.trim() };
  }
  if (v.code === 'starting') return { tone, text: label || 'Drops', pct, title: 'Checking your Drops progress.' };
  if (v.code === 'waiting') {
    return { tone, text: label || 'Drops', pct, title: `${progress} ${waitLine}`.trim() };
  }
  if (v.reward || v.dropLeft || v.rewardDone) return { tone, text: label || 'Drops', pct, title: `${progress} ${v.message}`.trim() };
  return { tone, text: label || 'Drops', pct, title: `${progress} Not earning right now.`.trim() };
}

/** Rough rendered width of the full chip: padding, ring and gap, plus the label at 14px semibold. */
export const fullWidth = (text) => 42 + text.length * 8;

/**
 * The row wraps onto a second line when it runs out of room, so fall back to the ring alone.
 * rowWidth and usedWidth include the chip at its current width, which is what makes this
 * stable: the same answer comes back whichever size the chip is already at.
 */
export function shouldCompact(rowWidth, usedWidth, chipWidth, text) {
  return rowWidth - usedWidth < fullWidth(text) - chipWidth;
}
