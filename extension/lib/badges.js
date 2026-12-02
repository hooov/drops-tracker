// The Badges tab: the badge drops of the channel being looked at, and the badges not earned yet.
// Pure, no chrome.*.
import { span, day, categoryUrl, directoryError, endsText } from './directory.js';

// How old the last whole owned list may be and still prove a reward is not owned. Polls run every
// minute with or without a stream, and about half answer this field, so it is normally minutes old.
export const OWNED_FRESH_MS = 30 * 60000;

// Owner of the global badge campaigns in the sitewide list (OSRS, DOOM, Gallica, Winter Drops Fest).
export const GLOBAL_SUB_OWNER = 'Twitch Gaming';

/**
 * true: an owned list named it. false: a whole and recent list did not (tracker.js mergeRewards).
 * null: unknown, never "not owned". A reward given as a POOL is in no owned list at all
 * (2026-11-23), so false means something for a BADGE only.
 */
export function rewardOwned(state, id, now) {
  if (!id) return null;
  if ((state?.rewards?.ids ?? []).includes(id)) return true;
  const wholeAt = state?.rewards?.wholeAt;
  const age = now - wholeAt;
  return wholeAt != null && age >= 0 && age <= OWNED_FRESH_MS ? false : null;
}

const httpsOr = (url) => {
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
};
const objects = (list) => (Array.isArray(list) ? list.filter((x) => x && typeof x === 'object') : []);
const running = (c, now) => (c.endAt == null || now < c.endAt) && (c.startAt == null || now >= c.startAt);

const DAY_S = 86400;
const positive = (n) => (Number.isFinite(n) && n > 0 ? n : null);
const reading = (n) => (Number.isFinite(n) && n >= 0 ? n : null);

/**
 * What is left to watch of one group of a seen campaign, or null when what it needs is not known
 * (stored before this was kept, or unreadable).
 * minutes: for the order only, a repeating group's days left as whole windows and unknown progress
 * as none done. known: Twitch reported progress. today: today's window is done. reached: nothing
 * left to watch. late: cannot be done before endAt even at the soonest, judged from the reading's
 * own time, so an old reading never says it of minutes that could have been watched since.
 */
function groupNeed(c, g, state, now) {
  const required = positive(g.minutes);
  const times = positive(g.times);
  if (required == null || times == null) return null;
  const same = (x) => x.id === g.id && x.campaignId === c.id;
  const inv = objects(state?.rewardSeen?.groups).find(same);
  const invAt = positive(state?.rewardSeen?.at);
  const ends = positive(c.endAt) ?? Infinity;
  const blocked = inv?.preconditionsMet === false;
  if (times === 1) {
    // Inventory's own minutes are read every poll, with or without a stream. A running total or a
    // held reading is not this drop's progress (tracker.js rewardCampaigns).
    const own = objects(state?.active).find((x) => same(x) && !x.unjudged && !x.held);
    const at = own ? positive(state.lastOkAt) : invAt;
    const minutes = at == null ? null : reading(own ? own.minutes : inv?.windowEnd == null ? inv?.minutes : null);
    const given = objects(state?.unclaimed).some(same) || ['CLAIMED', 'CLAIMABLE'].includes(inv?.status);
    const reached = given || minutes >= required;
    const left = reached ? 0 : required - (minutes ?? 0);
    return {
      id: g.id,
      minutes: left,
      known: minutes != null,
      daily: false,
      today: false,
      reached,
      blocked,
      waiting: blocked || (reached && !given),
      late: !reached && minutes != null && at + left * 60000 > ends,
      text: reached ? 'Watch time reached'
        : minutes > 0 ? `Watch ${span(left)} more, ${minutes} of ${required} min done` : `Watch ${span(required)}`,
    };
  }
  // The window's minutes and the days granted are only in the reward inventory (2026-11-19). A
  // campaign missing from it is unknown, never zero.
  const read = inv && invAt != null ? inv : null;
  const grants = reading(read?.grants);
  const opens = read?.nextEligibleAt ?? null;
  const windowEnd = read?.windowEnd ?? null;
  const inWindow = windowEnd != null && now < windowEnd && invAt < windowEnd;
  const minutes = inWindow ? reading(read.minutes) : null;
  const partWay = minutes != null && minutes < required;
  // Twitch's next start has never been captured set, so it says nothing against an open window.
  const today = minutes >= required || (!partWay && opens != null && now < opens);
  // Read from Twitch's own client, 2026-11-22 (tracker.js dayIndex): a claimable day is done and
  // not granted yet; any other day at its minutes is already in the grants.
  const days = times - Math.min(times, (grants ?? 0) + (grants != null && read.status === 'CLAIMABLE' ? 1 : 0));
  const reached = days === 0;
  const unit = g.reset === DAY_S;
  const more = grants > 0 || days < times ? ' more' : '';
  const count = unit ? `on ${days}${more} ${days === 1 ? 'day' : 'days'}` : `${days}${more} ${days === 1 ? 'time' : 'times'}`;
  const left = `${span(required)}${unit ? ' ' : ', '}${count}`;
  const watch = `Watch ${left}`;
  return {
    id: g.id,
    minutes: days * ((positive(g.reset) ?? DAY_S) / 60),
    known: read != null,
    daily: true,
    today: today && !reached,
    reached,
    blocked,
    waiting: blocked,
    late: !reached && g.all === true && positive(g.reset) != null && grants != null && soonest() > ends,
    text: reached ? 'Watch time reached'
      : today ? `${unit ? 'Done for today' : 'Done for now'}, then ${left}`
        : minutes > 0 ? `${watch}, ${minutes} of ${required} min ${unit ? 'today' : 'so far'}` : watch,
  };

  /** The soonest all of it could be done: every window opening as the one before it ends. */
  function soonest() {
    const reset = g.reset * 1000;
    const whole = required * 60000;
    const open = windowEnd != null && invAt < windowEnd;
    const atRead = open ? reading(read.minutes) ?? required : 0;
    if (open && atRead < required) return days === 1 ? invAt + (required - atRead) * 60000 : windowEnd + (days - 2) * reset + whole;
    const start = opens ?? (open ? windowEnd : invAt);
    return Math.max(invAt, start) + (days - 1) * reset + whole;
  }
}

/**
 * What the row says of the watching left, from its groups not proven earned. Drops in one campaign
 * tick together (facts, 2026-11-06 and 11-19), so the campaign's watch time is its longest group's.
 * able: something in it can gain now. slack: ms to spare, what "Next" is ordered by, days as whole
 * windows; null when nothing is left or known.
 */
function watchLeft(c, open, now) {
  // Each missing badge cannot be done. Not said of a campaign partly read: the rest may be doable.
  const missing = open.filter((o) => o.missing);
  const allLate = missing.length > 0 && missing.every((o) => o.need?.late);
  const todo = open.filter((o) => o.need && !o.need.reached && !o.need.late);
  const daily = open.filter((o) => o.need?.daily && !o.need.reached);
  const inTime = daily.filter((o) => !o.need.late);
  const days = inTime.length ? inTime : daily;
  // Every daily group done today: one with no reading got those same minutes, so it is not "none
  // done" (GTAVI's last badge, listed as an hour, waits on its days). Too late to finish or not.
  const dayDone = days.length > 0 && days.every((o) => o.need.today);
  const gains = todo.filter((o) => !o.need.today && !o.need.blocked && (!dayDone || o.need.known));
  // A missing badge itself, or one that waits on the campaign's other rewards (GTAVI's last badge:
  // at its minutes and not given, or requirements Twitch says are unmet) and one of those known to
  // be in progress.
  const able = gains.some((o) => o.missing) || (missing.some((o) => o.need?.waiting) && gains.some((o) => o.need.known));
  const longestOf = (list) => list.reduce((a, o) => (a && a.need.minutes >= o.need.minutes ? a : o), null)?.need ?? null;
  // Said: what can gain now, so one group done for today does not speak for another that is not.
  const pick = able ? todo.filter((o) => !o.need.today) : todo.length ? todo : open.filter((o) => o.need);
  const longest = longestOf(pick);
  const texts = (list) => new Set(list.map((o) => o.need?.text)).size;
  const badges = new Set(pick.flatMap((o) => o.ids)).size;
  const each = !!longest && !longest.reached && badges > 1 && texts(pick) === 1;
  const ends = positive(c.endAt);
  return {
    watch: !longest ? '' : each ? `Each badge: ${lower(longest.text)}` : longest.text,
    late: allLate && !c.cut,
    able: able && missing.length > 0 && !allLate,
    slack: todo.length && ends != null ? ends - now - longestOf(todo).minutes * 60000 : null,
    // Per badge only where they differ; with one text the row's own line says it.
    perBadge: texts(open) > 1,
  };
}

const lower = (text) => text.charAt(0).toLowerCase() + text.slice(1);

/** A seen campaign's badges: null when they are all proven, or when nothing says it has any. */
function seenRow(c, sitewide, state, claimed, left, now) {
  if (!c.badge && !sitewide) return null;
  const missing = [];
  const unknown = [];
  const counted = new Map(); // Reward ID to owned, missing or unknown.
  const open = []; // Groups with a reward not proven earned.
  let owned = 0;
  let countable = !c.cut;
  let solo = null;
  for (const g of objects(c.groups)) {
    const need = groupNeed(c, g, state, now);
    const found = new Set();
    const ids = [];
    for (const r of objects(g.rewards)) {
      if (!counted.has(r.id)) { // Counted once: one badge can be offered by two groups.
        if (!r.badge) countable = false;
        const has = claimed.has(`${c.id}/${g.id}`) ? true : rewardOwned(state, r.id, now);
        // Likely earned (tracker.js leftDrops) is not proof either way.
        const is = has === true ? 'owned' : has === false && r.badge && !left.has(g.id) ? 'missing' : 'unknown';
        counted.set(r.id, is);
        const art = httpsOr(r.art);
        if (is === 'owned') owned++;
        else {
          const entry = { name: r.name || c.name, unknown: is === 'unknown', need, art, badge: !!r.badge };
          (is === 'missing' ? missing : unknown).push(entry);
        }
      }
      found.add(counted.get(r.id));
      if (counted.get(r.id) !== 'owned') ids.push(r.id);
    }
    if (ids.length) open.push({ need, ids, missing: found.has('missing') });
  }
  if (!counted.size || (owned === counted.size && !c.cut)) return null;
  const remaining = [...missing, ...unknown];
  if (counted.size === 1 && !c.cut && remaining.length === 1 && remaining[0].badge) {
    solo = { name: remaining[0].name, art: remaining[0].art };
  }
  if (unknown.length) countable = false;
  const status = !missing.length ? 'Cannot tell if earned'
    : !countable ? 'Not all earned'
      : counted.size === 1 ? 'Not earned yet' : `${owned} of ${counted.size} owned`;
  const { perBadge, ...time } = watchLeft(c, open, now);
  return {
    kind: missing.length ? 'missing' : 'unknown',
    status,
    solo,
    missing: remaining.map(({ name, unknown: u, need, art }) => ({
      name,
      unknown: u,
      ...(art ? { art } : {}),
      ...(perBadge && need ? { watch: lower(need.text) } : {}),
      ...(!u && need?.late && !time.late ? { late: true } : {}),
    })),
    more: !!c.more || counted.size > 1,
    ...time,
  };
}

function whereText(c) {
  const others = c.place ? c.places - 1 : 0;
  return [
    c.cut ? 'Part of this campaign could not be read.' : '',
    c.someChannels ? 'Some of it counts only on certain channels.' : '',
    others > 0 ? `Also counts in ${others} other ${others === 1 ? 'category' : 'categories'}.` : '',
  ].filter(Boolean).join(' ');
}

const endsLine = (endAt, now) => endsText(endAt, now).replace(/^e/, 'E'); // A line of its own here.
const KIND_ORDER = ['missing', 'unseen', 'unknown'];
const byEnd = (a, b) => (a.endAt ?? Infinity) - (b.endAt ?? Infinity) || String(a.name).localeCompare(String(b.name));
// Infinity - Infinity is NaN, which falls through to the next key.
const bySlack = (a, b) => (a.slack ?? Infinity) - (b.slack ?? Infinity) || byEnd(a, b);

/**
 * The rows of "Badges not earned yet" (drops-tracker#12): badge campaigns seen on opened channels
 * or resolved on Load (seen: storage seenBadges), plus sitewide rewards and unresolved Twitch Gaming
 * watch campaigns in the saved All Drops list. One row per campaign; one whose watch badges are all
 * proven earned is left out, even with a sub goal left. Single-badge watch campaigns show the badge's
 * own name and thumbnailURL rather than the campaign's image (which on mixed campaigns can be the sub
 * badge). Bound: MAX_SEEN_BADGES plus the saved list's matching campaigns (DIRECTORY_MAX).
 */
export function unearnedBadges({ state, seen, directory, claimed }, now) {
  const listed = new Map(objects(directory?.campaigns)
    .filter((c) => (
      ((c.kind === 'reward' && c.sitewide === true) || (c.kind === 'drop' && c.owner === GLOBAL_SUB_OWNER))
      && c.id && c.name && c.minutes > 0 && running(c, now)
    ))
    .map((c) => [c.id, c]));
  const done = new Set(objects(claimed).filter((x) => now < x.endAt).map((x) => `${x.campaignId}/${x.groupId}`));
  const left = new Set(objects(state?.leftDrops).map((x) => x.id));
  const out = [];
  for (const c of objects(seen)) {
    if (!c.id || !c.name || !Array.isArray(c.groups) || !running(c, now)) continue;
    const list = listed.get(c.id);
    const row = seenRow(c, list?.kind === 'reward', state, done, left, now);
    listed.delete(c.id);
    if (!row) continue;
    const { solo, ...rest } = row;
    const browse = c.place ? categoryUrl(c.place.name) : null;
    const info = httpsOr(c.infoUrl) || httpsOr(list?.linkUrl);
    const name = solo?.name || c.name;
    const campaign = solo && c.name !== solo.name ? c.name : '';
    const art = solo?.art || httpsOr(list?.kind === 'reward' ? list.art : null) || httpsOr(c.art) || httpsOr(list?.art);
    out.push({
      id: c.id,
      name,
      campaign,
      art,
      badgeArt: Boolean(solo?.art),
      endAt: c.endAt,
      ends: endsLine(c.endAt, now),
      left: c.endAt != null ? timeLeft(c.endAt, now) : '',
      urgency: c.endAt != null ? urgency(c.endAt, now) : '',
      ...rest,
      where: whereText(c),
      link: browse ? { label: `Browse ${c.place.name}`, href: browse } : info ? { label: 'Details', href: info } : null,
    });
  }
  for (const c of listed.values()) {
    const isDrop = c.kind === 'drop';
    const browse = isDrop && c.game ? categoryUrl(c.game) : null;
    const info = httpsOr(c.linkUrl);
    out.push({
      id: c.id,
      name: c.name,
      campaign: isDrop && c.game && c.game !== c.name ? c.game : '',
      art: httpsOr(c.art),
      badgeArt: false,
      endAt: c.endAt ?? null,
      ends: endsLine(c.endAt, now),
      left: c.endAt != null ? timeLeft(c.endAt, now) : '',
      urgency: c.endAt != null ? urgency(c.endAt, now) : '',
      kind: 'unseen',
      status: 'Open a channel in it to see its badges',
      missing: [],
      more: isDrop && !!c.subs,
      // Not a reward campaign's minutes: it does not say if it repeats (GTAVI's six days read as 1h).
      watch: isDrop ? `Watch ${span(c.minutes)}` : '',
      late: false,
      able: false,
      slack: null,
      where: '',
      link: browse ? { label: `Browse ${c.game}`, href: browse } : info ? { label: 'Details', href: info } : null,
    });
  }
  const next = out.filter((r) => r.kind === 'missing' && r.able && r.slack != null).sort(bySlack)[0];
  // slack and able stay out of the rows: slack changes with the clock, and the panel redraws on change.
  return out
    .sort((a, b) => Number(b === next) - Number(a === next)
      || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
      || (a.kind === 'missing' ? Number(a.late) - Number(b.late) || bySlack(a, b) : byEnd(a, b)))
    .map((r) => {
      const { slack, able, ...shown } = r;
      return { ...shown, next: r === next };
    });
}

/**
 * The one line said while another channel is earning, or ''. Only for a channel open in this
 * browser. Not said when that channel carries the Next campaign: with two campaigns on one channel,
 * which of them its minutes reach is not always known, and closing it could stop that badge.
 * rows: unearnedBadges().
 */
export function closeFirst(rows, state) {
  const next = objects(rows).find((r) => r.next === true);
  const session = state?.session;
  if (!next || state?.verdict?.code !== 'earning' || !session?.login || state.creditedCampaign === next.id) return '';
  const stream = objects(state.streams).find((s) => s.login === session.login);
  if (!stream || stream.campaignIds?.includes(next.id)) return '';
  return `Close ${stream.displayName || stream.login} first: Twitch counts one channel at a time.`;
}

/**
 * Time left on a sub badge, the way Twitch's own Sub Drops card shows it ("2D", hovjsyy's screenshot,
 * 2026-11-29): whole days rounded up, then hours, then minutes. How Twitch rounds is not known.
 */
export function timeLeft(end, now) {
  const ms = end - now;
  if (!(ms > 0)) return '';
  if (ms >= 86400000) return `${Math.ceil(ms / 86400000)}D`;
  if (ms >= 3600000) return `${Math.ceil(ms / 3600000)}H`;
  return `${Math.ceil(ms / 60000)}M`;
}

/** What a sub badge asks for. Twitch counts a gifted sub the same as a bought one. */
export const subNeed = (n) => `Subscribe or gift ${n === 1 ? 'a sub' : `${n} subs`}`;

const LOGIN = /^[a-z0-9_]{2,25}$/;

/**
 * The sitewide list's (storage directory) global sub drops that have not ended: owner Twitch Gaming,
 * one per sub drop, keyed as a seen sub badge is (campaign/group), since a drop's ID is its group's.
 */
export function globalSubDrops(directory, now) {
  const out = [];
  for (const c of objects(directory?.campaigns)) {
    if (c.kind !== 'drop' || c.owner !== GLOBAL_SUB_OWNER || typeof c.id !== 'string' || !c.name || !(now < c.endAt)) continue;
    for (const d of objects(c.subDrops)) {
      if (typeof d.id !== 'string' || !d.id || !(d.subs > 0)) continue;
      const badge = typeof c.badge?.name === 'string' && c.badge.name ? c.badge : null; // twitch.js matchGlobalBadges.
      out.push({ key: `${c.id}/${d.id}`, campaignId: c.id, campaign: c.name, game: c.game, art: c.art, badge, subs: d.subs, endAt: c.endAt });
    }
  }
  return out;
}

// How often the earned rewards are asked while a global sub badge row could show (background.js).
export const EARNED_EVERY_MS = 15 * 60000;
// The gap instead when the Badges tab is opened (hovjsyy, 2026-11-29: "instantly check when I open the
// badges tab"), so flipping tabs asks at most once a minute.
export const EARNED_OPEN_MS = 60000;

/**
 * Whether to ask Twitch's earned rewards this poll: the sitewide list has a global sub drop that has
 * not ended, and the last ask (askedAt, success or not) is `every` old or there was none.
 */
export function earnedDue(directory, askedAt, now, every = EARNED_EVERY_MS) {
  if (!globalSubDrops(directory, now).length) return false;
  return !(now - askedAt < every);
}

/**
 * The Sub badges list: badges that need bought or gifted subs, seen on opened channels (seen:
 * storage seenSubBadges), and the global ones in the sitewide list (directory: storage directory),
 * shown by campaign and game art until a channel in that game shows the badge itself. Listed only,
 * never tracked: no progress, since whether Twitch reports a sub
 * count is not known. Left out: ended, earned or earned for now (claimed: storage subClaimed, from the
 * channel page; state.subSeen, from the reward inventory; state.subEarned, Inventory's earned rewards),
 * and owned (a BADGE in the owned list).
 * Anything unknown stays listed. open: an open live channel that runs the campaign, the only place a
 * channel is known from, since none is stored. Fewest subs first, then soonest end.
 */
export function subBadges({ state, seen, claimed, directory }, now) {
  const done = new Set(objects(claimed).filter((x) => now < x.endAt).map((x) => `${x.campaignId}/${x.groupId}`));
  for (const g of objects(state?.subSeen?.groups)) {
    if (['CLAIMED', 'CLAIMABLE'].includes(g.status) || now < g.nextEligibleAt) done.add(`${g.campaignId}/${g.id}`);
  }
  // Earned, from Twitch's earnedDropRewards (parseEarnedGroups): Horde and Alliance on 2026-11-29.
  // Inventory's names the group; BadgeCollectionEarnedRewards' only the campaign and the reward, so a
  // row is also done when one of its rewards is earned, or when its campaign has an earned reward and
  // the sitewide list says that campaign has one drop, this one (all of 2026-11-29's global ones).
  const earned = objects(state?.subEarned?.groups).filter((g) => typeof g.campaignId === 'string');
  for (const g of earned) if (typeof g.id === 'string') done.add(`${g.campaignId}/${g.id}`);
  const earnedRewards = new Set(earned.map((g) => g.rewardId).filter((id) => typeof id === 'string'));
  const earnedIn = new Set(earned.map((g) => g.campaignId));
  const oneDrop = new Set(objects(directory?.campaigns).filter((c) => c.drops === 1).map((c) => c.id));
  const earnedHere = (campaignId, rewardIds) => rewardIds.some((id) => earnedRewards.has(id)) || (earnedIn.has(campaignId) && oneDrop.has(campaignId));
  const live = objects(state?.streams).filter((s) => typeof s.login === 'string' && LOGIN.test(s.login) && !['offline', 'unknown'].includes(s.channelState));
  const runs = (s, id) => (s.campaignIds || []).includes(id) || objects(s.badges).some((b) => b.id === id);
  const out = [];
  const keys = new Set();
  // Its game's category, from the sitewide list (a seen badge keeps no game): where to find a channel to sub on.
  const games = new Map(objects(directory?.campaigns).filter((c) => typeof c.id === 'string' && c.game).map((c) => [c.id, c.game]));
  const browse = (campaignId) => {
    const game = games.get(campaignId);
    const href = game ? categoryUrl(game) : null;
    return href ? { label: `Browse ${game}`, href } : null;
  };
  for (const b of objects(seen)) {
    const key = `${b.campaignId}/${b.id}`;
    // scope 'channel': a channel's own, stored by the first build (mergeSubBadges drops it at the next write).
    if (!b.id || !b.campaignId || !b.name || !(b.subs > 0) || b.scope === 'channel' || keys.has(key)) continue;
    keys.add(key);
    if (!(now < b.endAt) || done.has(key)) continue;
    const ids = Array.isArray(b.rewardIds) ? b.rewardIds : [];
    if (ids.length && ids.every((id) => rewardOwned(state, id, now) === true)) continue;
    if (earnedHere(b.campaignId, ids)) continue;
    const ch = live.find((s) => runs(s, b.campaignId));
    out.push({
      id: key,
      name: b.name,
      art: (Array.isArray(b.art) ? b.art : []).map(httpsOr).filter(Boolean),
      campaign: b.campaign && b.campaign !== b.name ? b.campaign : '',
      need: subNeed(b.subs),
      subs: b.subs,
      endAt: b.endAt,
      open: ch ? { name: ch.displayName || ch.login, href: `https://www.twitch.tv/${ch.login}` } : null,
      browse: browse(b.campaignId),
    });
  }
  // Not seen on a channel yet: the campaign stands in for the badge, its game's box art for the badge's.
  for (const g of globalSubDrops(directory, now)) {
    if (keys.has(g.key)) continue;
    keys.add(g.key);
    if (done.has(g.key) || earnedHere(g.campaignId, [])) continue;
    const ch = live.find((s) => runs(s, g.campaignId));
    // The badge guessed by name from Twitch's global badges, else the game's box art.
    const badgeArt = (Array.isArray(g.badge?.art) ? g.badge.art : []).map(httpsOr).filter(Boolean);
    const box = httpsOr(g.art);
    const name = g.badge?.name || g.campaign;
    out.push({
      id: g.key,
      name,
      art: badgeArt.length ? badgeArt : box ? [box] : [],
      campaign: name !== g.campaign ? g.campaign : g.game && g.game !== g.campaign ? g.game : '',
      need: subNeed(g.subs),
      subs: g.subs,
      endAt: g.endAt,
      open: ch ? { name: ch.displayName || ch.login, href: `https://www.twitch.tv/${ch.login}` } : null,
      browse: browse(g.campaignId),
    });
  }
  return out
    .sort((a, b) => a.subs - b.subs || byEnd(a, b))
    // left: the pill ("2D"); ends: its tooltip, the date; urgency: its colour.
    .map(({ subs, endAt, ...shown }) => ({ ...shown, left: timeLeft(endAt, now), ends: endsText(endAt, now), urgency: urgency(endAt, now) }));
}

/** How soon a sub badge ends, for its pill's colour (hovjsyy, 2026-11-30): under a day, under three, or later. */
export function urgency(end, now) {
  const ms = end - now;
  return ms < 86400000 ? 'soon' : ms < 3 * 86400000 ? 'near' : 'later';
}

/** Why the saved list could not be loaded, worded for this tab, which has its own button. */
export function badgesListError(error) {
  if (!error) return '';
  return error.kind === 'timeout' ? "Twitch's campaigns page did not answer. Try again." : directoryError(error);
}

function dropRow(d, campaignEnd, now) {
  if (d.required <= 0) {
    return { ...d, pct: null, line: d.subs > 1 ? `${d.subs} subs or gifts to earn` : 'Subscribe or gift a sub to earn', atRisk: false };
  }
  // Seen leaving Twitch's in-progress list (tracker.js leftBadges). One reading short of the
  // requirement is how an earned badge looked on 2026-11-20; further off, why is not known.
  if (d.left) {
    return {
      ...d,
      pct: Math.floor((Math.min(d.left.minutes, d.required) / d.required) * 100),
      line: d.left.near
        ? `Likely earned: left Twitch's in-progress list at ${d.left.minutes} of ${d.required} min`
        : `Left Twitch's in-progress list at ${d.left.minutes} of ${d.required} min, reason unknown`,
      atRisk: false,
    };
  }
  // Twitch reports no minutes until the session names this drop, so "none reported" is not zero.
  if (d.minutes == null) {
    return { ...d, pct: null, line: `Watch ${span(d.required)} to earn`, atRisk: false };
  }
  const left = Math.max(0, d.required - d.minutes);
  const end = Date.parse(campaignEnd);
  return {
    ...d,
    pct: Math.floor((Math.min(d.minutes, d.required) / d.required) * 100),
    line: left ? `Watch ${span(left)} to earn` : 'Watch time reached',
    atRisk: left > 0 && !Number.isNaN(end) && left * 60000 > end - now,
  };
}

function section(stream, now) {
  const title = stream.displayName || stream.login;
  if (stream.channelState === 'offline') {
    return { title, note: 'Offline. Badge drops are only checked while the channel is live.', campaigns: [] };
  }
  if (stream.channelState === 'unknown') return { title, note: 'Cannot check this channel right now.', campaigns: [] };
  if (!stream.badges?.length) {
    // Badge campaigns come from a query of their own (ChannelDropsCampaigns), which can fail alone.
    const note = stream.badgeLookupFailed ? "Cannot read this channel's badge drops right now." : 'No badge drops on this channel.';
    return { title, note, campaigns: [] };
  }
  return {
    title,
    note: null,
    campaigns: stream.badges.map((b) => {
      const end = Date.parse(b.endAt);
      return {
        id: b.id,
        ends: [b.name, Number.isNaN(end) ? '' : `ends ${day(end)}`].filter(Boolean).join(', '),
        drops: b.drops.map((d) => dropRow(d, b.endAt, now)),
      };
    }),
  };
}

// A badge Twitch is counting minutes on that no open channel lists (tracker.js unplacedBadges).
function unplacedSection(unplaced) {
  const rising = (unplaced || []).filter((u) => u.rising);
  if (!rising.length) return [];
  const counts = rising.map((u) => `${u.minutes} of ${u.required} min`).join('; ');
  return [{
    title: null,
    note: `Twitch is counting minutes on a badge no open channel lists (${counts}). Twitch may have changed where it lists channel badges, so it cannot be shown here.`,
    campaigns: [],
  }];
}

/**
 * login: the channel being looked at. Without one (the toolbar popup over a page that is not a
 * channel), every open channel that has badges. unplaced: state.unplacedBadges.
 */
export function badgeSections(streams, login, now, unplaced) {
  const lead = unplacedSection(unplaced);
  const open = (streams || []).filter((s) => s.login);
  if (login) {
    const stream = open.find((s) => s.login === login);
    if (stream) return [...lead, section(stream, now)];
    // Said on the channel's own page while its first check runs (audit, 2026-11-22: "needs its own
    // page open" read as broken there). Also true of a tab past the tab limit, never checked.
    return [...lead, { title: null, note: 'This channel has not been checked yet.', campaigns: [] }];
  }
  const withBadges = open.filter((s) => s.badges?.length);
  if (withBadges.length) return [...lead, ...withBadges.map((s) => section(s, now))];
  return [...lead, { title: null, note: 'Open a channel to see its badge drops.', campaigns: [] }];
}
