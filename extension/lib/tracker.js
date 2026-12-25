import { PLAYER_STATES, RATE_MIN_MINUTES, MAX_REWARD_GROUPS, verdictTone, TONE_COLORS } from './states.js';
import { span } from './directory.js';
import { judgeRepeats } from './repeats.js';

export { RATE_MIN_MINUTES };

/** Credit lands about every 60s; 4 misses is a real stall. */
export const STALL_MS = 4 * 60000;
const FULL_MINUTE_MS = 60000;
/** A failed reward inventory call reuses the last good answer this long. */
export const REWARD_HOLD_MS = 15 * 60000;
/** After a failed call, a window-end re-ask waits this long. */
export const REWARD_RETRY_MS = 5 * 60000;
/** Stall threshold when every eligible player is visibly dead. */
export const DEAD_PLAYER_MS = 2 * 60000;
/** With no eligible tab, "earning" stops after this long. */
export const NO_STREAM_MS = 2.5 * 60000;
/** Longer than this without good data (sleep, outage) restarts the clock. */
export const GAP_MS = 3 * 60000;
export const TIMELINE_MAX = 60;
export const RATE_WINDOW = 30;
export const SLOW_BELOW = 0.75;
/** Twitch help: claimable up to 7 days after campaign end. */
export const CLAIM_WINDOW_MS = 7 * 24 * 3600000;
/** Reported per-IP stream limit; only this browser's tabs are visible to us. */
export const STREAM_SOFT_LIMIT = 2;
const REWARDS_MAX = 2000;
const DROPS_MAX = 100;
const DIP_POLLS = 3;
// NOTE: a lower reading must also last this long: a just-opened channel's quick checks read a stale lower number, seen 2026-11-22.
const DIP_MS = 2 * 60000;
const FRESH_READING_MS = 5000;
const CLOSE_SETTLE_MS = 2 * 60000;
/** How long "Stopped earning" is shown before it settles to a plain idle. */
export const LOST_SHOWN_MS = 10 * 60000;
const LEFT_BADGES_MAX = 20;
const LEFT_DROPS_MAX = 20;
/** Cap on remembered reward campaigns (counting, finished, announced). */
export const REWARDS_DONE_MAX = 20;
const NOTIFIED_LEFT_MAX = 50;
const NOTIFIED_CLAIMS_MAX = 100;

export function emptyState() {
  return {
    lastPollAt: null,
    lastOkAt: null,
    lastGainAt: null,
    resumeAt: null,
    drops: {},
    tabs: {},
    timeline: [],
    notifiedClaims: [],
    active: [],
    resting: [],
    unclaimed: [],
    streams: [],
    session: null,
    earnerTabs: [],
    closedAt: null,
    closedName: null,
    verdict: { code: 'starting' },
  };
}

function dateOr(value, fallback) {
  const t = Date.parse(value);
  return Number.isNaN(t) ? fallback : t;
}

function isLive(campaign, now) {
  if (campaign.status === 'ACTIVE') return true;
  if (campaign.status === 'EXPIRED' || campaign.status === 'UPCOMING') return false;
  return now >= dateOr(campaign.startAt, -Infinity) && now < dateOr(campaign.endAt, Infinity);
}

/** Split Twitch's campaign list into drops still being earned and rewards waiting on the user. */
export function summarize(campaigns, now) {
  const active = [];
  const unclaimed = [];
  for (const c of campaigns) {
    const campaignEnd = dateOr(c.endAt, Infinity);
    const live = isLive(c, now);
    for (const d of c.timeBasedDrops || []) {
      const self = d.self;
      const required = d.requiredMinutesWatched || 0;
      if (!self || required <= 0 || self.isClaimed !== false) continue;
      const benefit = d.benefitEdges?.[0]?.benefit;
      const name = benefit?.name || d.name;
      const base = {
        id: d.id,
        name,
        campaignId: c.id,
        campaign: c.name,
        game: c.game?.name || c.game?.displayName || '',
        image: benefit?.imageAssetURL || c.imageURL || null,
      };
      if (self.dropInstanceID) {
        const claimBy = campaignEnd + CLAIM_WINDOW_MS;
        if (now < claimBy) {
          unclaimed.push({
            ...base,
            claimBy: Number.isFinite(claimBy) ? claimBy : null,
            campaignActive: live,
            // NOTE: isAccountConnected alone is false on most campaigns, even ones earned unlinked; needs a link page too, seen 2026-11-19.
            needsConnect: c.self?.isAccountConnected === false && /^https:\/\//i.test(c.accountLinkURL ?? ''),
            connectUrl: /^https:\/\//i.test(c.accountLinkURL ?? '') ? c.accountLinkURL : null,
          });
        }
        continue;
      }
      if (!live || self.hasPreconditionsMet === false) continue;
      if (d.runningTotal && !(self.currentMinutesWatched < required)) continue;
      const end = dateOr(d.endAt, campaignEnd);
      if (now >= end) continue;
      if (now < dateOr(d.startAt, -Infinity)) continue;
      const minutes = self.currentMinutesWatched;
      if (typeof minutes !== 'number') continue;
      const remaining = Math.max(0, required - minutes);
      active.push({
        ...base,
        ...(d.unjudged ? { unjudged: true } : {}),
        ...(d.held ? { held: true } : {}),
        minutes,
        required,
        remaining,
        pct: Math.floor((Math.min(minutes, required) / required) * 100),
        endsAt: Number.isFinite(end) ? end : null,
        atRisk: remaining * 60000 > end - now,
      });
    }
  }
  return { active, unclaimed };
}

/**
 * Minutes credited over the recent minutes spent watching something that can earn. Rising is
 * not enough to call it healthy: Twitch can credit far below one minute per minute.
 */
export function creditRate(timeline) {
  const watched = timeline.filter((t) => t.w).slice(-RATE_WINDOW);
  const counted = watched.reduce((sum, t) => sum + (t.d ?? (t.g ? 1 : 0)), 0);
  return { watched: watched.length, counted: Math.min(counted, watched.length) };
}

/** Ids of the session's repeating drop when its current window is not known to be done, so a running total proves nothing. */
export function openWindowUnknown(session, rewardInv, now, drops = {}) {
  if (!session?.dropId) return [];
  const g = (rewardInv?.groups || []).find((x) => x.id === session.dropId && x.repeatTimes);
  // NOTE: with no reading, its `:total` mark still says session minutes are a running total, seen 2026-11-20.
  if (!g) return drops?.[`${session.dropId}:total`] && !(rewardInv?.groups || []).some((x) => x.id === session.dropId) ? [session.dropId] : [];
  const allGranted = g.grants != null && g.grants >= g.repeatTimes;
  // NOTE: inventory read 60 of 60 with the window about to end, then Twitch counted the next window while the running total read "earned", seen 2026-11-20.
  const doneToday = g.windowEnd != null && now < g.windowEnd && typeof g.minutes === 'number' && g.minutes >= g.required;
  const waiting = g.nextEligibleAt != null && now < g.nextEligibleAt;
  return allGranted || doneToday || waiting ? [] : [g.id];
}

/** Whether this poll should ask the reward inventory: every REWARD_HOLD_MS, and once after a read window has ended. */
export function rewardsDue(prev, now) {
  const at = prev?.rewardCheck?.at;
  if (!at || now - at >= REWARD_HOLD_MS) return true;
  // NOTE: the call fails on about half of real tries, so a failed ask retries at most every REWARD_RETRY_MS, seen 2026-11-20.
  if (prev.rewardCheck.ok === false && now - at < REWARD_RETRY_MS) return false;
  const read = prev?.rewardInv?.at ?? at;
  return (prev?.rewardInv?.groups || []).some((g) => g.windowEnd != null && g.windowEnd > read && g.windowEnd <= now);
}

function nextStart(session, rewardInv, now) {
  const g = (rewardInv?.groups || []).find((x) => x.id === session?.dropId && x.repeatTimes);
  const t = g ? g.nextEligibleAt ?? g.windowEnd : null;
  return t != null && t > now ? t : null;
}

/** Judges credit landing where it cannot help (already earned, or too late to finish): a wasted view, or null. */
export function wastedCredit(session, active, streams, risen, running, names = new Map(), opens = null) {
  if (!session?.dropId || !risen?.has(session.dropId) || !streams.some((st) => st.login === session.login)) return null;
  if (running?.has(session.dropId)) return null;
  const channelCampaigns = streams.find((st) => st.login === session.login)?.campaignIds || [];
  // NOTE: a held reading cannot show its rise, so it may be the one rising; else failed inventory calls read "already earned", seen 2026-11-22.
  if (active.some((d) => d.id !== session.dropId && (risen.has(d.id) || d.held) && channelCampaigns.includes(d.campaignId))) return null;
  const drop = active.find((d) => d.id === session.dropId);
  // NOTE: over the requirement, not at it: the minute reaching it earns the drop; 30 of 30 was flagged as waste, seen 2026-11-14.
  // NOTE: still listed at its requirement counts too. Inventory kept a several-day drop (Gold Recap) at 234 of 20 after day one while an open tab sat flat; judgeRepeats now rests it, seen 2026-12-08.
  const earned = (!drop || drop.remaining <= 0) && session.required > 0 && session.minutes > session.required;
  if (!earned && !drop?.atRisk) return null;
  const channel = session.displayName || session.login;
  const channelBadges = (streams.find((st) => st.login === session.login)?.badges || []).flatMap((b) => b.drops || []);
  const badge = streams.flatMap((st) => st.badges || []).flatMap((b) => b.drops || []).find((d) => d.id === session.dropId)
    || channelBadges.find((d) => risen.has(d.id) && d.required > 0 && (d.minutes ?? 0) > d.required);
  const name = drop ? drop.name : badge?.name || names.get(session.dropId) || 'drop';
  const ownDrop = !!drop || !badge || badge.id === session.dropId;
  return wastedView({ reason: earned ? 'earned' : 'too_late', channel, name, opens: opens != null && earned && ownDrop ? opens : null }, session, active, streams);
}

function altTab(session, active, streams) {
  for (const st of streams) {
    if (st.login === session?.login || st.channelState !== 'eligible') continue;
    const d = active.find((x) => st.campaignIds?.includes(x.campaignId) && x.remaining > 0 && !x.atRisk);
    if (d) return { name: st.displayName || st.login, game: d.game || d.campaign };
  }
  return null;
}

/** The wasted judgement as shown: actionable only when another tab can earn, with the next start when known. */
export function wastedView(w, session, active, streams) {
  const alt = altTab(session, active, streams);
  const fix = alt ? ` ${alt.name} can earn ${alt.game}: close or pause ${w.channel}.` : '';
  const at = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  let message;
  if (w.reason === 'too_late') message = `Twitch is crediting ${w.channel}, but ${w.name} cannot finish before its campaign ends.${fix}`;
  // NOTE: a drop earned for today is not earned for good; it opens again, so the wording must not say "already earned", seen 2026-12-10.
  else if (alt) message = `${w.channel}'s ${w.name} is ${w.opens != null ? 'earned for today' : 'already earned'}, but Twitch is still crediting it, so these minutes do nothing.${fix}`;
  // NOTE: "opens" matches the My Drops card wording; three wordings for one time read as different things, seen 2026-11-23.
  else if (w.opens != null) message = `${w.name} is earned for today. The next one opens at ${at(w.opens)}.`;
  else message = `${w.name} is already earned, and nothing else open can earn right now.`;
  return { reason: w.reason, channel: w.channel, name: w.name, opens: w.opens ?? null, actionable: !!alt, message };
}

function classifyPlayer(stream, rec, now) {
  const { tab, player } = stream;
  if (tab?.discarded || tab?.frozen) return { state: 'asleep' };
  if (!player || !player.hasVideo) return { state: 'no_video' };
  if (player.ended) return { state: 'ended' };
  if (player.paused) return { state: 'paused' };
  const hasPrior = rec && rec.lastTime != null;
  if (hasPrior && now - rec.lastTimeAt < FRESH_READING_MS) {
    return { state: rec.playerState || 'playing', keepReading: true };
  }
  if (hasPrior && player.currentTime === rec.lastTime) return { state: 'frozen' };
  if (!hasPrior && player.readyState < 2) return { state: 'frozen' };
  return { state: 'playing' };
}

// NOTE: unreported minutes count as none, so callers must allow for unseen progress; a 180-minute badge with 70 minutes left read "may already be earned", seen 2026-11-15.
function badgeTooLate(stream, now) {
  let worst = null;
  for (const b of stream.badges || []) {
    const timed = (b.drops || []).filter((d) => d.required > 0);
    if (!timed.length) continue;
    const end = Date.parse(b.endAt);
    if (Number.isNaN(end)) return null;
    const need = Math.min(...timed.map((d) => d.required - (d.minutes ?? 0)));
    if (need * 60000 <= end - now) return null;
    worst ??= { need, left: Math.max(0, Math.floor((end - now) / 60000)) };
  }
  return worst;
}

function rewardProven(c, owned, claimed) {
  return !!c.rewardCampaign && c.watchDrops?.length > 0 && c.watchDrops.every((d) => claimed.has(`${c.id}/${d.id}`)
    || (d.benefitIds?.length > 0 && d.benefitIds.every((id) => owned.has(id))));
}

function classifyChannel(stream, active, inventoryIds, rewards, blocked, pending, rewardIds = new Set(), leftNear = null, notStarted = null, claimed = new Set(), unproven = null) {
  if (!stream.login) return 'not_channel';
  if (!stream.channel || stream.channel.unknown) return 'unknown';
  if (!stream.channel.live) return 'offline';
  const campaigns = stream.channel.campaigns || [];
  if (!campaigns.length) return stream.channel.subOnly ? 'sub_only' : 'no_drops';
  const owned = new Set(rewards.ids);
  let unstarted = false;
  let rewardUnproven = false;
  let badgeUnseen = false;
  let badgeLeft = false;
  let isBlocked = false;
  let reward = false;
  for (const c of campaigns) {
    const gone = !!leftNear && c.watchDrops?.length > 0 && c.watchDrops.every((d) => leftNear.has(d.id));
    const left = gone && c.channelOwned;
    if (active.some((d) => d.campaignId === c.id && d.remaining > 0 && !d.unjudged)) return 'eligible';
    // NOTE: likely earned, so done here, not "not counting yet, may need linking", seen 2026-11-22.
    if (gone && !c.channelOwned) continue;
    if (blocked.has(c.id) && rewardIds.has(c.id)) {
      reward = true;
      continue;
    }
    if (blocked.has(c.id)) isBlocked = true;
    // NOTE: reward inventory readings and session running totals are never judged; flat was normal while Twitch counted, seen 2026-11-18.
    if (active.some((d) => d.campaignId === c.id && d.remaining > 0 && d.unjudged) || pending.get(c.id)?.runningTotal) {
      reward = true;
      continue;
    }
    if (pending.has(c.id)) {
      if (left) badgeLeft = true;
      else if (c.channelOwned) badgeUnseen = true;
      else unstarted = true;
      continue;
    }
    if (inventoryIds.has(c.id)) continue;
    const allOwned = c.benefitIds?.length > 0 && c.benefitIds.every((id) => owned.has(id));
    if (allOwned) continue;
    // NOTE: a POOL reward is never in the owned list, so a group also counts done when the channel page calls it claimed; only after every sign of progress, hooov/drops-tracker#17.
    if (rewardProven(c, owned, claimed)) continue;
    if (left) badgeLeft = true;
    else if (c.channelOwned) badgeUnseen = true;
    else if (c.rewardCampaign && !c.game) {
      // NOTE: a reward campaign naming no game looks the same finished or not started; one naming a game keeps "may need linking", seen 2026-11-23.
      rewardUnproven = true;
      unproven?.push(c);
    } else {
      unstarted = true;
      if (!c.rewardCampaign) notStarted?.push(c);
    }
  }
  if (isBlocked) return 'blocked';
  if (reward) return 'reward';
  if (unstarted) return 'unstarted';
  if (rewardUnproven) return 'reward_unproven';
  // NOTE: a timer badge with no session may mean already earned; one that left the in-progress list at its requirement is badge_left instead, seen 2026-11-20.
  if (badgeUnseen) return 'badge_unseen';
  return badgeLeft ? 'badge_left' : 'finished';
}

/** Reward-inventory badge campaigns in progress that no open channel lists; rising minutes there mean an unseen badge is earning. Bound: what the answer holds (MAX_REWARD_GROUPS); anything no longer in it is dropped. */
export function unplacedBadges(prev, groups, placed, now) {
  if (!Array.isArray(groups)) return Array.isArray(prev) ? prev : [];
  const old = new Map((Array.isArray(prev) ? prev : []).map((u) => [`${u.campaignId}/${u.id}`, u]));
  return groups
    .filter((g) => g.badge && !g.earned && g.status !== 'CLAIMED' && typeof g.minutes === 'number' && !placed.has(g.campaignId))
    .map((g) => {
      const o = old.get(`${g.campaignId}/${g.id}`);
      const first = o ? o.first : g.minutes;
      return {
        campaignId: g.campaignId,
        id: g.id,
        required: g.required,
        minutes: g.minutes,
        first,
        firstAt: o ? o.firstAt : now,
        at: now,
        rising: g.minutes > first,
      };
    });
}

/** Badge groups seen leaving Twitch's in-progress reward list before reaching their requirement. Bound: LEFT_BADGES_MAX, newest kept. */
export function leftBadges(prev, before, groups, now) {
  let out = Array.isArray(prev) ? prev : [];
  // NOTE: a 180-minute badge read 179, then its group left the list and the session moved on: earned without a reading of 180, seen 2026-11-20.
  if (!Array.isArray(groups) || groups.length >= MAX_REWARD_GROUPS) return out;
  const listed = new Set(groups.map((g) => `${g.campaignId}/${g.id}`));
  out = out.filter((x) => !listed.has(`${x.campaignId}/${x.id}`));
  for (const g of before?.groups || []) {
    if (!g.badge || g.earned || g.status === 'CLAIMED' || typeof g.minutes !== 'number' || !(g.required > 0)) continue;
    const key = `${g.campaignId}/${g.id}`;
    if (listed.has(key) || g.minutes >= g.required || out.some((x) => `${x.campaignId}/${x.id}` === key)) continue;
    out = [...out, { campaignId: g.campaignId, id: g.id, minutes: g.minutes, required: g.required, readAt: before.at, at: now }];
  }
  return out.slice(-LEFT_BADGES_MAX);
}

/** Within this many minutes of its requirement, a badge or drop leaving the list reads as likely earned. */
export const LEFT_NEAR_MINUTES = 2;

// NOTE: result first, short reading explained; "last read 59 of 60" read as missing it by a minute, seen 2026-11-23.
function leftDropText(subject, d) {
  const read = Math.min(d.minutes, d.required);
  const why = read < d.required ? ', and Twitch can remove a finished drop before it shows the last minute' : '';
  return `${subject} is probably earned: it left Twitch's in-progress list at ${read} of ${d.required} minutes${why}.`;
}

/** Inventory drops seen leaving every list within LEFT_NEAR_MINUTES of their requirement: likely earned. An entry ends when Inventory lists the drop unclaimed again or its window ends. Bound: LEFT_DROPS_MAX, newest kept. */
export function leftDrops(prev, near, open, listed, now) {
  // NOTE: a BADGE reward with no claim step read 59 of 60, then vanished from every list with nothing said; only Inventory's own answer starts an entry, seen 2026-11-22.
  let out = (Array.isArray(prev) ? prev : []).filter((x) => !open.has(x.id) && !endedAt(x, now));
  for (const d of Array.isArray(near) ? near : []) {
    if (open.has(d.id) || listed.has(d.id) || endedAt(d, now) || out.some((x) => x.id === d.id)) continue;
    out = [...out, { ...d, at: now }];
  }
  return out.slice(-LEFT_DROPS_MAX);
}

const endedAt = (x, now) => x.endsAt != null && now >= x.endsAt;

const keptRewards = (list, now) => (Array.isArray(list) ? list : []).filter((x) => x?.campaignId && !endedAt(x, now));

/** Reward campaigns on open channels seen in progress in the reward inventory, so finishing one is a seen change. Bound: REWARDS_DONE_MAX, newest kept; dropped when the campaign ends. */
export function rewardsCounting(prev, streams, groups, done, now) {
  const out = keptRewards(prev, now).filter((x) => !done.has(x.campaignId));
  for (const c of Array.isArray(groups) ? (streams || []).flatMap((st) => st.channel?.campaigns || []) : []) {
    if (!c.rewardCampaign || out.some((x) => x.campaignId === c.id) || !groups.some((g) => g.campaignId === c.id)) continue;
    out.push({ campaignId: c.id, name: c.name, endsAt: dateOr(c.endAt, null) });
  }
  return out.slice(-REWARDS_DONE_MAX);
}

/** Reward campaigns seen going from in progress to finished. An entry ends when the reward inventory lists the campaign again (another account, or Twitch restarting it). Bound: REWARDS_DONE_MAX, newest kept; dropped when the campaign ends. */
export function rewardsDone(prev, finished, listed, now) {
  // NOTE: the last day's group left the reward inventory, the page called it claimed a second later, and the session kept naming it half a minute, seen 2026-11-23.
  return [
    ...keptRewards(prev, now).filter((x) => !listed.has(x.campaignId)),
    ...keptRewards(finished, now).map((x) => ({ ...x, at: now })),
  ].slice(-REWARDS_DONE_MAX);
}

/** Drop IDs Inventory lists and has not marked claimed. */
export function openInInventory(campaigns) {
  return new Set(campaigns.flatMap((c) => (c.timeBasedDrops || []).filter((d) => d?.self?.isClaimed !== true).map((d) => d?.id)));
}

/** The candidates leftDrops watches next poll: Inventory drops near their requirement, plus earlier ones another list still holds. Bound: LEFT_DROPS_MAX. */
export function nearDrops(prevNear, active, inventoryIds, open, listed, now) {
  // NOTE: the real exit from Inventory took up to four minutes, so one poll of the session holding on must not lose a candidate, seen 2026-11-22.
  const own = active
    .filter((d) => inventoryIds.has(d.campaignId) && !d.unjudged && !d.held && d.required - d.minutes <= LEFT_NEAR_MINUTES)
    .map((d) => ({ id: d.id, campaignId: d.campaignId, name: d.name, minutes: d.minutes, required: d.required, endsAt: d.endsAt }));
  const carried = (Array.isArray(prevNear) ? prevNear : [])
    .filter((d) => !open.has(d.id) && listed.has(d.id) && !endedAt(d, now) && !own.some((x) => x.id === d.id));
  return [...own, ...carried].slice(0, LEFT_DROPS_MAX);
}

/** Not-started drops listed across open channels (update, upcoming): 20 tabs could each list 20 campaigns. */
export const UPCOMING_MAX = 60;

/** Credited drops the lists did not place, kept for Copy debug info (update, creditUnlisted). */
export const CREDIT_UNLISTED_MAX = 10;

/** How long a drop placed on a channel by its minutes stays there with no further rise (update). */
export const PLACED_KEEP_MS = 30 * 60000;

/** Which day (0-based) of a repeating reward group Twitch's panel shows. */
export function dayIndex(g, required, now) {
  const total = g?.repeatTimes > 1 ? g.repeatTimes : 1;
  if (total <= 1) return 0;
  const grants = Math.max(0, g.grants ?? 0);
  const expired = g.windowEnd != null && g.windowEnd <= now;
  const minutes = expired ? 0 : g.minutes ?? 0;
  if (grants < total && (g.status === 'CLAIMABLE' || !(required > 0 && minutes >= required))) return grants;
  return Math.max(0, Math.min(grants, total) - 1);
}

function dayReward(dayRewards, campaignId, g, required, now) {
  const entry = (Array.isArray(dayRewards) ? dayRewards : []).find((x) => x.campaignId === campaignId && x.groupId === g.id);
  if (!entry?.days?.length) return null;
  const day = entry.days[dayIndex(g, required, now)] ?? entry.days[0];
  return day?.name ? day : null;
}

// NOTE: bound: the open channels' own campaigns, seen 2026-11-19
function rewardCampaigns(streams, inventoryIds, groups, sessions, now, fresh = false, dayRewards = null) {
  const out = new Map();
  if (!groups?.length) return [];
  for (const st of streams) {
    for (const c of st.channel?.campaigns || []) {
      if (inventoryIds.has(c.id) || out.has(c.id)) continue;
      const all = (c.watchDrops || []).map((d) => [d, groups.find((g) => g.campaignId === c.id && g.id === d.id)]).filter(([, g]) => g);
      // NOTE: sibling groups of one campaign did not count together: Pokemon Holiday Collection's second and third stayed at 0 with no window while the first had a window and a grant, so they wait for it. seen 2026-12-11
      const started = (g) => g.windowEnd != null || g.minutes > 0 || (g.grants ?? 0) > 0;
      const waiting = (g) => g.repeatTimes > 1 && !started(g) && all.some(([, h]) => h !== g && started(h) && (h.grants ?? 0) < h.repeatTimes);
      const matched = all.filter(([, g]) => !waiting(g));
      if (!matched.length) continue;
      const repeats = matched.some(([, g]) => g.repeatTimes);
      if (!repeats && (sessions || []).some((x) => c.watchDrops.some((d) => d.id === x.dropId) && typeof x.minutes === 'number')) continue;
      out.set(c.id, {
        id: c.id,
        name: c.name,
        endAt: c.endAt,
        imageURL: c.image,
        game: { name: c.channelOwned ? st.channel.displayName || st.login : c.game || c.name },
        fromRewards: true,
        timeBasedDrops: matched.map(([d, g]) => {
          // NOTE: a repeating drop is named for today's reward as Twitch's panel does, not the channel list's name, seen 2026-11-22.
          const day = g.repeatTimes ? dayReward(dayRewards, c.id, g, d.required, now) : null;
          const name = day?.name || d.name;
          const base = {
            id: d.id,
            name,
            requiredMinutesWatched: d.required,
            endAt: d.endAt,
            benefitEdges: [{ benefit: { name, imageAssetURL: day ? day.image || d.image : d.image } }],
            // NOTE: a channel's own badge is judged like any drop (its minutes rose one a minute, seen 2026-11-19); a held reading stays judged, marked held, or the hang clock reset every other poll, seen 2026-11-22.
            unjudged: !(c.channelOwned && !g.repeatTimes),
            ...(c.channelOwned && !g.repeatTimes && !fresh ? { held: true } : {}),
          };
          if (g.repeatTimes) {
            const done = g.grants != null && g.grants >= g.repeatTimes;
            const open = g.windowEnd != null && now < g.windowEnd;
            const today = open && g.minutes >= d.required;
            const opens = g.nextEligibleAt ?? g.windowEnd;
            return {
              ...base,
              window: true,
              startAt: today ? new Date(opens).toISOString() : d.startAt,
              ...(today ? { restUntil: opens } : {}),
              self: { currentMinutesWatched: today || !open ? 0 : g.minutes, isClaimed: done, hasPreconditionsMet: g.preconditionsMet },
            };
          }
          const claimed = g.status === 'CLAIMED';
          return {
            ...base,
            startAt: d.startAt,
            self: {
              currentMinutesWatched: g.minutes,
              isClaimed: claimed,
              dropInstanceID: !claimed && (g.status === 'CLAIMABLE' || g.earned) ? 'reward' : null,
              hasPreconditionsMet: g.preconditionsMet,
            },
          };
        }),
      });
    }
  }
  return [...out.values()];
}

// NOTE: a game campaign can be missing from Inventory while Twitch credits it, seen 2026-11-12; other watch drops come along with null minutes or a done campaign read finished while the next drop was offered, seen 2026-11-19.
function sessionCampaigns(streams, inventoryIds, sessions, rewards, previousDrops, now) {
  const out = new Map();
  const owned = new Set(rewards.ids);
  for (const st of streams) {
    for (const c of st.channel?.campaigns || []) {
      if (inventoryIds.has(c.id) || out.has(c.id)) continue;
      if (c.benefitIds?.length > 0 && c.benefitIds.every((id) => owned.has(id))) continue;
      const session = (sessions || []).find((x) => c.watchDrops?.some((d) => d.id === x.dropId));
      if (!session || typeof session.minutes !== 'number') continue;
      if (!c.channelOwned && !(session.minutes > 0)) continue;
      const done = (d) => (d.benefitIds?.length > 0 && d.benefitIds.every((id) => owned.has(id)))
        || previousDrops?.[d.id]?.peak >= d.required;
      const closed = (d) => now >= dateOr(d.endAt, dateOr(c.endAt, Infinity));
      // NOTE: a reward campaign keeps only the drop the session names; its other watch drop was the final reward, listed as 60 minutes but needing all 12 rewards, seen 2026-11-19.
      const drops = c.watchDrops.filter((d) => d.id === session.dropId || (!c.rewardCampaign && !(done(d) || closed(d))));
      out.set(c.id, {
        id: c.id,
        name: c.name,
        endAt: c.endAt,
        imageURL: c.image,
        game: { name: c.channelOwned ? st.channel.displayName || st.login : c.game || c.name },
        timeBasedDrops: drops.map((d) => ({
          id: d.id,
          name: d.name,
          requiredMinutesWatched: d.required,
          startAt: d.startAt,
          endAt: d.endAt,
          benefitEdges: [{ benefit: { name: d.name, imageAssetURL: d.image } }],
          // NOTE: on a reward campaign the session counts a running total (250 of 60); never judged, since 15 of 250 minutes were seen and called a hang, seen 2026-11-19.
          runningTotal: c.rewardCampaign && d.id === session.dropId,
          unjudged: c.rewardCampaign && d.id === session.dropId,
          self: { currentMinutesWatched: d.id === session.dropId ? session.minutes : null, isClaimed: false, hasPreconditionsMet: true },
        })),
      });
    }
  }
  return [...out.values()];
}

function blockedCampaigns(campaigns, now) {
  const out = new Map();
  for (const c of campaigns) {
    if (!isLive(c, now)) continue;
    for (const d of c.timeBasedDrops || []) {
      const self = d.self;
      if (!self || !(d.requiredMinutesWatched > 0) || self.isClaimed !== false || self.dropInstanceID) continue;
      if (typeof self.currentMinutesWatched === 'number' && self.currentMinutesWatched >= d.requiredMinutesWatched) continue;
      const opens = dateOr(d.startAt, -Infinity);
      if (now < opens) {
        if (!out.has(c.id)) out.set(c.id, { opens });
      } else if (self.hasPreconditionsMet === false) {
        if (!out.has(c.id)) out.set(c.id, { opens: null });
      } else {
        out.delete(c.id);
        break;
      }
    }
  }
  return out;
}

// NOTE: bound: the watch drops of the open channels, seen 2026-11-19
function pendingDrops(fromSessions, now) {
  const out = [];
  for (const c of fromSessions) {
    if (!isLive(c, now)) continue;
    for (const d of c.timeBasedDrops) {
      const unknown = d.self.currentMinutesWatched == null || (d.runningTotal && !(d.self.currentMinutesWatched < d.requiredMinutesWatched));
      if (!unknown || now < dateOr(d.startAt, -Infinity)) continue;
      const end = dateOr(d.endAt, dateOr(c.endAt, Infinity));
      out.push({
        id: d.id,
        name: d.name,
        campaignId: c.id,
        campaign: c.name,
        game: c.game?.name || '',
        image: d.benefitEdges?.[0]?.benefit?.imageAssetURL || c.imageURL || null,
        minutes: null,
        required: d.requiredMinutesWatched,
        endsAt: Number.isFinite(end) ? end : null,
        runningTotal: d.runningTotal === true,
      });
    }
  }
  return out;
}

// NOTE: Twitch's panel keeps a day-complete repeating drop with "Day opens in 4h"; without this it vanished from My Drops; bound: the watch drops of the open channels' reward campaigns, seen 2026-11-22.
function restingDrops(fromRewards, now) {
  const out = [];
  for (const c of fromRewards) {
    if (!isLive(c, now)) continue;
    for (const d of c.timeBasedDrops) {
      if (d.restUntil == null || d.self.isClaimed || !(now < d.restUntil)) continue;
      const end = dateOr(d.endAt, dateOr(c.endAt, Infinity));
      if (d.restUntil >= end) continue;
      out.push({
        id: d.id,
        name: d.name,
        campaignId: c.id,
        campaign: c.name,
        game: c.game?.name || '',
        image: d.benefitEdges?.[0]?.benefit?.imageAssetURL || c.imageURL || null,
        required: d.requiredMinutesWatched,
        opensAt: d.restUntil,
      });
    }
  }
  return out;
}

function mergeRewards(previous, seen, now) {
  const before = { ids: [], wholeAt: null, ...previous };
  if (!seen?.ids) return before;
  const ids = seen.complete ? seen.ids : [...new Set([...before.ids, ...seen.ids])];
  const doubtful = !seen.ids.length && before.ids.length > 0;
  const whole = seen.complete && !doubtful && ids.length <= REWARDS_MAX;
  return { ids: ids.slice(0, REWARDS_MAX), wholeAt: whole ? now : seen.complete ? null : before.wholeAt };
}

const dropOf = (key) => (key.endsWith(':total') ? key.slice(0, -':total'.length) : key);

function trackMinutes(previous, campaigns, sessions, firstGoodPoll, sessionOnly, now) {
  const peaks = {};
  for (const [id, rec] of Object.entries(previous ?? {})) {
    peaks[id] = typeof rec === 'number' ? { peak: rec, low: 0 } : rec;
  }
  let added = 0;
  const risen = new Set();
  const current = new Set();
  const see = (id, minutes) => {
    const rec = peaks[id];
    current.add(id);
    if (rec) {
      const stale = rec.at != null && now - rec.at > GAP_MS;
      rec.at = now;
      if (stale) {
        rec.peak = minutes;
        rec.low = 0;
        return;
      }
    }
    if (!rec) {
      const appeared = !firstGoodPoll && minutes > 0 && !sessionOnly?.has(id);
      if (appeared) {
        added = Math.max(added, 1);
        risen.add(dropOf(id));
      }
      peaks[id] = { peak: minutes, low: 0, at: now };
    } else if (minutes > rec.peak) {
      added = Math.max(added, minutes - rec.peak);
      risen.add(dropOf(id));
      rec.peak = minutes;
      rec.low = 0;
    } else if (minutes < rec.peak) {
      rec.low += 1;
      if (rec.low === 1 || rec.lowAt == null) rec.lowAt = now;
      if (rec.low >= DIP_POLLS && now - rec.lowAt >= DIP_MS) {
        rec.peak = minutes;
        rec.low = 0;
        delete rec.lowAt;
      }
    } else {
      rec.low = 0;
      delete rec.lowAt;
    }
  };
  for (const c of campaigns) {
    for (const d of c.timeBasedDrops || []) {
      if (typeof d.self?.currentMinutesWatched === 'number') see(d.runningTotal ? `${d.id}:total` : d.id, d.self.currentMinutesWatched);
    }
  }
  const windowed = new Set(campaigns.flatMap((c) => (c.timeBasedDrops || []).filter((d) => d.window).map((d) => d.id)));
  const totals = new Set(campaigns.flatMap((c) => (c.timeBasedDrops || []).filter((d) => d.window || d.runningTotal).map((d) => d.id)));
  for (const x of sessions || []) {
    // WARNING: a running total stays under its `:total` key once its campaign leaves the list; under the drop's own ID it counted 393 minutes in one poll, seen 2026-11-20.
    const key = totals.has(x.dropId) || peaks[`${x.dropId}:total`] ? `${x.dropId}:total` : x.dropId;
    if (windowed.has(x.dropId) && !peaks[key] && typeof x.minutes === 'number') {
      peaks[key] = { peak: x.minutes, low: 0, at: now, session: x.minutes };
      current.add(key);
      continue;
    }
    const rec = peaks[key];
    if (!rec || typeof x.minutes !== 'number') continue;
    // NOTE: the session counts only for a reading it has not given before; if it merely disagrees with Inventory, Inventory's dip would lower the mark and the same reading look like a gain each time, seen 2026-11-07.
    const fresh = rec.session == null || x.minutes > rec.session;
    rec.session = Math.max(rec.session ?? x.minutes, x.minutes);
    if (fresh && !firstGoodPoll && x.minutes > rec.peak) see(key, x.minutes);
  }
  let excess = Object.keys(peaks).length - DROPS_MAX;
  for (const id of Object.keys(peaks)) {
    if (excess <= 0) break;
    // WARNING: never prune a mark Twitch still reports: it would read as new, and so as a gain, on every poll; a drop missing from one answer also keeps its mark, seen 2026-11-07.
    if (current.has(id)) continue;
    delete peaks[id];
    excess -= 1;
  }
  return { peaks, added, risen };
}

function diagnose(candidates, streams, active, unclaimed) {
  const playingCount = streams.filter((s) => s.playerState === 'playing').length;
  const named = (s) => s.displayName || s.login;
  const notPlaying = candidates.filter((s) => s.playerState !== 'playing');
  if (notPlaying.length === candidates.length) {
    const s = candidates[0];
    return { cause: s.playerState, message: PLAYER_STATES[s.playerState].stall(named(s)), tabId: s.tabId };
  }
  const playing = candidates.find((s) => s.playerState === 'playing');
  // NOTE: only when nothing else in that campaign has started; a claim waiting while the next drops rose hid a second stream, seen 2026-11-09.
  const blocked = unclaimed.find((u) => {
    const rest = active.filter((d) => d.campaignId === u.campaignId);
    return rest.length > 0 && rest.every((d) => !d.minutes);
  });
  if (blocked) {
    return {
      cause: 'claim_first',
      message: `${blocked.name} is earned but unclaimed. The next drop in that campaign may not start until you claim it.`,
      tabId: playing.tabId,
    };
  }
  if (playingCount > STREAM_SOFT_LIMIT) {
    return {
      cause: 'too_many',
      message: `${playingCount} streams are playing here. Twitch reportedly stops counting above ${STREAM_SOFT_LIMIT} per IP. Close the extras.`,
      tabId: playing.tabId,
    };
  }
  // NOTE: a second playing stream stopped counting entirely; not reloadable. One run still earned with two, so the message does not blame it, see docs/twitch-drops-facts.md, seen 2026-11-09.
  const other = streams.find((s) => s.playerState === 'playing' && s.tabId !== playing.tabId);
  if (other) {
    const message = other.login && other.login === playing.login
      ? `${named(playing)} stopped earning while playing in two tabs. Close one of them.`
      : named(other)
        ? `${named(playing)} stopped earning while ${named(other)} is also playing. Close or pause ${named(other)}.`
        : `${named(playing)} stopped earning while another Twitch tab is playing video. Close or pause that tab.`;
    return { cause: 'second_stream', message, tabId: playing.tabId, otherTabId: other.tabId };
  }
  return {
    cause: 'uncounted',
    message: `${named(playing)} stopped earning. Reload the tab if it stays stuck.`,
    tabId: playing.tabId,
  };
}

function forgetAccount(s) {
  if (s.rewards) s.rewards.wholeAt = null;
  s.rewardSeen = null;
  s.subSeen = null;
  s.subEarned = null;
  // NOTE: seen-transition state must not cross accounts; the last account's drops read as just left, replayed 2026-11-24.
  s.nearDone = [];
  s.leftDrops = [];
  s.rewardInv = null;
  s.leftBadges = [];
  s.rewardsCounting = [];
  s.rewardsDone = [];
  s.unplacedBadges = [];
  s.repeats = {};
}

/** (previous state, observation, time) -> next state; obs is `{ error }` or `{ campaigns, rewards, session, streams }`. */
export function update(prev, obs, now) {
  const s = { ...emptyState(), ...(prev ? structuredClone(prev) : {}) };
  if (!Array.isArray(s.timeline)) s.timeline = [];
  if (!s.verdict?.code) s.verdict = { code: 'starting' };
  s.lastPollAt = now;
  if (obs.accountChanged) {
    forgetAccount(s);
    s.notifiedClaims = [];
  }

  if (obs.error) {
    const code = obs.error.kind === 'auth' ? 'signed_out' : obs.error.kind === 'api_changed' ? 'api_changed' : 'error';
    s.verdict = { code, message: obs.error.message };
    if (code === 'signed_out') {
      forgetAccount(s);
      // NOTE: one signed-out answer can be a stray 401, so the announced claims go only when a second one follows, seen 2026-12-25.
      if (prev?.verdict?.code === 'signed_out') s.notifiedClaims = [];
    }
    return s;
  }
  const claimedInInventory = new Set(obs.campaigns.flatMap((c) => c.timeBasedDrops || []).filter((d) => d.self?.isClaimed === true).map((d) => d.id));
  s.notifiedClaims = s.notifiedClaims.filter((id) => !claimedInInventory.has(id));

  if (s.lastOkAt != null && now - s.lastOkAt > GAP_MS) s.resumeAt = now;
  const firstGoodPoll = s.lastOkAt == null;
  if (firstGoodPoll) s.resumeAt = now;
  s.lastOkAt = now;

  s.rewards = mergeRewards(s.rewards, obs.rewards, now);
  // NOTE: a failed reward call (about half of real calls) reuses the last answer for REWARD_HOLD_MS; read from s, not prev, since forgetAccount may have emptied it, seen 2026-11-20.
  const lastInv = s.rewardInv;
  const held = lastInv && now - lastInv.at < REWARD_HOLD_MS ? lastInv : null;
  s.rewardInv = Array.isArray(obs.rewardGroups) ? { at: now, groups: obs.rewardGroups } : held;
  // NOTE: bound: one answer (MAX_REWARD_GROUPS), replaced by the next good one, seen 2026-11-24
  if (Array.isArray(obs.rewardGroups)) s.rewardSeen = { at: now, groups: obs.rewardGroups };
  // NOTE: bound: MAX_REWARD_GROUPS (parseSubProgress), replaced by the next good answer, seen 2026-11-29
  if (Array.isArray(obs.subProgress)) s.subSeen = { at: now, groups: obs.subProgress };
  // NOTE: bound: MAX_EARNED_GROUPS (parseEarnedGroups), replaced by the next good one, seen 2026-11-29
  if (Array.isArray(obs.subEarned)) s.subEarned = { at: now, groups: obs.subEarned };
  s.rewardCheck = obs.rewardGroups === undefined ? (prev?.rewardCheck ?? null)
    : { at: now, ok: Array.isArray(obs.rewardGroups), groups: Array.isArray(obs.rewardGroups) ? obs.rewardGroups.length : null };
  const inventoryIds0 = new Set(obs.campaigns.map((c) => c.id));
  const placed = new Set([
    ...inventoryIds0,
    ...(obs.streams || []).flatMap((st) => [...(st.channel?.campaigns || []), ...(st.channel?.badges || [])].map((c) => c.id)),
  ]);
  const blind = (obs.streams || []).some((st) => st.channel?.unknown || st.channel?.badgeLookupFailed);
  s.unplacedBadges = unplacedBadges(s.unplacedBadges, blind ? undefined : obs.rewardGroups, placed, now);
  s.leftBadges = leftBadges(s.leftBadges, lastInv, obs.rewardGroups, now);
  const leftNear = new Set(s.leftBadges.filter((x) => x.required - x.minutes <= LEFT_NEAR_MINUTES).map((x) => x.id));
  const fromRewards = rewardCampaigns(obs.streams || [], inventoryIds0, s.rewardInv?.groups, obs.sessions, now, Array.isArray(obs.rewardGroups), obs.dayRewards);
  const fromSessions = sessionCampaigns(obs.streams || [], new Set([...inventoryIds0, ...fromRewards.map((c) => c.id)]), obs.sessions, s.rewards, s.drops, now);
  // NOTE: bound: REPEATS_MAX records, cleared with the account; Inventory's running total says nothing of which day a repeating drop is on, seen 2026-12-10.
  const days = judgeRepeats({
    campaigns: obs.campaigns,
    streams: obs.streams || [],
    readings: obs.repeatProgress,
    groups: s.rewardInv?.groups,
    groupsAt: s.rewardInv?.at,
    claimed: new Set((Array.isArray(obs.claimedGroups) ? obs.claimedGroups : []).filter((x) => x?.campaignId && x.groupId && now < x.endAt).map((x) => `${x.campaignId}/${x.groupId}`)),
    prev: s.repeats,
    now,
    gapMs: GAP_MS,
  });
  s.repeats = days.records;
  const allCampaigns = [...days.campaigns, ...fromRewards, ...fromSessions];
  const { active, unclaimed } = summarize(allCampaigns, now);
  const blocked = blockedCampaigns(allCampaigns, now);
  s.pending = pendingDrops([...fromSessions, ...days.unreadable], now);
  s.resting = restingDrops([...fromRewards, ...days.rest], now);
  const sessionGroups = { ...s.rewardInv, groups: [...days.pseudo, ...(s.rewardInv?.groups || [])] };
  const listedIds = new Set([...active, ...unclaimed, ...s.pending, ...s.resting].map((d) => d.id));
  const openIds = openInInventory(obs.campaigns);
  s.leftDrops = leftDrops(s.leftDrops, s.nearDone, openIds, listedIds, now);
  for (const x of s.leftDrops) leftNear.add(x.id);
  // NOTE: a drop with days left leaving Inventory is not "likely earned"; the next day opens later, seen 2026-12-10.
  s.nearDone = nearDrops(s.nearDone, active.filter((d) => !days.repeating.has(d.id)), inventoryIds0, openIds, listedIds, now);
  const pending = new Map();
  for (const d of s.pending) if (!pending.has(d.campaignId)) pending.set(d.campaignId, d);
  const known = obs.sessions || (obs.session ? [obs.session] : []);

  const sessionOnly = new Set([...fromSessions, ...fromRewards, ...days.rest, ...days.unreadable, ...days.counting].flatMap((c) => c.timeBasedDrops.flatMap((d) => [d.id, `${d.id}:total`])));
  const { peaks, added, risen } = trackMinutes(s.drops, allCampaigns, known, firstGoodPoll, sessionOnly, now);
  // NOTE: bound: the marks stay within DROPS_MAX, or as many as Twitch currently reports, seen 2026-11-07
  s.drops = peaks;
  // NOTE: each mark keeps its drop's name so a warning can still name a drop whose campaign left the channel's list; bound: the marks, seen 2026-11-20.
  for (const c of allCampaigns) {
    for (const d of c.timeBasedDrops || []) {
      const name = d.benefitEdges?.[0]?.benefit?.name || d.name;
      if (!name) continue;
      for (const key of [d.id, `${d.id}:total`]) if (peaks[key]) peaks[key].name = name;
    }
  }
  const gained = added > 0;
  if (gained) {
    s.lastGainAt = now;
    s.lastGainLogin = known.find((x) => risen.has(x.dropId))?.login ?? null;
  }

  const inventoryIds = new Set(allCampaigns.map((c) => c.id));
  // NOTE: minutes win over the lists: channel lists left out campaigns Twitch was crediting, so a rising session drop is placed on its channel; bound: one placement per open tab, seen 2026-11-22.
  const campaignOf = (dropId) => allCampaigns.find((c) => (c.timeBasedDrops || []).some((d) => d.id === dropId))?.id ?? null;
  const listedOn = (st) => new Set((st.channel?.campaigns || []).map((c) => c.id));
  // WARNING: a reward running total or window reading placed here reads `reward`, never `eligible`; judging them caused a false Hung and reload, seen 2026-11-18.
  const unfinished = (dropId) => active.some((d) => d.id === dropId && d.remaining > 0);
  const judged = (dropId) => active.some((d) => d.id === dropId && d.remaining > 0 && !d.unjudged);
  const placedHere = new Map();
  for (const st of obs.streams || []) {
    const was = (prev?.placed || []).find((p) => p.tabId === st.tabId && p.login === st.login);
    // WARNING: a silent poll keeps the placement, since a hung drop never rises to restore it; it ends on credit moving, finishing, listing, tab close or PLACED_KEEP_MS, seen 2026-11-22.
    if (!st.login || !st.channel || st.channel.unknown || !st.channel.live) {
      if (was && st.channel?.unknown && now - was.lastRise < PLACED_KEEP_MS) placedHere.set(st.tabId, was);
      continue;
    }
    const here = known.filter((x) => x.login === st.login);
    const fresh = here.find((x) => risen.has(x.dropId) && unfinished(x.dropId) && campaignOf(x.dropId) && !listedOn(st).has(campaignOf(x.dropId)));
    const moved = was && known.some((x) => x.dropId === was.dropId && x.login !== st.login);
    // NOTE: Twitch credits "while they're live in {Category}", so a new category ends a placement at once; an unreadable one (undefined) keeps it, seen 2026-11-22.
    const game = st.channel.gameId;
    const changedGame = was && game !== undefined && was.gameId !== undefined && game !== was.gameId;
    const keep = was && !moved && !changedGame && now - was.lastRise < PLACED_KEEP_MS && unfinished(was.dropId) && !listedOn(st).has(was.campaignId) ? was : null;
    const p = fresh
      ? { tabId: st.tabId, login: st.login, dropId: fresh.dropId, campaignId: campaignOf(fresh.dropId), gameId: game, since: was?.dropId === fresh.dropId && !changedGame ? was.since : now, lastRise: now }
      : keep && keep.gameId === undefined && game !== undefined ? { ...keep, gameId: game } : keep;
    if (p) placedHere.set(st.tabId, p);
  }
  s.placed = [...placedHere.values()];
  const PLACEABLE = new Set(['no_drops', 'sub_only', 'unstarted', 'reward_unproven', 'finished', 'blocked', 'badge_unseen', 'badge_left']);
  const claimed = new Set((Array.isArray(obs.claimedGroups) ? obs.claimedGroups : []).filter((x) => x?.campaignId && x.groupId && now < x.endAt).map((x) => `${x.campaignId}/${x.groupId}`));
  const rewardList = s.rewardInv && s.rewardInv.groups.length < MAX_REWARD_GROUPS ? s.rewardInv.groups : null;
  const listedRewards = new Set((rewardList || []).map((g) => g.campaignId));
  const ownedIds = new Set(s.rewards.ids);
  const offered = (obs.streams || []).flatMap((st) => st.channel?.campaigns || []);
  const finishedNow = !rewardList ? [] : keptRewards(s.rewardsCounting, now).filter((x) => !listedRewards.has(x.campaignId)
    && !pending.has(x.campaignId) && !active.some((d) => d.campaignId === x.campaignId)
    && offered.some((c) => c.id === x.campaignId && rewardProven(c, ownedIds, claimed)));
  s.rewardsDone = rewardsDone(s.rewardsDone, finishedNow, listedRewards, now);
  s.rewardsCounting = rewardsCounting(s.rewardsCounting, obs.streams, rewardList, new Set(s.rewardsDone.map((x) => x.campaignId)), now);
  const tabs = {};
  // WARNING: not-started drops are listed apart from active; minutes left there would make the channel eligible and its first minute a hang, seen 2026-11-22.
  const upcoming = new Map();
  const streams = (obs.streams || []).map((st) => {
    const old = s.tabs[st.tabId];
    const rec = old && old.login === st.login ? old : null;
    const { state: playerState, keepReading } = classifyPlayer(st, rec, now);
    const notStarted = [];
    const unproven = [];
    const listedState = classifyChannel(st, active, inventoryIds, s.rewards, blocked, pending, new Set([...fromRewards, ...days.rest].map((c) => c.id)), leftNear, notStarted, claimed, unproven);
    const place = placedHere.get(st.tabId);
    const channelState = place && PLACEABLE.has(listedState) ? (judged(place.dropId) ? 'eligible' : 'reward') : listedState;
    if (channelState === 'unstarted') {
      for (const c of notStarted) {
        if (now >= dateOr(c.endAt, Infinity)) continue;
        for (const d of c.watchDrops || []) {
          if (upcoming.size >= UPCOMING_MAX || upcoming.has(d.id) || !(d.required > 0)) continue;
          if (now < dateOr(d.startAt, -Infinity) || now >= dateOr(d.endAt, Infinity)) continue;
          const end = dateOr(d.endAt, dateOr(c.endAt, Infinity));
          upcoming.set(d.id, { id: d.id, name: d.name, campaignId: c.id, campaign: c.name, game: c.game || '', image: d.image || c.image || null, minutes: null, required: d.required, endsAt: Number.isFinite(end) ? end : null });
        }
      }
    }
    const leftHere = channelState === 'finished' ? s.leftDrops.find((l) => (st.channel?.campaigns || []).some((c) => c.id === l.campaignId)) : null;
    tabs[st.tabId] = {
      login: st.login,
      since: rec ? rec.since : now,
      lastTime: keepReading ? rec.lastTime : st.player?.currentTime ?? null,
      lastTimeAt: keepReading ? rec.lastTimeAt : now,
      playerState,
      channelState,
      stateSince: rec?.channelState === channelState && rec.stateSince != null ? rec.stateSince : now,
      ableSince: channelState === 'unknown'
        ? rec?.ableSince ?? null
        : channelState === 'eligible' && playerState !== 'paused' ? rec?.ableSince ?? now : null,
    };
    return {
      tabId: st.tabId,
      login: st.login,
      displayName: st.channel?.displayName || st.login,
      since: tabs[st.tabId].since,
      playerState,
      muted: !!st.player?.muted,
      hidden: !!st.player?.hidden,
      channelState,
      stateSince: tabs[st.tabId].stateSince,
      ableSince: tabs[st.tabId].ableSince,
      // NOTE: bound: what Twitch lists for one channel, plus at most one placed campaign, seen 2026-11-07
      campaignIds: [...(st.channel?.campaigns || []).map((c) => c.id), ...(place && !listedOn(st).has(place.campaignId) ? [place.campaignId] : [])],
      ...(place ? { listedState } : {}),
      pendingDrop: ['unstarted', 'badge_unseen'].includes(channelState) ? (st.channel?.campaigns || []).map((c) => pending.get(c.id)?.name).find(Boolean) ?? null : null,
      blockedOpens: channelState === 'blocked' ? [...(st.channel?.campaigns || [])].map((c) => blocked.get(c.id)).find(Boolean)?.opens ?? null : null,
      rewardOpens: channelState === 'reward' ? (st.channel?.campaigns || []).map((c) => blocked.get(c.id)?.opens).find(Boolean) ?? null : null,
      ...(channelState === 'reward_unproven' && unproven[0]?.name ? { unprovenReward: unproven[0].name } : {}),
      ...(leftHere ? { leftDrop: { id: leftHere.id, campaignId: leftHere.campaignId, name: leftHere.name, minutes: leftHere.minutes, required: leftHere.required } } : {}),
      badges: (st.channel?.badges || []).map((b) => ({
        ...b,
        drops: b.drops.map((d) => {
          const minutes = d.required > 0 ? s.drops[d.id]?.peak ?? null : null;
          const gone = d.required > 0 ? s.leftBadges.find((x) => x.id === d.id && x.campaignId === b.id) : null;
          return { ...d, minutes, ...(gone ? { left: { minutes: gone.minutes, at: gone.readAt, near: leftNear.has(d.id) } } : {}) };
        }),
      })),
      badgeLookupFailed: !!st.channel?.badgeLookupFailed,
    };
  });
  // NOTE: bound: tabs are rebuilt from the current observation each poll, so they cannot outgrow what Twitch reports, seen 2026-11-07
  s.tabs = tabs;
  const inPending = new Set((s.pending || []).map((d) => d.id));
  s.upcoming = [...upcoming.values()].filter((d) => !inPending.has(d.id));
  // NOTE: bound: CREDIT_UNLISTED_MAX, newest kept, seen 2026-11-22
  s.creditUnlisted = [...(prev?.creditUnlisted || [])];
  for (const st of streams) {
    const p = placedHere.get(st.tabId);
    if (!p || !st.listedState) continue;
    const i = s.creditUnlisted.findIndex((x) => x.login === p.login && x.dropId === p.dropId);
    const entry = { login: p.login, dropId: p.dropId, campaignId: p.campaignId, listedState: st.listedState, first: i >= 0 ? s.creditUnlisted[i].first : now, at: now };
    if (i >= 0) s.creditUnlisted.splice(i, 1);
    s.creditUnlisted.push(entry);
  }
  s.creditUnlisted = s.creditUnlisted.slice(-CREDIT_UNLISTED_MAX);

  // NOTE: Twitch answers a session for every channel with a campaign, watched or not, so the credited one is whichever is rising, seen 2026-11-22.
  const session = known.find((x) => risen.has(x.dropId))
    || known.find((x) => x.dropId === s.session?.dropId)
    || null;
  for (const st of streams) {
    st.credited = !!session && session.login === st.login && (st.channelState === 'eligible' || st.channelState === 'reward');
  }
  s.streams = streams;
  s.session = session;
  let credited = session ? allCampaigns.find((c) => (c.timeBasedDrops || []).some((d) => d.id === session.dropId))?.id ?? null : null;
  // NOTE: with the named drop done, another listed drop on that channel rising is what the minutes go to; kept on quiet polls so the ring does not flick, seen 2026-11-19.
  if (credited && !active.some((d) => d.campaignId === credited)) {
    const here = streams.find((st) => st.login === session.login)?.campaignIds || [];
    const listedHere = (id) => active.some((d) => d.campaignId === id && here.includes(id));
    const rising = active.find((d) => risen.has(d.id) && here.includes(d.campaignId));
    const kept = prev?.creditedCampaign && prev.creditedCampaign !== credited && listedHere(prev.creditedCampaign) ? prev.creditedCampaign : null;
    credited = rising?.campaignId ?? kept ?? credited;
  }
  s.creditedCampaign = credited;
  s.active = active.sort((a, b) => risen.has(b.id) - risen.has(a.id) || (b.id === session?.dropId) - (a.id === session?.dropId) || a.remaining - b.remaining);
  s.unclaimed = unclaimed.sort((a, b) => (a.claimBy ?? Infinity) - (b.claimBy ?? Infinity) || 0);

  const bucket = Math.floor(now / 60000);
  const candidates = streams.filter((st) => st.channelState === 'eligible');
  const front = new Set((obs.streams || []).filter((st) => st.player && st.player.hidden === false).map((st) => st.tabId));
  const frontFirst = (list) => {
    const shown = list.filter((st) => front.has(st.tabId)).sort((a, b) => (b.stateSince ?? 0) - (a.stateSince ?? 0));
    return shown.length ? shown : list;
  };
  const heldOnly = (st) => {
    const ds = s.active.filter((d) => st.campaignIds?.includes(d.campaignId) && d.remaining > 0 && !d.unjudged);
    return ds.length > 0 && ds.every((d) => d.held);
  };
  // NOTE: a tab able to earn for under a minute is not watched unless credit landed; its first check is a baseline, and a red square a second after opening read as a lost minute, seen 2026-11-23.
  const settled = (st) => now - Math.max(st.ableSince ?? st.since ?? 0, s.resumeAt ?? 0) >= FULL_MINUTE_MS;
  // NOTE: minutes Twitch credits to a drop done for today are watched minutes that count for nothing; without them the rate line was empty, seen 2026-12-10.
  const restingTabs = streams.some((st) => st.credited && st.playerState === 'playing' && st.campaignIds?.some((id) => days.rest.some((c) => c.id === id)));
  const watching = candidates.some((st) => !heldOnly(st) && (gained || settled(st))) || (gained && restingTabs);
  const last = s.timeline[s.timeline.length - 1];
  if (last && last.m === bucket) {
    last.g = last.g || gained;
    last.w = last.w || watching;
    last.d = (last.d ?? 0) + added;
  } else {
    s.timeline.push({ m: bucket, g: gained, w: watching, d: added });
  }
  // NOTE: bound: timeline <= TIMELINE_MAX entries, seen 2026-11-07
  if (s.timeline.length > TIMELINE_MAX) s.timeline.splice(0, s.timeline.length - TIMELINE_MAX);
  s.rate = creditRate(s.timeline);
  // NOTE: "earning slowly" counts only minutes since the credited channel last changed; a just-opened channel inherited the last one's hang; bound: two scalars, seen 2026-11-22.
  const ratedLogin = session?.login || null;
  if (ratedLogin && ratedLogin !== s.rateLogin) {
    s.rateFrom = s.rateLogin ? bucket : null;
    s.rateLogin = ratedLogin;
  }
  const ownRate = s.rateFrom != null ? creditRate(s.timeline.filter((t) => t.m >= s.rateFrom)) : s.rate;

  // NOTE: bound: tab ids from the current poll only, seen 2026-11-07
  const openTabs = new Set(streams.map((st) => st.tabId));
  const earnerTabs = Array.isArray(prev?.earnerTabs) ? prev.earnerTabs : [];
  const stillOpen = earnerTabs.filter((id) => openTabs.has(id));
  s.earnerTabs = candidates.length ? candidates.map((st) => st.tabId) : stillOpen;
  if (candidates.length) {
    s.closedAt = null;
    s.closedName = null;
  } else if (earnerTabs.length && !stillOpen.length) {
    s.closedAt = now;
    s.closedName = prev?.streams?.find((st) => st.tabId === earnerTabs[0])?.displayName ?? null;
  } else if (gained && s.closedAt != null && now - s.closedAt >= CLOSE_SETTLE_MS) {
    s.closedAt = null;
    s.closedName = null;
  }

  // NOTE: a missing <video> is not evidence: Twitch could have moved the player out of reach, seen 2026-11-07.
  const allDead = candidates.length > 0 && candidates.every((c) => !['playing', 'no_video'].includes(c.playerState));
  const unchecked = streams.some((st) => st.channelState === 'unknown');
  const limit = !candidates.length ? NO_STREAM_MS : allDead ? DEAD_PLAYER_MS : STALL_MS;
  const wasTracking = prev?.tracking === true || ['earning', 'stalled'].includes(prev?.verdict?.code) || prev?.lostAt != null;
  s.lostAt = null;
  // NOTE: the last minute landed on a channel whose reward campaign was seen finishing; held as earning it blamed outside minutes, seen 2026-11-23.
  const gainedOn = (obs.streams || []).filter((st) => st.login === s.lastGainLogin).flatMap((st) => st.channel?.campaigns || []);
  const justDone = candidates.length ? null : s.rewardsDone.findLast((x) => x.at >= s.lastGainAt && gainedOn.some((c) => c.id === x.campaignId));
  // NOTE: "lost" is judged on the tab that was earning, before the likely-earned headlines; any finished tab left open hid the warning for one that went offline, replayed 2026-11-23.
  const hasStreams = streams.some((st) => st.login);
  const earningOn = streams.find((st) => st.login === (prev?.session?.login ?? s.lastGainLogin ?? undefined));
  const done = (st) => st.channelState === 'finished' || st.channelState === 'badge_left';
  const finished = earningOn ? done(earningOn) : streams.some(done);
  // NOTE: after LOST_SHOWN_MS lostAt clears and tracking drops, so the next poll is no longer wasTracking and the plain idle sticks, seen 2026-11-23.
  const lostAt = prev?.lostAt ?? now;
  const lost = !candidates.length && hasStreams && wasTracking && !finished && s.earnerTabs.length > 0 && now - lostAt < LOST_SHOWN_MS;
  if (s.lastGainAt != null && now - s.lastGainAt < limit && s.closedAt == null && !justDone) {
    const slow = ownRate.watched >= RATE_MIN_MINUTES && ownRate.counted / ownRate.watched < SLOW_BELOW;
    // NOTE: kept only while the same channel is credited and its tab open; after closing it the old warning kept saying to close it, seen 2026-11-14.
    const keep = !obs.accountChanged && prev?.verdict?.code === 'earning' && prev.verdict.wasted && session
      && streams.some((st) => st.login === session.login)
      && (prev.verdict.channel ?? null) === (session.displayName || null);
    const wasted = risen.size
      ? wastedCredit(session, s.active, streams, risen, new Set([
        ...(s.pending || []).filter((d) => d.runningTotal).map((d) => d.id),
        // NOTE: only active drops are exempt; an earned reward drop leaves the list, so its running total rising really is wasted, seen 2026-11-19.
        ...s.active.filter((d) => d.unjudged).map((d) => d.id),
        ...openWindowUnknown(session, sessionGroups, now, s.drops),
      ]), new Map([
        ...Object.entries(s.drops).filter(([, rec]) => rec?.name).map(([id, rec]) => [id.replace(/:total$/, ''), rec.name]),
        ...allCampaigns.flatMap((c) => (c.timeBasedDrops || []).map((d) => [d.id, d.benefitEdges?.[0]?.benefit?.name || d.name])),
      ]), nextStart(session, sessionGroups, now))
      // NOTE: a judgement saved by v0.1.8 or older has no name to rebuild from and is kept as it was.
      : keep ? (prev.verdict.wasted.name ? wastedView(prev.verdict.wasted, session, s.active, streams) : prev.verdict.wasted) : null;
    s.verdict = { code: 'earning', channel: session?.displayName || null, slow, wasted, ...(slow ? { rate: ownRate } : {}) };
  } else if (!candidates.length && unchecked && prev?.verdict?.code === 'stalled'
    && streams.some((st) => st.channelState === 'unknown' && prev.streams?.some((p) => p.tabId === st.tabId && p.channelState === 'eligible'))) {
    // NOTE: one failed lookup on the stalled tab keeps the stall rather than swapping to "Cannot check" every other poll, seen 2026-11-22.
    s.verdict = prev.verdict;
  } else if (!candidates.length && unchecked) {
    // NOTE: since is clamped by resumeAt so a laptop waking is not three minutes of failure, seen 2026-11-22.
    const since = Math.max(s.resumeAt ?? 0, Math.min(...streams.filter((st) => st.channelState === 'unknown').map((st) => st.stateSince ?? now)));
    s.verdict = { code: 'idle', hasStreams: true, limited: true, since, message: 'Cannot check whether your open streams can earn Drops right now.' };
    // NOTE: lostAt is the warning key of a "Stopped earning" episode; dropping it here notified again after one failed lookup, seen 2026-12-25.
    s.lostAt = prev?.lostAt ?? null;
  } else if (!candidates.length && streams.some((st) => st.channelState === 'reward')) {
    // NOTE: quiet on purpose; a flat reading here was normal while Twitch counted every minute, seen 2026-11-18.
    const [st] = frontFirst(streams.filter((x) => x.channelState === 'reward'));
    const shown = s.active.find((d) => d.unjudged && st.campaignIds.includes(d.campaignId));
    const total = (s.pending || []).find((d) => d.runningTotal && st.campaignIds.includes(d.campaignId));
    const at = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const message = st.rewardOpens != null
      ? `${st.displayName}: Twitch says today's reward is earned. The next one opens ${st.rewardOpens - now < 86400000 ? `at ${at(st.rewardOpens)}` : `on ${new Date(st.rewardOpens).toLocaleDateString([], { month: 'short', day: 'numeric' })}`}.`
      : shown
        ? `${st.displayName}'s ${shown.name}: ${Math.min(shown.minutes, shown.required)} of ${shown.required} minutes, as Twitch reports it.`
        : `Progress for ${st.displayName}'s ${total?.name || 'reward'} could not be read. The Drops panel in ${st.displayName}'s chat shows it.`;
    s.verdict = { code: 'idle', hasStreams: true, reward: true, message };
  } else if (!candidates.length && streams.some((st) => ['unstarted', 'reward_unproven', 'badge_unseen', 'blocked'].includes(st.channelState))) {
    // NOTE: the tab in front gets its own grace and name, not a background tab's; "may need your game account linked" named the wrong channel, seen 2026-11-22.
    const all = streams.filter((st) => ['unstarted', 'reward_unproven', 'badge_unseen', 'blocked'].includes(st.channelState));
    const open = frontFirst(all);
    const inFront = open !== all;
    const since = Math.max(s.resumeAt ?? 0, inFront ? open[0].stateSince : Math.min(...open.map((st) => st.stateSince)));
    const first = open[0];
    const late = first.channelState === 'badge_unseen' ? badgeTooLate(first, now) : null;
    const message = {
      badge_unseen: late
        // NOTE: "already earned" stays first; the case was a badge Twitch's inventory lists as claimed with no session, seen 2026-11-15.
        ? `${first.displayName}'s badge has a watch timer, but Twitch is not reporting its minutes. You may already have earned it; if not, it needs ${span(late.need)} and its campaign ends in ${span(late.left)}, so it cannot finish in time.`
        : `${first.displayName}'s badge has a watch timer, but Twitch is not reporting its minutes. You may already have earned it.`,
      unstarted: first.pendingDrop
        ? `No minutes are rising on ${first.displayName}, and Twitch reports none for its ${first.pendingDrop}.`
        : `${first.displayName} has a campaign that has not started counting. It may need your game account linked.`,
      reward_unproven: `Cannot tell whether you have finished ${first.unprovenReward || 'the reward campaign'} on ${first.displayName}. The Drops panel in its chat shows your progress.`,
      blocked: first.blockedOpens != null
        ? `${first.displayName}'s next drop opens ${first.blockedOpens - now < 86400000
          ? `at ${new Date(first.blockedOpens).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
          : new Date(first.blockedOpens).toLocaleDateString([], { month: 'short', day: 'numeric' })}.`
        : `${first.displayName}'s next drop has requirements not met yet. An earlier drop may need claiming first.`,
    }[first.channelState];
    // NOTE: a next drop with an opening time from Twitch is already settled; waiting four minutes first said less than was known, seen 2026-11-23.
    const known = first.channelState === 'blocked' && first.blockedOpens != null;
    s.verdict = now - since < STALL_MS && !known
      ? { code: 'waiting', since }
      : {
        code: 'idle',
        hasStreams: true,
        limited: true,
        badge: first.channelState === 'badge_unseen',
        blocked: first.channelState === 'blocked',
        unstarted: first.channelState === 'unstarted',
        ...(first.channelState === 'reward_unproven' ? { unproven: true } : {}),
        message,
      };
  } else if (!candidates.length && !lost && streams.some((st) => st.channelState === 'badge_left')) {
    // NOTE: one reading short of the requirement, then gone from the list, is how an earned badge looked; not a warning, seen 2026-11-20.
    const [st] = frontFirst(streams.filter((x) => x.channelState === 'badge_left'));
    const name = st.displayName || st.login;
    const d = (st.badges || []).flatMap((b) => b.drops || []).find((x) => x.left?.near);
    const read = d ? ` at ${d.left.minutes} of ${d.required} minutes` : '';
    s.verdict = {
      code: 'idle',
      hasStreams: true,
      badgeLeft: true,
      message: `Twitch stopped listing ${name}'s badge${read}, so you have probably earned it. The badge picker in ${name}'s chat shows whether you have it.`,
    };
  } else if (!candidates.length && !lost && streams.some((st) => st.leftDrop)) {
    const [st] = frontFirst(streams.filter((x) => x.leftDrop));
    const d = st.leftDrop;
    s.verdict = {
      code: 'idle',
      hasStreams: true,
      dropLeft: true,
      message: `${leftDropText(`${st.displayName || st.login}'s ${d.name}`, d)} Your Drops inventory on Twitch shows whether you have it.`,
    };
  } else if (!candidates.length) {
    s.verdict = { code: 'idle', hasStreams };
    if (lost) {
      s.lostAt = lostAt;
      s.verdict.lost = true;
      s.verdict.message = 'No open stream can earn a drop now. The channel may have changed game, gone offline or raided away.';
    } else if (justDone && !s.closedName) {
      s.verdict.rewardDone = true;
      s.verdict.message = rewardDoneText(justDone.name);
    }
  } else {
    // NOTE: a tab whose lookup failed keeps its ableSince in the clock, else the stall's key moved and notified twice more, seen 2026-12-25.
    const able = [...candidates, ...streams.filter((st) => st.channelState === 'unknown')].filter((c) => c.ableSince != null);
    const clock = Math.min(...(able.length ? able.map((c) => c.ableSince) : candidates.map((c) => c.since)));
    const since = Math.max(s.lastGainAt ?? 0, s.resumeAt ?? 0, clock);
    const stale = candidates.every(heldOnly) && prev?.verdict?.code !== 'stalled';
    if (now - since < limit || stale) {
      s.verdict = { code: 'waiting', since };
    } else {
      s.verdict = { code: 'stalled', since, ...diagnose(candidates, streams, s.active, s.unclaimed) };
    }
  }
  const v = s.verdict;
  s.tracking = ['earning', 'stalled'].includes(v.code) || v.lost === true || ((v.limited === true || v.code === 'waiting') && wasTracking);
  return s;
}

/**
 * The one thing to interrupt the user about, or null. `key` identifies the episode, so a
 * notification fires once and a dismissed on-page pill stays dismissed until the next one.
 */
export function warning(state, now) {
  const v = state.verdict;
  const min = (t) => Math.max(1, Math.round((now - t) / 60000));
  switch (v.code) {
    case 'stalled':
      return { key: `stalled:${v.since}`, title: 'Drops not counting', short: `Drops not counting for ${min(v.since)} min`, message: v.message };
    case 'idle':
      // NOTE: a not-started, opens-later or maybe-finished drop is tracked fine, so no pill or notification, seen 2026-11-20.
      if (v.limited && (v.unstarted || v.blocked || v.unproven)) return null;
      // NOTE: a failed lookup waits GAP_MS like a failed poll; a badge without minutes already waited STALL_MS and has no since, seen 2026-11-20.
      if (v.limited && !v.badge && v.since != null && now - v.since < GAP_MS) return null;
      if (v.limited) return { key: 'limited', title: 'Drops not being tracked', short: 'Drops not being tracked', message: v.message };
      return v.lost ? { key: `lost:${state.lostAt}`, title: 'Stopped earning Drops', short: 'Stopped earning Drops', message: v.message } : null;
    case 'api_changed':
      return { key: 'api', title: 'Drops not being tracked', short: 'Drops not being tracked', message: `${v.message || 'Twitch changed its API'}. Opening your Drops page once may fix this.` };
    case 'signed_out':
      return state.lastOkAt != null ? { key: 'auth', title: 'Drops not being tracked', short: 'Drops not being tracked', message: 'Log in to twitch.tv in this browser.' } : null;
    case 'error':
      return state.lastOkAt != null && now - state.lastOkAt > GAP_MS
        ? { key: `err:${state.lastOkAt}`, title: 'Drops not being tracked', short: 'Drops not being tracked', message: `${v.message}. Progress is unknown.` }
        : null;
    default:
      return null;
  }
}

const rewardDoneText = (name) => `You have earned every watch reward in ${name || 'this reward campaign'}.`;

function claimEvents(next, out) {
  // NOTE: read from next, not prev: update() empties it there on an account change, seen 2026-12-25.
  const told = new Set(next.notifiedClaims || []);
  const current = new Set();
  for (const u of next.unclaimed) {
    if (!u.campaignActive) continue;
    current.add(u.id);
    // NOTE: Twitch's inventory shows "Connect", not "Claim", until the game account is connected (all 13 waiting rewards), seen 2026-11-19.
    if (!told.has(u.id)) {
      out.push(u.needsConnect
        ? { type: 'claim', title: 'Drop earned', message: `${u.name} is earned. Twitch asks you to connect your game account before you can claim it.` }
        : { type: 'claim', title: 'Drop ready to claim', message: `${u.name} is ready to claim.` });
    }
  }
  // NOTE: a reward drop leaves the list with a failed lookup or a closed tab, so being absent forgets nothing, seen 2026-12-25.
  const over = new Set([
    ...[...(next.active || []), ...(next.resting || [])].map((d) => d.id),
    ...(next.rewardInv?.groups || []).filter((g) => g.status === 'CLAIMED').map((g) => g.id),
  ]);
  const away = [...told].filter((id) => !current.has(id) && !over.has(id));
  // NOTE: bound: NOTIFIED_CLAIMS_MAX, newest kept, never cutting one listed now (it would repeat every poll), seen 2026-12-25.
  next.notifiedClaims = [...away, ...current].slice(-Math.max(NOTIFIED_CLAIMS_MAX, current.size));
}

/** Things worth interrupting for, once each. Mutates next to record them. */
export function events(prev, next, now) {
  const out = [];
  const w = warning(next, now);
  if (w && w.key !== prev?.notifiedWarning) out.push({ type: 'warning', title: w.title, message: w.message });
  const v = next.verdict;
  // NOTE: a check that could not tell keeps the old key; forgetting it while a background badge's warning was still true notified twice, seen 2026-11-22.
  const unsure = v?.code === 'waiting' || v?.code === 'error' || (v?.limited && v.since != null && now - v.since < GAP_MS);
  next.notifiedWarning = w ? w.key : unsure ? prev?.notifiedWarning ?? null : null;
  // NOTE: a failed check keeps the last lists, which may be another account's, so it announces no claim, seen 2026-12-25.
  if (!['error', 'signed_out', 'api_changed'].includes(v?.code)) claimEvents(next, out);
  const told = new Set(prev?.notifiedUnplaced || []);
  const unplaced = next.unplacedBadges || [];
  for (const u of unplaced) {
    if (!u.rising || told.has(u.campaignId)) continue;
    told.add(u.campaignId);
    out.push({
      type: 'unplaced',
      title: 'Badge Drops Tracker cannot show',
      message: `Twitch is counting minutes on a badge (${u.minutes} of ${u.required} min) that no open channel lists. Twitch may have changed where it lists badges. Reload the channel's tab, then Copy debug info in Settings.`,
    });
  }
  // NOTE: bound: kept only while the campaign is in unplacedBadges, seen 2026-11-19
  next.notifiedUnplaced = [...told].filter((id) => unplaced.some((u) => u.campaignId === id));
  const announced = new Set(prev?.notifiedLeft || []);
  for (const x of next.leftDrops || []) {
    if (announced.has(x.id)) continue;
    announced.add(x.id);
    out.push({ type: 'earned', title: 'Drop likely earned', message: leftDropText(x.name, x) });
  }
  // NOTE: bound: NOTIFIED_LEFT_MAX, newest kept, seen 2026-11-22
  next.notifiedLeft = [...announced].slice(-NOTIFIED_LEFT_MAX);
  const congratulated = new Set(prev?.notifiedRewards || []);
  for (const x of next.rewardsDone || []) {
    if (congratulated.has(x.campaignId)) continue;
    congratulated.add(x.campaignId);
    out.push({ type: 'earned', title: 'Campaign finished', message: rewardDoneText(x.name) });
  }
  // NOTE: bound: REWARDS_DONE_MAX, newest kept, seen 2026-11-23
  next.notifiedRewards = [...congratulated].slice(-REWARDS_DONE_MAX);
  return out;
}

export function badge(state, prefs = {}) {
  const claim = prefs.claimReminders !== false && state.unclaimed?.some((u) => u.campaignActive);
  const v = state.verdict;
  const tone = verdictTone(v);
  const color = TONE_COLORS[tone];
  switch (v.code) {
    // NOTE: the toolbar badge shows about 3 characters (HUNG was cut to HUN in Brave), so words go in the tooltip, seen 2026-11-13.
    case 'stalled': return { text: '!', color, title: 'Drops Tracker: Drops not counting' };
    case 'signed_out': return { text: 'OFF', color, title: 'Drops Tracker: log in to twitch.tv' };
    case 'error':
    case 'api_changed': return { text: '?', color, title: 'Drops Tracker: cannot read Twitch' };
    default: break;
  }
  if (v.lost) return { text: '!', color, title: 'Drops Tracker: stopped earning Drops' };
  if (v.limited && tone === 'unknown') return { text: '?', color };
  // NOTE: a claim waiting does not colour the badge; amber read as something wrong, seen 2026-11-09.
  const cc = state.creditedCampaign;
  const top = state.active[0] && (!cc || state.active[0].campaignId === cc) ? state.active[0] : null;
  if (v.code === 'earning' && v.wasted?.reason === 'earned') {
    if (v.wasted.actionable) return { text: '!', color, title: 'Drops Tracker: close the tab Twitch is crediting' };
    if (top) return { text: `${top.pct}%`, color };
    if (claim) return { text: 'CLM', color: TONE_COLORS.info };
    return { text: '', color };
  }
  if (v.code === 'earning' && (top || !claim)) return { text: top ? `${top.pct}%` : 'ON', color };
  if (claim) return { text: 'CLM', color: TONE_COLORS.info };
  if (v.code === 'waiting') return { text: '...', color };
  return { text: '', color };
}
