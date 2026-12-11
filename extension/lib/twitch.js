import { RESERVED } from './chip.js';
import { MAX_REWARD_GROUPS } from './states.js';

export const GQL_URL = 'https://gql.twitch.tv/gql';
export const CLIENT_ID = 'kimne78kx3ncx6brgo4mv6wki5h1ko';
const TIMEOUT_MS = 10000;
const RETRY_WAIT_MS = 1500;
const MAX_CHANNELS = 10;
// NOTE: 142 campaigns seen in the list; the saved list is capped here and replaced on each load. seen 2026-11-06
const DIRECTORY_MAX = 500;
// NOTE: one badge campaign per channel seen. seen 2026-11-06
const MAX_BADGE_CAMPAIGNS = 10;
// NOTE: two drops per badge campaign seen. seen 2026-11-07
const MAX_BADGE_DROPS = 20;
// NOTE: two seen on one channel; the bound stops a dismissed-campaign flood. seen 2026-11-19
const MAX_CHANNEL_CAMPAIGNS = 20;
const MAX_TEXT = 200;
// NOTE: sub drops kept per sitewide campaign; one each seen, three on one game's. seen 2026-11-29
const MAX_SUB_DROPS = 5;
/** Earned reward groups kept (subEarned); 127 seen on one account, 2026-11-29. */
export const MAX_EARNED_GROUPS = 500;
const HASH = /^[0-9a-f]{64}$/;

/** Known good hashes, tried in order. Inventory's second is the one Twitch's page used on 2026-11-06. */
export const PINNED = {
  Inventory: [
    '8337eb8541b314040b0edde0c09c5c7a2783ba1960aa9edfbf3bac16d0fec404',
    '3f6e2aea40af76f3ceadb2cca2f4b3337c2f074f3139dac1c117a20eace8b0bd',
  ],
  DropCurrentSessionContext: ['4d06b702d25d652afb9ef835d2a550031f1cf762b193523a92166f40ea3d142b'],
  DropsHighlightService_AvailableDrops: ['782dad0f032942260171d2d80a654f88bdd0c5a9dddc392e9bc92218a0f42d20'],
  VideoPlayerStreamInfoOverlayChannel: ['198492e0857f6aedead9665c81c5a06d67b25b58034649687124083ff288597d'],
  // NOTE: what Twitch's own Inventory page asked, with no variables. seen 2026-11-19
  ViewerRewardDropInventory: ['828f9f0bdbc735ce3162519717f918b811902984580389a67ad733c684291e62'],
  // NOTE: sent by the channel page with { channelID }; answers signed out, and the only place a creator badge campaign was found. seen 2026-11-19
  ChannelDropsCampaigns: ['bc073ff0bb13797898f83e93dc8009838545dec95ff7fe92243c8fa3a740f7e7'],
  // NOTE: sent by the Inventory page with no variables: earnedDropRewards, which the pinned Inventory hashes do not return. seen 2026-11-29
  BadgeCollectionEarnedRewards: ['e50adec0c34775a3a1706975ff8744d8d767e51e7bbf426571289241576e902d'],
};
const REWARD_WAIT_MS = 4000;

// NOTE: these Inventory fields fail constantly without affecting tracking. seen 2026-11-07
const OPTIONAL_INVENTORY_FIELDS = new Set(['gameEventDrops', 'gameEventDropsConnection', 'earnedDropRewards']);

export class TwitchError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/** Channel login for a live-channel page URL, else null. */
export function parseLogin(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/^(www\.|m\.)?twitch\.tv$/.test(u.hostname)) return null;
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length !== 1) return null;
  const login = parts[0].toLowerCase();
  return RESERVED.has(login) ? null : login;
}

/** Hashes for the operations we use, from a request body Twitch's own page sent. */
export function extractHashes(bodyText) {
  let parsed;
  try { parsed = JSON.parse(bodyText); } catch { return {}; }
  const found = {};
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    const name = item?.operationName;
    const hash = item?.extensions?.persistedQuery?.sha256Hash;
    if (Object.hasOwn(PINNED, name) && HASH.test(hash ?? '')) found[name] = hash;
  }
  return found;
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function send(headers, body, fetchImpl) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    return await fetchImpl(GQL_URL, { method: 'POST', headers, body, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// NOTE: with a token, a bad Client-ID and a bad token both give 401; without one they differ, 400 vs 200. seen 2026-11-07
async function clientIdRejected(fetchImpl) {
  try {
    const res = await send(
      { 'Client-ID': CLIENT_ID, 'Content-Type': 'text/plain' },
      JSON.stringify([operation('VideoPlayerStreamInfoOverlayChannel', { channel: 'twitch' }, PINNED.VideoPlayerStreamInfoOverlayChannel[0])]),
      fetchImpl,
    );
    return res.status === 400;
  } catch {
    return false;
  }
}

const operation = (operationName, variables, sha256Hash) => ({
  operationName,
  variables,
  extensions: { persistedQuery: { version: 1, sha256Hash } },
});

async function post(token, ops, fetchImpl) {
  const headers = { 'Client-ID': CLIENT_ID, Authorization: `OAuth ${token}`, 'Content-Type': 'text/plain' };
  const body = JSON.stringify(ops);
  let res;
  for (let attempt = 0; ; attempt++) {
    let failure = null;
    try {
      res = await send(headers, body, fetchImpl);
      if (res.status >= 500) failure = `Twitch answered HTTP ${res.status}`;
    } catch (e) {
      failure = e?.name === 'AbortError' ? 'Twitch did not answer in time' : 'Could not reach Twitch';
    }
    if (!failure) break;
    if (attempt >= 1) throw new TwitchError('network', failure);
    await wait(RETRY_WAIT_MS);
  }
  if (res.status === 401) {
    if (await clientIdRejected(fetchImpl)) throw new TwitchError('api_changed', 'Twitch changed its client ID');
    throw new TwitchError('auth', 'Twitch rejected the login');
  }
  if (res.status === 400) throw new TwitchError('api_changed', 'Twitch rejected the request format');
  if (res.status === 429) throw new TwitchError('network', 'Twitch is rate limiting requests');
  if (!res.ok) throw new TwitchError('network', `Twitch answered HTTP ${res.status}`);
  let parsed;
  // WARNING: send's abort timer ends at the headers; a stalled body needs its own limit or every later poll waits on it. seen 2026-11-07
  let bodyTimer;
  const stalled = new Promise((_, reject) => {
    bodyTimer = setTimeout(() => reject(new TwitchError('network', 'Twitch did not answer in time')), TIMEOUT_MS);
  });
  try {
    parsed = await Promise.race([res.json(), stalled]);
  } catch (e) {
    throw e instanceof TwitchError ? e : new TwitchError('bad_response', 'Twitch sent unreadable data');
  } finally {
    clearTimeout(bodyTimer);
  }
  if (!Array.isArray(parsed) || parsed.length !== ops.length) throw new TwitchError('bad_response', 'Twitch sent an unexpected response');
  return parsed;
}

const errorsOf = (item) => (Array.isArray(item?.errors) ? item.errors : []);
const isStale = (item) => errorsOf(item).some((e) => /PersistedQuery/i.test(e?.message ?? '') || /PERSISTED_QUERY/.test(e?.extensions?.code ?? ''));
const needsIntegrity = (item) => errorsOf(item).some((e) => /integrity/i.test(e?.message ?? ''));

function candidates(name, known) {
  const list = [known?.working?.[name], ...PINNED[name], known?.learned?.[name]];
  return [...new Set(list.filter((h) => HASH.test(h ?? '')))];
}

async function run(token, ops, ctx) {
  const results = new Array(ops.length);
  const tried = ops.map(() => 0);
  const lists = ops.map((o) => candidates(o.name, ctx.known));
  let pending = ops.map((_, i) => i);
  while (pending.length) {
    const answers = await post(token, pending.map((i) => operation(ops[i].name, ops[i].variables, lists[i][tried[i]])), ctx.fetchImpl);
    const next = [];
    pending.forEach((i, at) => {
      results[i] = answers[at];
      if (!isStale(answers[at])) {
        ctx.working[ops[i].name] = lists[i][tried[i]];
      } else if (tried[i] + 1 < lists[i].length) {
        tried[i]++;
        next.push(i);
      }
    });
    pending = next;
  }
  return results;
}

/** Empty sessions come back as a zeroed object, or null when no channel ID is sent. */
export function normalizeSession(raw) {
  if (!raw || !raw.channel || !raw.dropID) return null;
  return {
    login: raw.channel.name,
    displayName: raw.channel.displayName || raw.channel.name,
    dropId: raw.dropID,
    minutes: raw.currentMinutesWatched,
    required: raw.requiredMinutesWatched,
  };
}

/**
 * Tells one Twitch sign-in from another without keeping it: the start of its SHA-256, which the
 * sign-in cannot be worked out from. Only compared with itself, in memory (background.js).
 */
export async function loginPrint(token) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(hash, 0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Rewards the user already owns. The list is only used to rule campaigns out, so it says whether
 * it is complete: the newer query's connection is paged, and either field can fail outright. An
 * entry with no ID, or an error about the list (errors: the answer's), means part of it is missing.
 * ids: null means unknown, not none.
 */
export function parseRewards(inventory, errors = []) {
  const read = (field, list, idOf, lastPage) => {
    const all = list.map(idOf);
    const ids = all.filter(Boolean);
    const failed = errors.some((e) => !Array.isArray(e?.path) || e.path[2] === field);
    return { ids, complete: lastPage && !failed && ids.length === all.length };
  };
  if (Array.isArray(inventory?.gameEventDrops)) {
    return read('gameEventDrops', inventory.gameEventDrops, (r) => r?.id, true);
  }
  const edges = inventory?.gameEventDropsConnection?.edges;
  if (Array.isArray(edges)) {
    return read('gameEventDropsConnection', edges, (e) => e?.node?.id, inventory.gameEventDropsConnection.pageInfo?.hasNextPage === false);
  }
  return { ids: null, complete: false };
}

/**
 * The reward groups this account has earned, from Inventory's earnedDropRewards (2026-11-29, Twitch's
 * own Inventory page: 140 rewards, each with its campaign and group ID; Horde and Alliance Badge under
 * the sitewide sub drop's own campaign and drop ID). For the Sub badges list only (tracker state
 * subEarned): a sub badge whose group is here is done. CLAIMED or CLAIMABLE, as for the reward
 * inventory's sub groups. BadgeCollectionEarnedRewards gives the same list with neither a status nor a
 * group on its nodes, only the campaign and the reward (item), and Twitch's Inventory page shows each
 * as earned (same HAR): there, being listed is being earned, and the reward ID stands in for the group
 * (badges.js subBadges joins on either). Each entry: { campaignId, id: group ID or null, rewardId or null }.
 * null (keep the last list) when the field is missing, fails, or has an error
 * of its own: a partial list would bring back rows already proven done. Bound: MAX_EARNED_GROUPS,
 * one per group (per reward when no group is given); a cut list only leaves rows listed.
 */
export function parseEarnedGroups(inventory, errors = []) {
  const edges = inventory?.earnedDropRewards?.edges;
  if (!Array.isArray(edges) || errors.some((e) => !Array.isArray(e?.path) || e.path[2] === 'earnedDropRewards')) return null;
  const text = (v) => (typeof v === 'string' && v ? v.slice(0, MAX_TEXT) : null);
  const out = new Map();
  for (const x of edges) {
    const n = x?.node;
    const campaignId = text(n?.campaign?.id);
    const id = text(n?.group?.id);
    const rewardId = text(n?.item?.id);
    if (!campaignId || (!id && !rewardId)) continue;
    if (n.status !== undefined && !['CLAIMED', 'CLAIMABLE'].includes(n.status)) continue;
    const key = id ? claimKey(campaignId, id) : `reward:${claimKey(campaignId, rewardId)}`;
    if (!out.has(key)) out.set(key, { campaignId, id, rewardId });
    if (out.size >= MAX_EARNED_GROUPS) break;
  }
  return [...out.values()];
}

/** The essential answer. Anything doubtful here must fail the poll, never read as "no drops". */
export function parseInventory(item) {
  if (needsIntegrity(item)) throw new TwitchError('api_changed', 'Twitch now requires an integrity check');
  if (isStale(item)) throw new TwitchError('api_changed', 'Twitch changed its API');
  const errors = errorsOf(item);
  const user = item?.data?.currentUser;
  if (user === null && !errors.length) throw new TwitchError('auth', 'Not logged in to Twitch');
  const inventory = user?.inventory;
  if (!inventory) {
    throw errors.length
      ? new TwitchError('network', 'Twitch had a service error')
      : new TwitchError('bad_response', 'Inventory had an unexpected shape');
  }
  const damaged = errors.some((e) => {
    if (!Array.isArray(e?.path)) return false;
    const field = e.path[2];
    return field === undefined || !OPTIONAL_INVENTORY_FIELDS.has(field);
  });
  if (damaged) throw new TwitchError('network', 'Twitch had a service error');

  const campaigns = inventory.dropCampaignsInProgress;
  // NOTE: Twitch uses null for an empty list; a missing key is the query itself having changed. seen 2026-11-07
  if (campaigns === undefined) throw new TwitchError('bad_response', 'Inventory had an unexpected shape');
  if (campaigns === null && errors.length) throw new TwitchError('network', 'Twitch had a service error');
  const raw = campaigns ?? [];
  if (!Array.isArray(raw) || raw.some((c) => !c?.id)) throw new TwitchError('bad_response', 'Inventory had an unexpected shape');
  const list = raw.map((c) => ({ ...c, timeBasedDrops: (c.timeBasedDrops || []).filter(Boolean) }));
  // WARNING: every drop losing its requirement or minutes is the query changing, not "nothing in progress". seen 2026-11-07
  const drops = list.flatMap((c) => c.timeBasedDrops);
  const watchDrops = drops.filter((d) => d.requiredMinutesWatched > 0);
  if (drops.length && !drops.some((d) => typeof d.requiredMinutesWatched === 'number')) {
    throw new TwitchError('bad_response', 'Inventory had an unexpected shape');
  }
  if (watchDrops.length && !watchDrops.some((d) => typeof d.self?.currentMinutesWatched === 'number')) {
    throw new TwitchError('bad_response', 'Inventory had an unexpected shape');
  }
  // WARNING: the Sub badges list's earned groups must never cost tracking its Inventory. seen 2026-11-29
  let earned;
  try { earned = parseEarnedGroups(inventory, errors); } catch { earned = null; }
  return { campaigns: list, rewards: parseRewards(inventory, errors), earned };
}

const httpsOr = (url) => {
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
};
const dateOrNull = (value) => {
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
};
const clip = (text) => (typeof text === 'string' ? text.slice(0, MAX_TEXT) : text);

function directoryDrop(c, now) {
  // NOTE: rows are only removed on evidence; an unknown status falls back to the dates. seen 2026-11-07
  if (c.status === 'EXPIRED' || c.status === 'UPCOMING') return null;
  const endAt = dateOrNull(c.endAt);
  if (endAt != null && now >= endAt) return null;
  const drops = (c.timeBasedDrops || []).filter(Boolean);
  // NOTE: a drop's ID is its reward group's ID in ChannelDropsCampaigns, so a badge seen there later fills in its name and art (badges.js globalSubDrops); bound: MAX_SUB_DROPS per campaign. seen 2026-11-29
  const subDrops = drops
    .map((d) => ({ id: typeof d.id === 'string' ? d.id.slice(0, MAX_TEXT) : '', subs: positive(d.requiredSubs, MAX_REPEATS) }))
    .filter((d) => d.id && d.subs != null)
    .slice(0, MAX_SUB_DROPS);
  return {
    kind: 'drop',
    id: c.id,
    name: clip(c.name),
    game: clip(c.game?.displayName || c.name),
    owner: clip(c.owner?.name || ''),
    art: httpsOr(c.game?.boxArtURL),
    startAt: dateOrNull(c.startAt),
    endAt,
    drops: drops.length,
    // NOTE: drops in a campaign tick together (measured), so the longest is the whole campaign's time. seen 2026-11-07
    minutes: Math.max(0, ...drops.map((d) => d.requiredMinutesWatched || 0)),
    subs: drops.some((d) => d.requiredSubs > 0),
    ...(subDrops.length ? { subDrops } : {}),
    linked: c.self?.isAccountConnected === true,
    linkUrl: httpsOr(c.accountLinkURL),
  };
}

function directoryReward(r, now) {
  if (!r?.id || !r.name) return null;
  const endAt = dateOrNull(r.endsAt);
  if (endAt != null && now >= endAt) return null;
  return {
    kind: 'reward',
    id: r.id,
    name: clip(r.name),
    game: clip(r.name),
    owner: clip(r.brand || ''),
    art: httpsOr(r.image?.image1xURL),
    startAt: dateOrNull(r.startsAt),
    endAt,
    minutes: r.unlockRequirements?.minuteWatchedGoal || 0,
    sitewide: r.isSitewide === true,
    rewards: (r.rewards || []).map((x) => clip(x?.name)).filter(Boolean).slice(0, 5),
    linkUrl: httpsOr(r.externalURL) || httpsOr(r.aboutURL),
  };
}

/**
 * Twitch's whole campaign list, from the answer its own Drops page received. A list that cannot
 * be trusted must throw, never come back short or empty: an empty list means "nothing is running".
 */
export function parseDirectory(item, now) {
  if (needsIntegrity(item)) throw new TwitchError('api_changed', 'Twitch blocked the campaign list');
  if (isStale(item)) throw new TwitchError('api_changed', 'Twitch changed its API');
  const errors = errorsOf(item);
  const user = item?.data?.currentUser;
  // NOTE: logged out gives a null user with errors only on the rewards; an error on the user itself is Twitch failing while logged in. seen 2026-11-07
  if (user === null && !errors.some((e) => e?.path?.[0] === 'currentUser')) {
    throw new TwitchError('auth', 'Not logged in to Twitch');
  }
  if (user === null || errors.some((e) => !Array.isArray(e?.path) || e.path.includes('dropCampaigns'))) {
    throw new TwitchError('network', 'Twitch had a service error');
  }
  const raw = user?.dropCampaigns;
  if (raw === undefined) throw new TwitchError('bad_response', 'Campaign list had an unexpected shape');
  const list = (Array.isArray(raw) ? raw : []).filter((c) => c?.id && c.name);
  if (raw !== null && !Array.isArray(raw)) throw new TwitchError('bad_response', 'Campaign list had an unexpected shape');
  // WARNING: every row losing these fields is the query changing, not "nothing to watch". seen 2026-11-07
  const incomplete = !list.some((c) => c.game?.displayName)
    || !list.flatMap((c) => c.timeBasedDrops || []).some((d) => typeof d?.requiredMinutesWatched === 'number');
  if ((raw?.length && !list.length) || (list.length && incomplete)) {
    throw new TwitchError('bad_response', 'Campaign list had an unexpected shape');
  }
  // NOTE: only the drops decide whether the list is usable; rewards failing just leaves them out. seen 2026-11-07
  const rewards = Array.isArray(item.data.rewardCampaignsAvailableToUser) ? item.data.rewardCampaignsAvailableToUser : [];
  const campaigns = [
    ...rewards.map((r) => directoryReward(r, now)),
    ...list.map((c) => directoryDrop(c, now)),
  ].filter(Boolean).slice(0, DIRECTORY_MAX);
  return { campaigns };
}

const watchDropsOf = (campaign) => (campaign.timeBasedDrops || []).filter((d) => d.requiredMinutesWatched > 0);
const benefitIds = (campaign) => watchDropsOf(campaign).flatMap((d) => (d.benefitEdges || []).map((b) => b.benefit?.id)).filter(Boolean);

function parseChannel(login, item) {
  const unknown = { id: null, login, displayName: login, live: false, campaigns: [], unknown: true };
  if (errorsOf(item).length || !item?.data || !('user' in item.data)) return unknown;
  const u = item.data.user;
  // NOTE: a null user is not a channel, such as a new site route. seen 2026-11-07
  if (u === null) return { ...unknown, unknown: false };
  if (!u.id || !('stream' in u)) return unknown;
  return { id: u.id, login, displayName: u.displayName || login, live: !!u.stream, campaigns: [] };
}

export const CREATOR_BADGE_BRAND = 'CREATOR_LED_BADGE_CAMPAIGN';

// NOTE: captured groups list `categories` with `channels: null` (game drops) or `channels` with `categories: []` (channel badge); each non-empty list must include this stream. A group naming neither is placed only for a channel's own badge, as a missed badge is the failure nobody sees. gameId null means no category, undefined unreadable (returns null, undecided). seen 2026-11-22
function earnsHere(crit, channelId, gameId, ownBadge = false) {
  const has = (list, id) => list.some((k) => k?.id === id);
  const channels = Array.isArray(crit?.channels) && crit.channels.length ? crit.channels : null;
  const categories = Array.isArray(crit?.categories) && crit.categories.length ? crit.categories : null;
  if (!channels && !categories) return ownBadge && !!crit;
  if (channels && !has(channels, channelId)) return false;
  if (!categories) return true;
  if (gameId === undefined) return null;
  return gameId !== null && has(categories, gameId);
}

// NOTE: this answer is the campaign list; the highlight answer (applyCampaigns) leaves campaigns out unexplained (own badge, dismissed highlight, an OSRS watch campaign read "Sub drops only"). Failing, erroring or unplaceable with nothing earnable found makes the channel unknown. Badges are picked by brandName, not game. seen 2026-11-22
// NOTE: no default for gameId: a default would turn undefined (category unreadable) into null (none). seen 2026-11-22
function applyChannelCampaigns(channel, item, now, gameId) {
  const c = channel;
  if (c.unknown) return;
  const failed = errorsOf(item).length > 0;
  // NOTE: null with no error is Twitch's "none" (5 of 6 live channels without drops, signed out); a missing key, another shape, or null beside an error is a failed lookup. seen 2026-11-22
  const raw = item?.data?.channelDropCampaigns;
  const list = raw === null && !failed ? [] : raw;
  c.badges ||= [];
  c.campaigns ||= [];
  if (!Array.isArray(list)) {
    c.badgeLookupFailed = true;
    if (!c.campaigns.length) c.unknown = true;
    return;
  }
  if (failed) c.badgeLookupFailed = true;
  let undecided = false;
  const have = new Set([...c.badges, ...c.campaigns].map((x) => x.id));
  // NOTE: read before the skip below: the highlight answer places Gold Recap, but only this list says it repeats (times 2, reset 86400); times 1 is once, null unreadable. A failed answer gives none. Bound: MAX_REPEAT_GROUPS. seen 2026-12-10
  if (!failed) {
    for (const x of list) {
      if (!Array.isArray(x?.rewardGroups) || x.brandName === CREATOR_BADGE_BRAND || Date.parse(x.endAt) <= now) continue;
      for (const g of x.rewardGroups) {
        const crit = g?.progressCriteria;
        if (typeof g?.id !== 'string' || crit?.requirementType !== 'WATCH' || !(crit.requirements?.minutesWatched > 0)) continue;
        const rule = seenRepeats(crit);
        c.repeats ||= {};
        if (Object.keys(c.repeats).length < MAX_REPEAT_GROUPS) c.repeats[g.id] = { times: rule.times, reset: rule.reset ?? null };
      }
    }
  }
  for (const x of list) {
    if (!x?.id || have.has(x.id) || !Array.isArray(x.rewardGroups)) continue;
    const badge = x.brandName === CREATOR_BADGE_BRAND;
    const ended = Date.parse(x.endAt) <= now;
    const placed = x.rewardGroups.filter((g) => g?.id).map((g) => [g, earnsHere(g.progressCriteria, c.id, gameId, badge)]);
    if (!badge && !ended && placed.some(([g, at]) => at === null && g.progressCriteria?.requirementType === 'WATCH')) undecided = true;
    const here = placed.filter(([, at]) => at === true).map(([g]) => g);
    if (!here.length) continue;
    if (!badge) {
      // NOTE: an ended campaign is left out; whether this answer keeps them is unmeasured, and one would turn "No Drops" into "Not counting yet". seen 2026-11-20
      if (ended) continue;
      addListedCampaign(c, x, here, x.game?.displayName || x.game?.name || null);
      have.add(x.id);
      continue;
    }
    have.add(x.id);
    const drops = here.slice(0, MAX_BADGE_DROPS).map((g) => {
      const crit = g.progressCriteria;
      const reward = (g.rewards || [])[0];
      return {
        id: g.id,
        name: reward?.name || g.name || x.name,
        image: httpsOr(reward?.thumbnailURL) || httpsOr(x.imageURL),
        required: crit.requirementType === 'WATCH' && crit.requirements?.minutesWatched > 0 ? crit.requirements.minutesWatched : 0,
        subs: crit.requirements?.subs || 0,
      };
    });
    if (c.badges.length < MAX_BADGE_CAMPAIGNS) c.badges.push({ id: x.id, name: x.name, endAt: x.endAt, drops });
    const watch = drops.filter((d) => d.required > 0);
    if (!watch.length) continue;
    c.subOnly = false;
    c.campaigns.push({
      id: x.id,
      name: x.name,
      benefitIds: [],
      channelOwned: true,
      rewardCampaign: false,
      game: null,
      endAt: x.endAt,
      image: x.imageURL,
      watchDrops: watch.map((d) => ({ id: d.id, name: d.name, image: d.image, required: d.required, startAt: x.startAt, endAt: x.endAt, benefitIds: [] })),
    });
  }
  if ((failed || undecided) && !c.campaigns.length) c.unknown = true;
}

// NOTE: without this a dismissed-highlight channel read "No Drops" and a session running total was taken for a finished drop; group and reward IDs here equal applyCampaigns' drop and benefit IDs. game is null for GTAVI here, so a repeating group stands in for isRewardCampaign. seen 2026-11-20
function addListedCampaign(c, x, here, game) {
  const watch = here.filter((g) => g.progressCriteria.requirementType === 'WATCH' && g.progressCriteria.requirements?.minutesWatched > 0);
  if (!watch.length) {
    if (!c.campaigns.length && here.some((g) => g.progressCriteria.requirementType === 'SUB')) c.subOnly = true;
    return;
  }
  if (c.campaigns.length >= MAX_CHANNEL_CAMPAIGNS) return;
  c.subOnly = false;
  const rewardIds = (g) => (g.rewards || []).map((r) => r?.id).filter(Boolean);
  c.campaigns.push({
    id: x.id,
    name: x.name,
    benefitIds: watch.flatMap(rewardIds),
    channelOwned: false,
    rewardCampaign: watch.some((g) => g.progressCriteria.repeatableConfig?.repeatableTimes > 0),
    game,
    endAt: x.endAt,
    image: x.imageURL,
    watchDrops: watch.map((g) => ({
      id: g.id,
      name: g.rewards?.[0]?.name || g.name || x.name,
      image: httpsOr(g.rewards?.[0]?.thumbnailURL) || x.imageURL,
      required: g.progressCriteria.requirements.minutesWatched,
      startAt: x.startAt,
      endAt: x.endAt,
      benefitIds: rewardIds(g),
    })),
  });
}

/** Badge campaigns remembered from opened channels (seenBadges). */
export const MAX_SEEN_BADGES = 100;
// NOTE: watch groups, and rewards, are kept per campaign; nine seen on one. seen 2026-11-23
const MAX_SEEN_REWARDS = 40;
/** How often an unchanged campaign's age is written again. */
export const SEEN_AGAIN_MS = 6 * 3600000;

/**
 * Badge campaigns a channel lists, for the "Badges not earned yet" list (drops-tracker#12): sitewide
 * ones (game null here) and any game's with a BADGE to watch for. A channel's own badge is left out,
 * and so is a campaign with no watch goal. Read apart from applyChannelCampaigns, which skips
 * campaigns the highlight answer already gave. An answer with an error adds nothing: a list cut
 * short would replace a whole one. cut: part of the campaign could not be read or kept, so it can
 * be neither counted nor called done.
 * Kept: names, art, dates, reward and group IDs, each group's watch minutes and repeat settings, the
 * category. Not the channel, nor any progress.
 * Bounds: MAX_SEEN_REWARDS groups and rewards each, clip() and MAX_NAME on text.
 */
export function parseSeenBadges(item, gameId, now) {
  const list = item?.data?.channelDropCampaigns;
  if (!Array.isArray(list) || errorsOf(item).length) return [];
  return list.map((x) => seenBadge(x, gameId, now)).filter(Boolean);
}

const YEAR_MINUTES = 365 * 24 * 60;
const YEAR_SECONDS = YEAR_MINUTES * 60;
const MAX_REPEATS = 1000;
const positive = (n, max) => (Number.isFinite(n) && n > 0 && n <= max ? n : null);

// NOTE: times null (unreadable) must not read as once; `all` is one reward for doing every repeat (Evolutions) where GTAVI gives one per repeat, and false with a last-chance extension, whose rule is unknown. seen 2026-11-23
function seenRepeats(crit) {
  const r = crit.repeatableConfig;
  if (r === null) return { times: 1 };
  const times = positive(r?.repeatableTimes, MAX_REPEATS);
  if (times == null || times === 1) return { times };
  return {
    times,
    reset: positive(r.resetIntervalSeconds, YEAR_SECONDS),
    all: r.shouldCompleteAllRepeatsToEarn === true && r.isLastChanceExtensionEnabled !== true,
  };
}

// NOTE: the reward types seen on live campaigns that are no badge. A POOL can hold one, and a missing or new type is unknown, so it stays listed. seen 2026-12-11
const NOT_BADGE = ['EMOTE', 'DIRECT_ENTITLEMENT'];
const notBadge = (r) => NOT_BADGE.includes(r?.distributionType);

function seenBadge(x, gameId, now) {
  const endAt = dateOrNull(x?.endAt);
  if (typeof x?.id !== 'string' || !x.id || typeof x.name !== 'string' || !x.name) return null;
  if (x.brandName === CREATOR_BADGE_BRAND || !Array.isArray(x.rewardGroups)) return null;
  // NOTE: with no end date nothing would ever drop it. seen 2026-11-24
  if (endAt == null || endAt <= now) return null;
  const groups = [];
  const places = new Map();
  let room = MAX_SEEN_REWARDS;
  let cut = false;
  let more = false;
  let someChannels = false;
  for (const g of x.rewardGroups) {
    const crit = g?.progressCriteria;
    const type = crit?.requirementType;
    if (typeof g?.id !== 'string' || !g.id || typeof type !== 'string') {
      cut = true;
      continue;
    }
    if (type !== 'WATCH' || crit.requirements?.subs > 0) more = true;
    if (type !== 'WATCH') continue;
    const all = Array.isArray(g.rewards) ? g.rewards : [];
    // NOTE: an emote or game item is in no badge list, so counting it kept a finished campaign listed for good. seen 2026-12-11
    const badges = all.filter((r) => !notBadge(r));
    if (all.length && !badges.length) continue;
    const rewards = badges.filter((r) => typeof r?.id === 'string' && r.id);
    const kept = rewards.slice(0, room);
    room -= kept.length;
    if (!kept.length || kept.length !== badges.length || !(crit.requirements?.minutesWatched > 0)) cut = true;
    if (!kept.length) continue;
    groups.push({
      id: g.id,
      minutes: positive(crit.requirements?.minutesWatched, YEAR_MINUTES),
      ...seenRepeats(crit),
      rewards: kept.map((r) => {
        const art = httpsOr(r.thumbnailURL);
        return {
          id: r.id,
          name: (typeof r.name === 'string' ? r.name : '').slice(0, MAX_NAME),
          badge: r.distributionType === 'BADGE',
          ...(art ? { art } : {}),
        };
      }),
    });
    if (Array.isArray(crit.channels) && crit.channels.length) someChannels = true;
    for (const k of Array.isArray(crit.categories) ? crit.categories : []) {
      if (typeof k?.id === 'string' && typeof k.displayName === 'string' && k.displayName) places.set(k.id, k.displayName.slice(0, MAX_NAME));
    }
  }
  const badge = groups.some((g) => g.rewards.some((r) => r.badge));
  if (!groups.length || (!badge && x.game !== null)) return null;
  // NOTE: Evolutions lists 21 categories; the one it was seen in is where a channel had it. seen 2026-11-23
  const seenIn = !someChannels && places.has(gameId);
  const placeId = someChannels ? undefined : seenIn ? gameId : places.keys().next().value;
  return {
    id: x.id,
    name: clip(x.name),
    art: httpsOr(x.imageURL),
    infoUrl: httpsOr(x.detailsURL),
    startAt: dateOrNull(x.startAt),
    endAt,
    gameless: x.game === null,
    badge,
    more,
    cut,
    someChannels,
    place: placeId === undefined ? null : { id: placeId, name: places.get(placeId) },
    places: places.size,
    placeIds: [...places.keys()].slice(0, MAX_SEEN_REWARDS),
    seenIn,
    groups,
  };
}

/**
 * IDs of campaigns in a ChannelDropsCampaigns answer whose every watch reward is shown to be something
 * other than a badge (NOT_BADGE: an emote, a game item): at least one watch group, no group unreadable.
 * Anything not shown stays out, so its row stays listed. Never throws. Bound: one answer's campaigns.
 */
export function noBadgeCampaigns(item) {
  const list = item?.data?.channelDropCampaigns;
  if (!Array.isArray(list) || errorsOf(item).length) return [];
  const none = [];
  for (const c of list) {
    if (typeof c?.id !== 'string' || !c.id || !Array.isArray(c.rewardGroups)) continue;
    const groups = c.rewardGroups;
    if (!groups.every((g) => typeof g?.id === 'string' && typeof g.progressCriteria?.requirementType === 'string')) continue;
    const watch = groups.filter((g) => g.progressCriteria.requirementType === 'WATCH');
    const shown = watch.length > 0 && watch.every((g) => Array.isArray(g.rewards) && g.rewards.length > 0
      && g.rewards.every(notBadge));
    if (shown) none.push(c.id);
  }
  return none;
}

// NOTE: chrome.storage gives object keys back sorted, so plain JSON never matches; this stringifies with keys in order. seen 2026-11-24
const sorted = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
  : v));

/**
 * Stored seen campaigns with fresh ones replacing their own. Never dropped for being absent: no
 * opened channel need carry one. An unchanged one keeps its stored entry, so the list is only
 * written when something changed. Dropped when the campaign ends. Bound: MAX_SEEN_BADGES, newest kept.
 */
export function mergeSeenBadges(stored, fresh, now) {
  const out = new Map();
  for (const c of Array.isArray(stored) ? stored : []) {
    if (c?.id && now < c.endAt && Array.isArray(c.groups) && c.groups.length) out.set(c.id, c);
  }
  // NOTE: two tabs listing one campaign in two categories keep one of them, the same every poll. seen 2026-11-24
  const first = new Map();
  for (const f of Array.isArray(fresh) ? fresh : []) if (!first.get(f.id)?.seenIn && (f.seenIn || !first.has(f.id))) first.set(f.id, f);
  for (const f of first.values()) {
    const old = out.get(f.id);
    let next = { ...f, at: now };
    if (old?.seenIn && !f.seenIn && old.place && f.placeIds.includes(old.place.id)) next = { ...next, place: old.place, seenIn: true };
    const age = now - old?.at;
    out.set(f.id, age >= 0 && age <= SEEN_AGAIN_MS && sorted({ ...old, at: 0 }) === sorted({ ...next, at: 0 }) ? old : next);
  }
  return [...out.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).slice(-MAX_SEEN_BADGES);
}

function applyCampaigns(channel, item) {
  const c = channel;
  if (errorsOf(item).length || !item?.data || !('channel' in item.data)) {
    c.unknown = true;
    return;
  }
  const raw = item.data.channel?.viewerDropCampaigns;
  if (raw === undefined && item.data.channel !== null) {
    c.unknown = true;
    return;
  }
  const drops = (raw || []).flatMap((x) => x?.timeBasedDrops || []);
  if (drops.length && !drops.some((d) => typeof d?.requiredMinutesWatched === 'number')) {
    // WARNING: the field moved; without this it would read as "no Drops here". seen 2026-11-07
    c.unknown = true;
    return;
  }
  // NOTE: sub-only campaigns never gain from watching, so they must not count as eligible. seen 2026-11-07
  const watchable = (raw || []).filter((x) => watchDropsOf(x).length > 0);
  c.subOnly = !watchable.length && (raw || []).length > 0;
  c.badges = (raw || []).filter((x) => x?.id && x.game === null).slice(0, MAX_BADGE_CAMPAIGNS).map((x) => ({
    id: x.id,
    name: x.name,
    endAt: x.endAt,
    drops: (x.timeBasedDrops || []).filter(Boolean).slice(0, MAX_BADGE_DROPS).map((d) => ({
      id: d.id,
      name: d.benefitEdges?.[0]?.benefit?.name || d.name || x.name,
      image: httpsOr(d.benefitEdges?.[0]?.benefit?.imageAssetURL) || httpsOr(x.imageURL),
      required: d.requiredMinutesWatched || 0,
      subs: d.requiredSubs || 0,
    })),
  }));
  c.campaigns = watchable.map((x) => ({
    id: x.id,
    name: x.name,
    benefitIds: benefitIds(x),
    // WARNING: a channel's own badge has an explicit null game, never listed by Inventory; test exactly null so a missing field cannot silence a game campaign. seen 2026-11-07
    channelOwned: x.game === null,
    // NOTE: isRewardCampaign campaigns report a running total on the daily drop, and another watch drop can be a final reward locked behind the rest; a channel badge carries the flag but its session minutes are real progress, so it is left out. seen 2026-11-19
    rewardCampaign: x.summary?.isRewardCampaign === true && x.game !== null,
    game: x.game?.displayName || null,
    endAt: x.endAt,
    image: x.imageURL,
    watchDrops: watchDropsOf(x).map((d) => ({
      id: d.id,
      name: d.benefitEdges?.[0]?.benefit?.name || d.name || x.name,
      image: d.benefitEdges?.[0]?.benefit?.imageAssetURL || x.imageURL,
      required: d.requiredMinutesWatched,
      startAt: d.startAt,
      endAt: d.endAt,
      benefitIds: (d.benefitEdges || []).map((b) => b.benefit?.id).filter(Boolean),
    })),
  }));
}

/** Repeating reward groups whose day rewards are kept (dayRewards). */
export const MAX_DAY_GROUPS = 20;
const MAX_DAYS = 31;
const MAX_NAME = 100;

/**
 * Each repeating watch group's reward per day, from the DropChannelCampaignsProgress answer Twitch's
 * channel page received (page-hook.js; the query needs Twitch's integrity token, so the extension
 * never asks it). Read from Twitch's client, 2026-11-22: its generic card shows day n's reward as
 * rewardGroup.rewards[n], else rewards[0] (module 756662); its GTA6 card replaces that with
 * pool.rewards[n] of the group's "ordered daily chest", a reward ID from Twitch's remote config
 * that the extension cannot see (module 635265). GTAVI's group lists one reward, the chest (POOL,
 * "GTA DVD Chest", default image, in ChannelDropsCampaigns), so a group whose only reward is a pool
 * holding one reward per repeat is read as that chest. A pool of another size, whose order is not
 * known, is not. A group with fewer than two days is not kept. Names and art only: the answer's progress (self) is the viewer's and is not kept.
 * null when unreadable. Bound: MAX_DAY_GROUPS groups of MAX_DAYS.
 */
export function parseDayRewards(item) {
  const list = item?.data?.channelDropCampaignsProgress;
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const c of list) {
    if (typeof c?.id !== 'string' || !Array.isArray(c.rewardGroups)) continue;
    for (const g of c.rewardGroups) {
      const crit = g?.progressCriteria;
      const times = crit?.repeatableConfig?.repeatableTimes;
      if (typeof g?.id !== 'string' || crit?.requirementType !== 'WATCH' || !(times > 1) || !Array.isArray(g.rewards)) continue;
      const pool = g.rewards.length === 1 ? g.rewards[0]?.pool?.rewards : null;
      const source = Array.isArray(pool) && pool.length === times ? pool : g.rewards;
      const days = source.slice(0, MAX_DAYS).map((r) => ({ name: typeof r?.name === 'string' ? r.name.slice(0, MAX_NAME) : '', image: httpsOr(r?.thumbnailURL) }));
      // NOTE: one reward for every day names no day; the list's own reward stands and it would take a slot (10 single-reward groups out of 20). seen 2026-11-23
      if (days.length < 2 || !days.some((d) => d.name)) continue;
      out.push({ campaignId: c.id, groupId: g.id, endAt: dateOrNull(c.endAt), days });
      if (out.length >= MAX_DAY_GROUPS) return out;
    }
  }
  return out;
}

/** Stored day rewards with a fresh answer's groups replacing their own. Ended campaigns dropped. Bound: MAX_DAY_GROUPS, newest kept. */
export function mergeDayRewards(stored, parsed, now) {
  const fresh = (Array.isArray(parsed) ? parsed : []).map((x) => ({ ...x, at: now }));
  const key = (x) => `${x.campaignId}/${x.groupId}`;
  const kept = (Array.isArray(stored) ? stored : []).filter((x) => !fresh.some((f) => key(f) === key(x)));
  return [...kept, ...fresh]
    .filter((x) => x.endAt == null || now < x.endAt)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .slice(-MAX_DAY_GROUPS);
}

/** Reward groups remembered as claimed (claimedGroups). Ten seen on one channel, 2026-11-23. */
export const MAX_CLAIMED_GROUPS = 100;

/**
 * Reward groups the DropChannelCampaignsProgress answer calls finished for this viewer: CLAIMED,
 * with every repeat granted. The one thing found that says so for a reward given as a POOL: the
 * owned list held neither the ball Night Out lists nor the badge it became, and the reward
 * inventory lists neither campaign once done (captured 2026-11-23, drops-tracker#17). IDs and the
 * campaign's end only: no minutes, counts or names. A channel's own badge is left out: it has its
 * own rules. listed: every watch group the answer names, so a merge can take back a flag the
 * answer no longer supports (another account). null when unreadable or only partly answered, which
 * is unknown and must change nothing.
 */
export function parseClaimedGroups(item) {
  const list = item?.data?.channelDropCampaignsProgress;
  if (!Array.isArray(list) || errorsOf(item).length) return null;
  const claimed = [];
  const listed = [];
  for (const c of list) {
    if (typeof c?.id !== 'string' || !Array.isArray(c.rewardGroups) || c.brandName === CREATOR_BADGE_BRAND) continue;
    const endAt = dateOrNull(c.endAt);
    for (const g of c.rewardGroups) {
      const crit = g?.progressCriteria;
      if (typeof g?.id !== 'string' || crit?.requirementType !== 'WATCH') continue;
      listed.push(claimKey(c.id, g.id));
      // NOTE: with no end date nothing would ever drop the flag. seen 2026-11-23
      if (endAt == null || g.self?.status !== 'CLAIMED') continue;
      // NOTE: a repeating group may read CLAIMED after each day's grant, so every repeat has to be granted. seen 2026-11-23
      if (crit.repeatableConfig && !(crit.repeatableConfig.repeatableTimes > 0 && g.self.grantCount >= crit.repeatableConfig.repeatableTimes)) continue;
      claimed.push({ campaignId: c.id, groupId: g.id, endAt });
    }
  }
  return { claimed, listed };
}

const claimKey = (campaignId, groupId) => `${campaignId}/${groupId}`;

/** Stored claimed groups with a fresh answer's own groups replaced. Ended campaigns dropped. Bound: MAX_CLAIMED_GROUPS, newest kept. */
export function mergeClaimedGroups(stored, parsed, now) {
  const answered = new Set(parsed?.listed || []);
  const kept = (Array.isArray(stored) ? stored : []).filter((x) => x?.campaignId && x.groupId && !answered.has(claimKey(x.campaignId, x.groupId)));
  return [...kept, ...(parsed?.claimed || []).map((x) => ({ ...x, at: now }))]
    .filter((x) => now < x.endAt)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .slice(-MAX_CLAIMED_GROUPS);
}

/** Repeating watch groups whose day is remembered (repeatProgress). */
export const MAX_REPEAT_GROUPS = 100;

/**
 * Each repeating watch group's day from the DropChannelCampaignsProgress answer: the grants so far,
 * the minutes counted in the open window, when it ends and when the next day opens. The only answer
 * that carries them for a drop the reward inventory does not list (Annual Recap 2026's Gold Recap,
 * measured 2026-12-10). Groups that repeat at most once, and any without a reading (self), are left
 * out. null when unreadable or partly answered, which must change nothing. Bound: MAX_REPEAT_GROUPS.
 */
export function parseRepeatProgress(item) {
  const list = item?.data?.channelDropCampaignsProgress;
  if (!Array.isArray(list) || errorsOf(item).length) return null;
  const out = [];
  for (const c of list) {
    const endAt = dateOrNull(c?.endAt);
    if (typeof c?.id !== 'string' || !Array.isArray(c.rewardGroups) || c.brandName === CREATOR_BADGE_BRAND || endAt == null) continue;
    for (const g of c.rewardGroups) {
      const crit = g?.progressCriteria;
      const times = crit?.repeatableConfig?.repeatableTimes;
      const required = crit?.requirements?.minutesWatched;
      if (typeof g?.id !== 'string' || crit?.requirementType !== 'WATCH' || !(times > 1) || !(required > 0) || !g.self) continue;
      out.push({
        campaignId: c.id,
        id: g.id,
        endAt,
        required,
        repeatTimes: times,
        reset: positive(crit.repeatableConfig.resetIntervalSeconds, YEAR_SECONDS),
        minutes: typeof g.self.currentMinutesWatched === 'number' ? g.self.currentMinutesWatched : null,
        grants: typeof g.self.grantCount === 'number' ? g.self.grantCount : null,
        windowEnd: dateOrNull(g.self.currentWindow?.expiresAt),
        nextEligibleAt: dateOrNull(g.self.nextEligibleAt),
      });
      if (out.length >= MAX_REPEAT_GROUPS) return out;
    }
  }
  return out;
}

/** Stored repeat readings with a fresh answer's own groups replaced. Ended campaigns dropped. Bound: MAX_REPEAT_GROUPS, newest kept. */
export function mergeRepeatProgress(stored, parsed, now) {
  const key = (x) => claimKey(x.campaignId, x.id);
  const fresh = (Array.isArray(parsed) ? parsed : []).map((x) => ({ ...x, at: now }));
  const answered = new Set(fresh.map(key));
  const kept = (Array.isArray(stored) ? stored : []).filter((x) => x?.campaignId && x.id && !answered.has(key(x)));
  return [...kept, ...fresh]
    .filter((x) => now < x.endAt)
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .slice(-MAX_REPEAT_GROUPS);
}

/** Sub badges remembered from opened channels (seenSubBadges). */
export const MAX_SEEN_SUBS = 60;
const MAX_SUB_ART = 6;

// NOTE: in ChannelDropsCampaigns a POOL comes without its pool, so sub badge chests are told from sub emote chests only in DropChannelCampaignsProgress. seen 2026-11-19
const subBadgeReward = (r) => r?.distributionType === 'BADGE'
  || (r?.distributionType === 'POOL' && Array.isArray(r.pool?.rewards) && r.pool.rewards.length > 0
    && r.pool.rewards.every((x) => x?.distributionType === 'BADGE'));

// NOTE: bound: MAX_SEEN_SUBS badges, MAX_SUB_ART images each, MAX_NAME on names. seen 2026-11-29
function subBadgesIn(list, now) {
  const out = [];
  for (const x of Array.isArray(list) ? list : []) {
    const endAt = dateOrNull(x?.endAt);
    if (typeof x?.id !== 'string' || !x.id || typeof x.name !== 'string' || !Array.isArray(x.rewardGroups)) continue;
    // NOTE: with no end date nothing would ever drop it. seen 2026-11-29
    if (endAt == null || endAt <= now) continue;
    if (x.brandName === CREATOR_BADGE_BRAND) continue;
    for (const g of x.rewardGroups) {
      const crit = g?.progressCriteria;
      if (typeof g?.id !== 'string' || !g.id || crit?.requirementType !== 'SUB') continue;
      const subs = positive(crit.requirements?.subs, MAX_REPEATS);
      const reward = (Array.isArray(g.rewards) ? g.rewards : []).find(subBadgeReward);
      if (subs == null || !reward) continue;
      const pool = reward.distributionType === 'POOL' ? reward.pool.rewards : [reward];
      const text = (v) => (typeof v === 'string' ? v.slice(0, MAX_NAME) : '');
      out.push({
        id: g.id,
        campaignId: x.id,
        campaign: text(x.name),
        // NOTE: a chest's own name is the same for every sub count (GTA Sub Badge Chest); its group's is not. seen 2026-11-29
        name: (reward.distributionType === 'POOL' && text(g.name)) || text(reward.name) || text(g.name) || text(x.name),
        art: pool.map((r) => httpsOr(r?.thumbnailURL)).filter(Boolean).slice(0, MAX_SUB_ART),
        rewardIds: reward.distributionType === 'BADGE' && typeof reward.id === 'string' ? [reward.id] : [],
        subs,
        endAt,
      });
      if (out.length >= MAX_SEEN_SUBS) return out;
    }
  }
  return out;
}

/** Sub badges in a ChannelDropsCampaigns answer. An answer with an error adds nothing. */
export function parseSubBadges(item, now) {
  if (errorsOf(item).length) return [];
  return subBadgesIn(item?.data?.channelDropCampaigns, now);
}

/**
 * From the DropChannelCampaignsProgress answer the channel page received: its sub badges (with the
 * chests' pools, which only this answer has), and which sub groups this viewer is done with, CLAIMED
 * or earned for now (nextEligibleAt ahead, kept until then). done and listed are shaped for
 * mergeClaimedGroups (storage subClaimed), so a later answer takes back a flag it no longer supports
 * (another account). null when unreadable.
 */
export function parsePageSubBadges(item, now) {
  const list = item?.data?.channelDropCampaignsProgress;
  if (!Array.isArray(list) || errorsOf(item).length) return null;
  const done = [];
  const listed = [];
  for (const c of list) {
    if (typeof c?.id !== 'string' || !Array.isArray(c.rewardGroups) || c.brandName === CREATOR_BADGE_BRAND) continue;
    const endAt = dateOrNull(c.endAt);
    for (const g of c.rewardGroups) {
      if (typeof g?.id !== 'string' || g?.progressCriteria?.requirementType !== 'SUB') continue;
      listed.push(claimKey(c.id, g.id));
      if (endAt == null) continue;
      const opens = dateOrNull(g.self?.nextEligibleAt);
      if (['CLAIMED', 'CLAIMABLE'].includes(g.self?.status)) done.push({ campaignId: c.id, groupId: g.id, endAt });
      else if (opens != null && now < opens) done.push({ campaignId: c.id, groupId: g.id, endAt: Math.min(endAt, opens) });
    }
  }
  return { badges: subBadgesIn(list, now), claimed: done, listed };
}

// NOTE: answered signed out with no integrity check, unlike every query that names a campaign's rewards; no token is sent. seen 2026-11-29
const GLOBAL_BADGES_QUERY = 'query GlobalBadges { badges { id setID version title description imageURL(size: QUADRUPLE) } }';
const MAX_MATCHED_ART = 4;

/** Twitch's global badges ({ title, setID, art, how: its own words on how it is earned }), or null when not readable. Never throws. */
export function parseGlobalBadges(item) {
  const list = item?.data?.badges;
  if (!Array.isArray(list) || errorsOf(item).length) return null;
  return list
    .filter((b) => typeof b?.title === 'string' && b.title && typeof b.setID === 'string')
    .map((b) => ({
      title: b.title.slice(0, MAX_NAME),
      setID: b.setID,
      art: httpsOr(b.imageURL),
      ...(typeof b.description === 'string' && b.description && b.description !== b.title ? { how: clip(b.description) } : {}),
    }))
    .filter((b) => b.art);
}

async function postSignedOut(payload, fetchImpl = fetch) {
  let bodyTimer;
  try {
    const res = await send({ 'Client-ID': CLIENT_ID, 'Content-Type': 'text/plain' }, JSON.stringify(payload), fetchImpl);
    if (!res.ok) return null;
    // WARNING: send's abort timer ends at the headers; a stalled body needs its own limit or the sitewide list waiting on this is never saved. seen 2026-11-29
    const stalled = new Promise((resolve) => { bodyTimer = setTimeout(() => resolve(null), TIMEOUT_MS); });
    return await Promise.race([res.json(), stalled]);
  } catch {
    return null;
  } finally {
    clearTimeout(bodyTimer);
  }
}

/** The global badges, asked signed out. null on any failure: the cards then keep the box art. */
export async function fetchGlobalBadges(fetchImpl = fetch) {
  return parseGlobalBadges(await postSignedOut({ query: GLOBAL_BADGES_QUERY }, fetchImpl));
}

// NOTE: live channels in a game category answer signed out with no integrity check; sort RECENT returns streams even when VIEWER_COUNT returned 0 on one game. seen 2026-12-01
const GLOBAL_BADGE_OWNER = 'Twitch Gaming';
export const MAX_RESOLVE_GAMES = 40;
const MAX_RESOLVE_CHANNELS_PER_GAME = 2;
/** Channels looked at in a game when the first ones do not list a campaign of it. */
const MAX_LOOK_CHANNELS = 8;
/** Readable channels that must all lack a campaign before it is said to count on certain channels only. */
const MIN_LIMITED_CHANNELS = 5;
/** Where a sitewide campaign is looked for: any category does, and this one always has live channels. */
const SITEWIDE_GAME = 'Just Chatting';
// WARNING: Twitch refuses a whole batch over 35 (BATCH_LIMIT_EXCEEDED, 35 passed and 36 failed); 20 games at two channels each was 40, so no badge was ever filled in. seen 2026-12-11
export const MAX_BATCH = 35;
// NOTE: a channel with Drops turned off answers null (12 of 28 in Just Chatting), so channels with Drops on are asked for first and the plain list is the fallback. seen 2026-12-11
const GAME_LIVE_QUERY = `query GameLive($name: String!, $opts: GameStreamOptions) {
  game(name: $name) {
    id
    drops: streams(first: 20, options: { sort: VIEWER_COUNT, systemFilters: [DROPS_ENABLED] }) {
      edges {
        node {
          broadcaster {
            id
            roles { isPartner isAffiliate }
          }
        }
      }
    }
    streams(first: 10, options: $opts) {
      edges {
        node {
          broadcaster {
            id
            roles { isPartner isAffiliate }
          }
        }
      }
    }
  }
}`;

/**
 * Picks up to `max` live channel IDs from a GameLive answer: channels with Drops on before the rest,
 * and in each Partners/Affiliates (which carry sub badge drops as well as watch badges; non-monetized channels
 * omit sub drops, measured 2026-12-01). Never throws.
 */
export function parseGameChannels(item, max = MAX_RESOLVE_CHANNELS_PER_GAME) {
  const g = item?.data?.game;
  if (!g || typeof g.id !== 'string' || !g.id || errorsOf(item).length) return null;
  const seen = new Set();
  const ids = [];
  for (const list of [g.drops, g.streams]) {
    const fresh = (Array.isArray(list?.edges) ? list.edges : [])
      .map((e) => e?.node?.broadcaster)
      .filter((b) => typeof b?.id === 'string' && b.id && !seen.has(b.id) && seen.add(b.id));
    const monetized = (b) => Boolean(b.roles?.isPartner || b.roles?.isAffiliate);
    ids.push(...fresh.filter(monetized), ...fresh.filter((b) => !monetized(b)));
  }
  const channelIds = ids.map((b) => b.id).slice(0, max);
  return channelIds.length ? { gameId: g.id, channelIds } : null;
}

const sitewideWatch = (c, now) => c?.kind === 'reward' && c.sitewide === true && typeof c.id === 'string' && Boolean(c.id) && c.minutes > 0
  && (c.endAt == null || now < c.endAt) && (c.startAt == null || now >= c.startAt);

/** Posts ops in batches Twitch accepts (MAX_BATCH). One answer per op, null for each op of a batch that failed. Never throws. */
async function postBatches(ops, fetchImpl) {
  const chunks = [];
  for (let i = 0; i < ops.length; i += MAX_BATCH) chunks.push(ops.slice(i, i + MAX_BATCH));
  const answers = await Promise.all(chunks.map(async (chunk) => {
    const res = await postSignedOut(chunk, fetchImpl);
    return Array.isArray(res) && res.length === chunk.length ? res : chunk.map(() => null);
  }));
  return answers.flat();
}

/**
 * Active sitewide watch campaigns and Twitch Gaming game drop campaigns in `directory` that have not yet been resolved into
 * `seenBadges` (watch drops) or `seenSubBadges` (sub drops). Returns a `{ campaigns }` slice for
 * `resolveGlobalBadgeGames` so a fresh cached directory can fill missing games signed out without
 * reopening `/drops/campaigns`.
 */
export function unresolvedGlobalBadgeCampaigns(directory, seenBadges, seenSubBadges, now = Date.now(), { skipNoBadge = false } = {}) {
  const list = Array.isArray(directory?.campaigns) ? directory.campaigns : [];
  const seenWatch = new Set((Array.isArray(seenBadges) ? seenBadges : []).filter((b) => b?.id).map((b) => b.id));
  const seenSubs = new Set((Array.isArray(seenSubBadges) ? seenSubBadges : []).filter((s) => s?.campaignId && s?.id).map((s) => claimKey(s.campaignId, s.id)));
  const campaigns = list.filter((c) => {
    if (sitewideWatch(c, now)) return !seenWatch.has(c.id) && !(skipNoBadge && c.noBadge);
    if (c?.kind !== 'drop' || c.owner !== GLOBAL_BADGE_OWNER || typeof c.id !== 'string' || !c.id || typeof c.game !== 'string' || !c.game) return false;
    if (c.endAt != null && !(now < c.endAt)) return false;
    if (c.startAt != null && now < c.startAt) return false;
    if (skipNoBadge && c.noBadge) return false;
    const needWatch = c.minutes > 0 && !seenWatch.has(c.id);
    const needSub = Array.isArray(c.subDrops) && c.subDrops.some((d) => typeof d?.id === 'string' && d.id && !seenSubs.has(claimKey(c.id, d.id)));
    return needWatch || needSub;
  });
  return { campaigns };
}

/**
 * Resolves live Twitch Gaming drop campaigns in `directory` by querying live channel IDs per game
 * and calling ChannelDropsCampaigns signed out (no auth token, no tab opened, no watch slot).
 * Only campaigns present in `directory` are kept. Never throws: any failure returns what succeeded.
 */
export async function resolveGlobalBadgeGames(directory, fetchImpl = fetch, hashes = {}, now = Date.now()) {
  const empty = { seenBadges: [], seenSubBadges: [], noBadge: [], checked: [], limited: [], listed: [] };
  const list = Array.isArray(directory?.campaigns) ? directory.campaigns : [];
  const targets = list.filter((c) => (
    c?.kind === 'drop'
    && c.owner === GLOBAL_BADGE_OWNER
    && typeof c.id === 'string' && c.id
    && typeof c.game === 'string' && c.game
    && (c.minutes > 0 || (Array.isArray(c.subDrops) && c.subDrops.length > 0))
    && (c.endAt == null || now < c.endAt)
  ));
  const sitewide = list.filter((c) => sitewideWatch(c, now));
  if (!targets.length && !sitewide.length) return empty;
  const wantedIds = new Set([...targets, ...sitewide].map((c) => c.id));
  // NOTE: watch campaigns first, so a list past MAX_RESOLVE_GAMES loses sub badges, which have a name match to fall back on. seen 2026-12-11
  const games = [...new Set([
    ...(sitewide.length ? [SITEWIDE_GAME] : []),
    ...targets.filter((c) => c.minutes > 0).map((c) => c.game),
    ...targets.map((c) => c.game),
  ])].slice(0, MAX_RESOLVE_GAMES);

  const liveAnswers = await postBatches(
    games.map((name) => ({ query: GAME_LIVE_QUERY, variables: { name, opts: { sort: 'RECENT' } } })),
    fetchImpl,
  );
  const found = liveAnswers.map((a) => parseGameChannels(a, MAX_LOOK_CHANNELS));
  const checksIn = (from, to, want = () => true) => found.flatMap((f, g) => (f && want(games[g])
    ? f.channelIds.slice(from, to).map((channelId) => ({ gameId: f.gameId, game: games[g], channelId })) : []));

  let hashList = candidates('ChannelDropsCampaigns', hashes);
  const askDrops = async (asked) => {
    for (const hash of asked.length ? hashList : []) {
      const res = await postBatches(asked.map(({ channelId }) => operation('ChannelDropsCampaigns', { channelID: channelId }, hash)), fetchImpl);
      if (res.every((a) => a === null)) break;
      if (res.some((a) => a && isStale(a))) continue;
      hashList = [hash];
      return res;
    }
    return null;
  };
  const campaignsIn = (a) => (a && !needsIntegrity(a) && !errorsOf(a).length && Array.isArray(a.data?.channelDropCampaigns) ? a.data.channelDropCampaigns : null);

  const checks = checksIn(0, MAX_RESOLVE_CHANNELS_PER_GAME);
  const dropAnswers = await askDrops(checks);
  if (!dropAnswers) return empty;
  const listed = new Set();
  const note = (answers) => { for (const a of answers) for (const c of campaignsIn(a) ?? []) if (wantedIds.has(c?.id)) listed.add(c.id); };
  note(dropAnswers);
  // NOTE: a campaign can be missing from the first channels because it counts on a few channels only (D&D Red Dragon: on none of 69), so more are read before saying so. seen 2026-12-11
  const short = new Set(targets.filter((c) => !listed.has(c.id)).map((c) => c.game));
  if (sitewide.some((c) => !listed.has(c.id))) short.add(SITEWIDE_GAME);
  const extra = checksIn(MAX_RESOLVE_CHANNELS_PER_GAME, MAX_LOOK_CHANNELS, (game) => short.has(game));
  const extraAnswers = await askDrops(extra);
  if (extraAnswers) {
    note(extraAnswers);
    checks.push(...extra);
    dropAnswers.push(...extraAnswers);
  }
  const readIn = new Map();
  checks.forEach((c, i) => { if (campaignsIn(dropAnswers[i])) readIn.set(c.game, (readIn.get(c.game) || 0) + 1); });
  const limited = targets.filter((c) => c.minutes > 0 && !listed.has(c.id) && readIn.get(c.game) >= MIN_LIMITED_CHANNELS).map((c) => c.id);

  // NOTE: the richest entry per campaign wins, e.g. a monetized channel with more=true over a non-monetized one that omitted a sub group. seen 2026-12-01
  const byWatch = new Map();
  const bySub = new Map();
  const noBadge = new Set();
  const readGames = new Set();
  const unproven = new Set();
  for (let i = 0; i < checks.length; i++) {
    const { gameId } = checks[i];
    const ans = dropAnswers[i];
    if (!ans || needsIntegrity(ans)) continue;
    if (!errorsOf(ans).length && Array.isArray(ans.data?.channelDropCampaigns)) readGames.add(checks[i].game);
    const none = noBadgeCampaigns(ans);
    for (const id of none) if (wantedIds.has(id)) noBadge.add(id);
    // NOTE: a channel whose answer lists the campaign without proving no badge (a pool, an unnamed type, an unreadable group) outranks one that proves it. seen 2026-12-10
    for (const c of Array.isArray(ans.data?.channelDropCampaigns) ? ans.data.channelDropCampaigns : []) if (!none.includes(c?.id)) unproven.add(c?.id);
    try {
      for (const b of parseSeenBadges(ans, gameId, now)) {
        if (!wantedIds.has(b.id)) continue;
        const prev = byWatch.get(b.id);
        if (!prev || b.groups.length > prev.groups.length || (b.more && !prev.more)) byWatch.set(b.id, b);
      }
    } catch {
      // NOTE: one bad channel answer must not lose the rest. seen 2026-12-01
    }
    try {
      for (const s of parseSubBadges(ans, now)) {
        if (!wantedIds.has(s.campaignId)) continue;
        const key = claimKey(s.campaignId, s.id);
        if (!bySub.has(key)) bySub.set(key, s);
      }
    } catch {
      // NOTE: one bad channel answer must not lose the other channels' sub badges. seen 2026-12-01
    }
  }
  // NOTE: another channel's answer showing the campaign with a badge outranks one showing none. seen 2026-12-10
  const checked = [
    ...targets.filter((c) => readGames.has(c.game)).map((c) => c.id),
    ...sitewide.filter((c) => listed.has(c.id)).map((c) => c.id),
  ];
  return { seenBadges: [...byWatch.values()], seenSubBadges: [...bySub.values()], noBadge: [...noBadge].filter((id) => !byWatch.has(id) && !unproven.has(id)), checked, limited, listed: [...listed] };
}

/**
 * Keeps the `noBadge` and `limited` marks of the saved list over a Load: a campaign still listed keeps its
 * mark until a lookup says otherwise (settleNoBadge). Bound: the list's own length. Never throws.
 */
export function carryNoBadge(prev, next) {
  const old = new Map((Array.isArray(prev) ? prev : []).filter((c) => c?.noBadge === true || c?.limited === true).map((c) => [c.id, c]));
  if (!old.size || !Array.isArray(next)) return next;
  return next.map((c) => {
    const was = old.get(c?.id);
    return was ? { ...c, ...(was.noBadge === true ? { noBadge: true } : {}), ...(was.limited === true ? { limited: true } : {}) } : c;
  });
}

/**
 * Applies one lookup to the marks. A campaign shown to hold no badge gets the mark. A marked campaign
 * whose game was read again (`checked`) but is not shown to hold none loses it: a badge Twitch added
 * later, or a campaign gone from the answer, lists the row again. A game not asked, or whose answers
 * failed or were unreadable, changes nothing, so only a readable answer ever adds a mark.
 * `limited` (counts on certain channels only) is added when enough channels of its game were read and
 * none listed it, and cleared when one does.
 */
export function settleNoBadge(campaigns, resolved) {
  if (!Array.isArray(campaigns)) return campaigns;
  const none = new Set(Array.isArray(resolved?.noBadge) ? resolved.noBadge : []);
  const checked = new Set(Array.isArray(resolved?.checked) ? resolved.checked : []);
  const limited = new Set(Array.isArray(resolved?.limited) ? resolved.limited : []);
  const listed = new Set(Array.isArray(resolved?.listed) ? resolved.listed : []);
  const place = (c) => {
    if (limited.has(c?.id)) return c.limited === true ? c : { ...c, limited: true };
    if (c?.limited !== true || !listed.has(c.id)) return c;
    const { limited: _gone, ...rest } = c;
    return rest;
  };
  return campaigns.map(place).map((c) => {
    if (none.has(c?.id)) return c.noBadge === true ? c : { ...c, noBadge: true };
    if (c?.noBadge === true && checked.has(c.id)) {
      const { noBadge: _gone, ...rest } = c;
      return rest;
    }
    return c;
  });
}

/** A Twitch Gaming drop campaign with watch time and no sub drop: its badge can be named from GlobalBadges. */
export const watchOnlyOf = (c) => c?.kind === 'drop' && c.owner === GLOBAL_BADGE_OWNER && c.minutes > 0 && !c.subDrops;

/** Whether the global badge list can name this campaign's badge (matchGlobalBadges). */
export const nameable = (c) => Boolean(c?.subDrops) || watchOnlyOf(c) || (c?.kind === 'reward' && c.sitewide === true && c.rewards?.length > 0);

const SUB_WORDS = /\bsub(s|bed|scri\w*)?\b|\bgift/i;
const WATCH_WORDS = /\b(watch\w*|tun(ed|ing) in)\b/i;
/** Twitch's own words say the badge is earned by watching, and name no sub. */
const earnedByWatching = (b) => typeof b?.how === 'string' && WATCH_WORDS.test(b.how) && !SUB_WORDS.test(b.how);
const ONE_CHANNEL = /\bon the \/([a-z0-9_]{2,25}) channel\b/i;
const named = (b) => {
  const channel = b.how?.match(ONE_CHANNEL)?.[1]?.toLowerCase();
  return { name: b.title, art: [b.art], ...(b.how ? { how: b.how } : {}), ...(channel ? { channel } : {}) };
};

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * The sitewide list with each sub campaign's badge guessed by name (2026-11-29), since no
 * readable query links a badge to its campaign: the campaign's name ("Warrior Jar Alexander"), else
 * without a trailing "Badge(s)" ("Gallica Badge"), else each side of an "and" when all match ("Horde
 * and Alliance Badges"). A title in two sets takes the set named after it (`horde`, not the older
 * `warcraft`). No match, no badge: "OSRS Hardcore Worlds" gives Gnome Plush, which no name reaches.
 * A watch campaign's own badge is matched more strictly, since a wrong one sends somebody to watch for
 * nothing: one badge has that title, and past the exact name of a watch-only campaign, its description
 * must say it is earned by watching ("Clixmas": watch, while "Santa Clix" is the sub one). A sitewide
 * reward is matched on the one reward the list names. how: Twitch's description; channel: the one
 * channel it names. Kept as watchBadge on a mixed campaign, whose badge is the sub one.
 * Kept on the campaign as badge { name, art }. Bound: MAX_MATCHED_ART, MAX_NAME.
 */
export function matchGlobalBadges(directory, badges) {
  if (!Array.isArray(directory?.campaigns) || !Array.isArray(badges) || !badges.length) return directory;
  const byTitle = new Map();
  const titled = new Map();
  for (const b of badges) {
    const key = b.title.toLowerCase();
    titled.set(key, (titled.get(key) || 0) + 1);
    const old = byTitle.get(key);
    if (!old || (old.setID !== slug(b.title) && b.setID === slug(b.title))) byTitle.set(key, b);
  }
  const find = (title) => byTitle.get(title.trim().toLowerCase());
  const campaigns = directory.campaigns.map((c) => {
    const only = (title) => (titled.get(title.trim().toLowerCase()) === 1 ? find(title) : null);
    if (c?.kind === 'reward') {
      const hit = c.sitewide === true && typeof c.rewards?.[0] === 'string' ? only(c.rewards[0]) : null;
      return hit ? { ...c, badge: named(hit) } : c;
    }
    const watched = (title) => { const b = only(title); return earnedByWatching(b) ? b : null; };
    const trimmed = typeof c?.name === 'string' ? c.name.replace(/\s+badges?$/i, '') : '';
    // NOTE: a watch-only campaign whose channel signed-out lookups cannot reach (Clixmas: Clix's own channel, not the category, 2026-12-10) is matched by name only when one badge has that title: 16 of 639 titles are shared (Duelyst has seven), where a pick would be a guess. No "and" split.
    if (watchOnlyOf(c) && typeof c.name === 'string') {
      const hit = only(c.name) || watched(trimmed);
      return hit ? { ...c, badge: named(hit) } : c;
    }
    const mixed = c?.subDrops && c.minutes > 0 && c.owner === GLOBAL_BADGE_OWNER && typeof c.name === 'string' ? watched(c.name) || watched(trimmed) : null;
    if (mixed) return { ...withSubBadge(c), watchBadge: named(mixed) };
    return withSubBadge(c);
  });
  return { ...directory, campaigns };

  function withSubBadge(c) {
    if (!c?.subDrops || typeof c.name !== 'string') return c;
    const bare = c.name.replace(/\s+badges?$/i, '');
    const one = find(c.name) || find(bare);
    const parts = bare.split(/\s+and\s+/i);
    const many = !one && parts.length > 1 ? parts.map(find) : [];
    const got = one ? [one] : many.length && many.every(Boolean) ? many : [];
    if (!got.length) return c;
    return { ...c, badge: { name: one ? one.title : c.name, art: got.map((b) => b.art).slice(0, MAX_MATCHED_ART) } };
  }
}

/**
 * Stored sub badges with fresh ones replacing their own, never dropped for being absent. A chest
 * read from the page (with its pool) is not replaced by none: ChannelDropsCampaigns cannot see it.
 * An unchanged one keeps its stored entry, so the list is only written when something changed.
 * Dropped when the campaign ends. Bound: MAX_SEEN_SUBS, newest kept.
 */
export function mergeSubBadges(stored, fresh, now) {
  const key = (x) => claimKey(x.campaignId, x.id);
  const out = new Map();
  // NOTE: scope 'channel' entries were stored by the first build of this list; only global ones are listed now, so they go at the next write. a65ef65, seen 2026-11-29
  for (const x of Array.isArray(stored) ? stored : []) if (x?.id && x.campaignId && now < x.endAt && x.scope !== 'channel') out.set(key(x), x);
  for (const f of Array.isArray(fresh) ? fresh : []) {
    const old = out.get(key(f));
    const next = { ...f, at: now };
    const age = now - old?.at;
    out.set(key(f), age >= 0 && age <= SEEN_AGAIN_MS && sorted({ ...old, at: 0 }) === sorted({ ...next, at: 0 }) ? old : next);
  }
  return [...out.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).slice(-MAX_SEEN_SUBS);
}

/**
 * The reward inventory's sub groups (it lists them beside the watch ones, 2026-11-19 capture: GTA
 * Sub 1 Emote, CLAIMED): which this viewer is done with. Tracker state subSeen, forgotten with the
 * account. Bound: MAX_REWARD_GROUPS. null when unreadable.
 */
export function parseSubProgress(item) {
  if (errorsOf(item).length || needsIntegrity(item) || isStale(item)) return null;
  const list = item?.data?.currentUser?.inventory?.viewerRewardDropCampaignsInProgress;
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const c of list) {
    if (!c?.id || !Array.isArray(c.rewardGroups)) continue;
    for (const g of c.rewardGroups) {
      if (!g?.id || g.progressCriteria?.requirementType !== 'SUB' || !g.self) continue;
      out.push({
        campaignId: c.id,
        id: g.id,
        status: typeof g.self.status === 'string' ? g.self.status : null,
        nextEligibleAt: dateOrNull(g.self.nextEligibleAt),
      });
      if (out.length >= MAX_REWARD_GROUPS) return out;
    }
  }
  return out;
}

export function parseRewardInventory(item) {
  if (errorsOf(item).length || needsIntegrity(item) || isStale(item)) return null;
  const list = item?.data?.currentUser?.inventory?.viewerRewardDropCampaignsInProgress;
  if (!Array.isArray(list)) return null;
  const groups = [];
  for (const c of list) {
    if (!c?.id || !Array.isArray(c.rewardGroups)) continue;
    for (const g of c.rewardGroups) {
      const crit = g?.progressCriteria;
      const required = crit?.requirements?.minutesWatched;
      if (!g?.id || crit?.requirementType !== 'WATCH' || !(required > 0) || !g.self) continue;
      const repeat = crit.repeatableConfig;
      const win = g.self.currentWindow;
      groups.push({
        campaignId: c.id,
        id: g.id,
        // NOTE: the brand name is how Twitch's client tells a channel's own badge campaign apart. seen 2026-11-19
        badge: c.brandName === 'CREATOR_LED_BADGE_CAMPAIGN',
        required,
        minutes: typeof g.self.currentMinutesWatched === 'number' ? g.self.currentMinutesWatched : null,
        status: typeof g.self.status === 'string' ? g.self.status : null,
        earned: !!g.self.earnedReward,
        preconditionsMet: g.self.hasPreconditionsMet !== false,
        repeatTimes: repeat?.repeatableTimes > 0 ? repeat.repeatableTimes : null,
        grants: typeof g.self.grantCount === 'number' ? g.self.grantCount : null,
        windowEnd: win ? dateOrNull(win.expiresAt) : null,
        nextEligibleAt: dateOrNull(g.self.nextEligibleAt),
      });
      if (groups.length >= MAX_REWARD_GROUPS) return groups;
    }
  }
  return groups;
}

/**
 * Everything one poll needs. Throws TwitchError only when progress itself cannot be read; other
 * failures mark the affected channels unknown, so "stalled" is never judged on missing data.
 * known: { working: {op: hash}, learned: {op: hash} }. options: { askRewards, now } (now: the
 * poll's clock, for campaign end times; Date.now() when left out).
 */
export async function fetchSnapshot(token, logins, fetchImpl = fetch, known = {}, options = {}) {
  const unique = [...new Set(logins)].slice(0, MAX_CHANNELS);
  const ctx = { fetchImpl, known, working: {} };
  const first = await run(token, [
    { name: 'Inventory', variables: { fetchRewardCampaigns: false } },
    ...unique.map((channel) => ({ name: 'VideoPlayerStreamInfoOverlayChannel', variables: { channel } })),
  ], ctx);

  const { campaigns, rewards, earned } = parseInventory(first[0]);
  const channels = {};
  unique.forEach((login, i) => { channels[login] = parseChannel(login, first[i + 1]); });
  // WARNING: undefined (answer cannot say) must not read as null (Twitch says no category): that is "Sub drops only" with a drop rising. seen 2026-11-22
  const gameOf = (u) => {
    const bs = u?.broadcastSettings;
    if (!bs || typeof bs !== 'object' || !('game' in bs)) return undefined;
    if (bs.game === null) return null;
    return typeof bs.game?.id === 'string' && bs.game.id ? bs.game.id : undefined;
  };
  // NOTE: bound: one per looked-up channel; tracker state copies named fields only, so it is not stored. seen 2026-11-22
  const gameIds = new Map(unique.map((login, i) => [login, gameOf(first[i + 1]?.data?.user)]));

  // NOTE: the session query needs a channel ID with a campaign (empty gives null, an unrelated ID a zeroed session), so ask per channel and keep the first real one. seen 2026-11-07
  const liveChannels = Object.values(channels).filter((c) => c.id && c.live);
  const sessions = [];
  const seenBadges = [];
  // NOTE: bound: MAX_SEEN_SUBS per channel, merged into storage seenSubBadges. seen 2026-11-29
  const seenSubBadges = [];
  if (liveChannels.length) {
    try {
      const second = await run(token, liveChannels.flatMap((c) => [
        { name: 'DropsHighlightService_AvailableDrops', variables: { channelID: c.id } },
        { name: 'DropCurrentSessionContext', variables: { channelID: c.id, channelLogin: '' } },
        { name: 'ChannelDropsCampaigns', variables: { channelID: c.id } },
      ]), ctx);
      liveChannels.forEach((c, i) => {
        applyCampaigns(c, second[i * 3]);
        applyChannelCampaigns(c, second[i * 3 + 2], options.now ?? Date.now(), gameIds.get(c.login));
        c.gameId = gameIds.get(c.login);
        try {
          seenBadges.push(...parseSeenBadges(second[i * 3 + 2], c.gameId, options.now ?? Date.now()));
        } catch {
          // WARNING: a shape never seen must not cost this poll its channels, which the outer catch would. seen 2026-11-24
        }
        try {
          seenSubBadges.push(...parseSubBadges(second[i * 3 + 2], options.now ?? Date.now()));
        } catch {
          // NOTE: a sub badge shape never seen must not cost this poll its channels, which the outer catch would. seen 2026-11-29
        }
        const sessionAnswer = second[i * 3 + 1];
        // NOTE: the session is the only source of a badge's minutes; its query failing is not Twitch reporting none. seen 2026-11-07
        if (errorsOf(sessionAnswer).length && c.campaigns.some((x) => x.channelOwned)) c.unknown = true;
        const seen = normalizeSession(sessionAnswer?.data?.currentUser?.dropCurrentSession);
        if (seen) sessions.push(seen);
      });
    } catch (e) {
      if (e instanceof TwitchError && e.kind === 'auth') throw e;
      liveChannels.forEach((c) => { c.unknown = true; });
    }
  }

  // WARNING: a request of its own so it can never cost the poll: every failure, 401 and 429 included, is "unknown". seen 2026-11-19
  let rewardGroups;
  let subProgress;
  const inventoryIds = new Set(campaigns.map((c) => c.id));
  if ((liveChannels.length && options.askRewards) || liveChannels.some((c) => (c.campaigns || []).some((x) => !inventoryIds.has(x.id)))) {
    // NOTE: a slow answer must not hold the poll; after REWARD_WAIT_MS it counts as unknown. seen 2026-11-19
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), REWARD_WAIT_MS); });
    // WARNING: the sub list must never cost tracking its reward inventory. seen 2026-11-29
    const subsOf = (answer) => { try { return parseSubProgress(answer); } catch { return null; } };
    try {
      const asked = run(token, [{ name: 'ViewerRewardDropInventory', variables: {} }], ctx)
        .then(([answer]) => ({ groups: parseRewardInventory(answer), subs: subsOf(answer) }), () => null);
      const got = await Promise.race([asked, late]);
      rewardGroups = got?.groups ?? null;
      subProgress = got?.subs ?? null;
    } catch {
      rewardGroups = null;
      subProgress = null;
    } finally {
      clearTimeout(timer);
    }
  }

  // NOTE: Inventory gives earned rewards only on Twitch's newer hash, so they are asked on their own, capped, and any failure is null ("not read"). seen 2026-11-29
  let earnedList = earned;
  let askedEarned = false;
  if (!Array.isArray(earnedList) && options.askEarned) {
    askedEarned = true;
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), REWARD_WAIT_MS); });
    const read = (answer) => {
      if (needsIntegrity(answer) || isStale(answer)) return null;
      try { return parseEarnedGroups(answer?.data?.currentUser?.inventory, errorsOf(answer)); } catch { return null; }
    };
    try {
      const asked = run(token, [{ name: 'BadgeCollectionEarnedRewards', variables: {} }], ctx).then(([answer]) => read(answer), () => null);
      earnedList = await Promise.race([asked, late]);
    } catch {
      earnedList = null;
    } finally {
      clearTimeout(timer);
    }
  }

  return { campaigns, rewards, earned: earnedList, askedEarned, channels, session: sessions[0] ?? null, sessions, rewardGroups, subProgress, seenBadges, seenSubBadges, working: ctx.working };
}
