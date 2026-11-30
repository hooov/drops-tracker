// The Sub badges list in the Badges tab: badges that need bought or gifted subs, listed only, earned
// ones left out. Built from captured answers through the real parsers.
// gta-sub-chests-2026-11-22.json: GTAVI's channelDropCampaigns read with its chests' pools (probed
// by badge-farmer, 2026-11-22), the shape DropChannelCampaignsProgress selects (facts doc).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseSubBadges, parsePageSubBadges, mergeSubBadges, parseSubProgress, mergeClaimedGroups, MAX_SEEN_SUBS, SEEN_AGAIN_MS, parseDirectory,
  parseGlobalBadges, fetchGlobalBadges, matchGlobalBadges, parseInventory, parseEarnedGroups, MAX_EARNED_GROUPS, fetchSnapshot,
} from '../extension/lib/twitch.js';
import { update } from '../extension/lib/tracker.js';
import { subBadges, subNeed, globalSubDrops, timeLeft, urgency, earnedDue, EARNED_EVERY_MS, EARNED_OPEN_MS } from '../extension/lib/badges.js';

const load = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));
const cc = load('channel-campaigns-2026-11-19.json').answer; // GTAVI and Foxtrot's own badge.
const chests = load('gta-sub-chests-2026-11-22.json');
const osrs = load('highlight-omitted-2026-11-22.json').channelCampaigns;
const inv = load('reward-inventory-2026-11-19.json').answer;
const T19 = Date.parse('2026-11-19T12:00:00Z'); // Foxtrot's campaign ends 11-19 23:00.
const T22 = Date.parse('2026-11-22T12:00:00Z');
const GTA = 'b7669f9e-c69c-4a9b-a3b2-36266c1bdfc0';
const FOX = '2599eac2-414e-4165-8dfb-9184ea99f927';
const SUB1 = '6d363aba-d311-11f1-9179-0a58a9feac02';
const SUB2 = '74627e23-d311-11f1-84c7-0a58a9feac02';
const SUB3 = '7ed31d8e-d311-11f1-a4bf-0a58a9feac02';
const page = (list, at = T22) => parsePageSubBadges({ data: { channelDropCampaignsProgress: structuredClone(list) } }, at);
const gtaPage = (at) => page(chests.data.channelDropCampaigns, at);
const state = (over = {}) => ({ ...update(undefined, { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] }, T22), ...over });
const names = (rows) => rows.map((r) => r.name);

test('a channel\'s own sub badge is left out: only sitewide and game ones are listed', () => {
  // Foxtrot's own badge (CREATOR_LED_BADGE_CAMPAIGN), and GTAVI's chests come without their pool
  // here, so an emote chest cannot be told from a badge one: nothing from this answer.
  assert.deepEqual(parseSubBadges(cc, T19), []);
  // Foxtrot's would be found if it were not a channel's own.
  const unbranded = structuredClone(cc);
  for (const c of unbranded.data.channelDropCampaigns) c.brandName = '';
  assert.deepEqual(parseSubBadges(unbranded, T19).map((b) => b.campaignId), [FOX]);
  // On the channel page's answer too.
  const fox = structuredClone(cc.data.channelDropCampaigns.filter((c) => c.id === FOX));
  fox[0].rewardGroups.find((g) => g.progressCriteria.requirementType === 'SUB').self = { status: 'CLAIMED' };
  assert.deepEqual(page(fox, T19), { badges: [], claimed: [], listed: [] }, 'nothing kept about it');
});

test('a sitewide game sub badge (BADGE): its sub count, its badge, no channel', () => {
  const found = parseSubBadges(osrs, T22);
  assert.equal(found.length, 1);
  const [plush] = found;
  assert.equal(plush.name, 'RuneScape GnomePlush');
  assert.equal(plush.campaign, 'OSRS Hardcore Worlds');
  assert.equal(plush.subs, 1);
  assert.equal(plush.rewardIds.length, 1);
  assert.equal('scope' in plush, false);
});

test('the channel page\'s answer has the pools: GTAVI\'s three sub badge chests, not its emote chests', () => {
  const { badges } = gtaPage();
  assert.deepEqual(badges.map((b) => [b.id, b.name, b.subs]), [
    [SUB1, 'GTA Sub 1 Badge', 1],
    [SUB2, 'GTA Sub 2 Badge', 2],
    [SUB3, 'GTA Sub 3 Badge', 3],
  ]);
  assert.deepEqual(badges[0].rewardIds, [], 'a chest is in no owned list');
});

test('ended, watch groups, no sub count, unreadable, and errors add nothing', () => {
  assert.deepEqual(parseSubBadges(osrs, Date.parse('2026-12-02T00:00:00Z')), []);
  assert.deepEqual(parseSubBadges({ ...structuredClone(osrs), errors: [{ message: 'x' }] }, T22), []);
  for (const bad of [null, {}, { data: {} }, { data: { channelDropCampaigns: null } }]) assert.deepEqual(parseSubBadges(bad, T22), []);
  const noCount = structuredClone(osrs);
  for (const c of noCount.data.channelDropCampaigns) for (const g of c.rewardGroups) if (g.progressCriteria.requirements) g.progressCriteria.requirements.subs = null;
  assert.deepEqual(parseSubBadges(noCount, T22), []);
  assert.equal(parsePageSubBadges({ data: {} }, T22), null);
  assert.equal(parsePageSubBadges({ data: { channelDropCampaignsProgress: [] }, errors: [{ message: 'x' }] }, T22), null);
});

test('subNeed: "a sub" for one, a count otherwise', () => {
  assert.equal(subNeed(1), 'Subscribe or gift a sub');
  assert.equal(subNeed(3), 'Subscribe or gift 3 subs');
});

test('listed: fewest subs first, the campaign name only; no progress, and Open only with a live channel running it', () => {
  const seen = mergeSubBadges([], [...parseSubBadges(osrs, T19), ...gtaPage(T19).badges, ...parseSubBadges(cc, T19)], T19);
  const s = state({
    streams: [
      { login: 'alphatv', displayName: 'AlphaTV', channelState: 'offline', campaignIds: [GTA], badges: [] },
    ],
  });
  const rows = subBadges({ state: s, seen, claimed: [] }, T19);
  // GTA Sub 1 ends 12-01, after OSRS's 11-30, so it comes second among the one-sub badges.
  assert.deepEqual(names(rows), ['RuneScape GnomePlush', 'GTA Sub 1 Badge', 'GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
  assert.deepEqual(rows.map((r) => r.need), ['Subscribe or gift a sub', 'Subscribe or gift a sub', 'Subscribe or gift 2 subs', 'Subscribe or gift 3 subs']);
  assert.deepEqual(rows.map((r) => r.campaign), ['OSRS Hardcore Worlds', 'GTAVI Launch Celebration', 'GTAVI Launch Celebration', 'GTAVI Launch Celebration']);
  assert.equal(rows.some((r) => 'scope' in r), false, 'no Channel or Sitewide word');
  assert.equal(rows[1].open, null, 'its channel is offline');
  assert.equal(JSON.stringify(rows).match(/of \d|progress|minutes/), null, 'no progress shown');
  s.streams[0].channelState = 'eligible';
  const live = subBadges({ state: s, seen, claimed: [] }, T19);
  assert.deepEqual(live.map((r) => r.open?.href ?? null), [null, 'https://www.twitch.tv/alphatv', 'https://www.twitch.tv/alphatv', 'https://www.twitch.tv/alphatv']);
  assert.deepEqual(live[1].open, { name: 'AlphaTV', href: 'https://www.twitch.tv/alphatv' });
  // A login that is not one is never put in a link.
  s.streams[0].login = 'x/../evil';
  assert.equal(subBadges({ state: s, seen, claimed: [] }, T19)[1].open, null);
});

test('hidden: earned on the channel page, earned for today, owned, or ended; unknown stays listed', () => {
  const at = T19;
  const answer = structuredClone(chests.data.channelDropCampaigns);
  const groups = answer[0].rewardGroups;
  groups.find((g) => g.id === SUB1).self = { status: 'CLAIMED' };
  groups.find((g) => g.id === SUB2).self = { status: 'IN_PROGRESS', nextEligibleAt: new Date(at + 3600000).toISOString() };
  groups.find((g) => g.id === SUB3).self = { status: 'IN_PROGRESS', nextEligibleAt: null };
  const parsed = page(answer, at);
  const claimed = mergeClaimedGroups([], parsed, at);
  const seen = mergeSubBadges([], [...parsed.badges, ...parseSubBadges(osrs, at)], at);
  assert.deepEqual(names(subBadges({ state: state(), seen, claimed }, at)), ['RuneScape GnomePlush', 'GTA Sub 3 Badge']);
  // Earned for today comes back once that time has passed.
  assert.deepEqual(names(subBadges({ state: state(), seen, claimed }, at + 3600001)), ['RuneScape GnomePlush', 'GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
  // Owned: the BADGE is in the owned list.
  const plushId = seen.find((b) => b.name === 'RuneScape GnomePlush').rewardIds[0];
  const owns = state({ rewards: { ids: [plushId], wholeAt: at } });
  assert.deepEqual(names(subBadges({ state: owns, seen, claimed }, at)), ['GTA Sub 3 Badge']);
  // Not in a whole owned list is not proof of anything for a sub badge: it stays.
  assert.equal(names(subBadges({ state: state({ rewards: { ids: [], wholeAt: at } }), seen, claimed }, at)).includes('RuneScape GnomePlush'), true);
  // Ended: OSRS's campaign ends 11-30 23:59, GTAVI's 12-01 07:59.
  assert.deepEqual(names(subBadges({ state: state(), seen, claimed }, Date.parse('2026-12-01T00:00:00Z'))), ['GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
});

test('the reward inventory\'s sub groups: CLAIMED hides, kept in state and forgotten with the account', () => {
  const subs = parseSubProgress(inv);
  assert.deepEqual(subs, [{ campaignId: GTA, id: '676f46f8-d701-11f1-adef-0a58a9feac02', status: 'CLAIMED', nextEligibleAt: null }]);
  assert.equal(parseSubProgress({ errors: [{ message: 'x' }] }), null);
  assert.equal(parseSubProgress({ data: {} }), null);
  const obs = { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] };
  const s = update(undefined, { ...obs, subProgress: [{ campaignId: GTA, id: SUB1, status: 'CLAIMED', nextEligibleAt: null }] }, T19);
  assert.equal(s.subSeen.groups.length, 1);
  const seen = mergeSubBadges([], gtaPage(T19).badges, T19);
  assert.deepEqual(names(subBadges({ state: s, seen, claimed: [] }, T19)), ['GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
  // Not asked this poll: kept.
  const later = update(s, obs, T19 + 60000);
  assert.equal(later.subSeen.groups.length, 1);
  // Another account: gone, so the badge is listed again.
  const other = update(later, { ...obs, accountChanged: true }, T19 + 120000);
  assert.equal(other.subSeen, null);
  assert.deepEqual(names(subBadges({ state: other, seen, claimed: [] }, T19 + 120000)), ['GTA Sub 1 Badge', 'GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
  const out = update(later, { error: { kind: 'auth', message: 'Not logged in' } }, T19 + 120000);
  assert.equal(out.subSeen, null);
});

test('a later page answer takes back a done flag it no longer supports (another account)', () => {
  const answer = structuredClone(chests.data.channelDropCampaigns);
  answer[0].rewardGroups.find((g) => g.id === SUB1).self = { status: 'CLAIMED' };
  const first = mergeClaimedGroups([], page(answer, T19), T19);
  assert.equal(first.length, 1);
  const again = mergeClaimedGroups(first, page(chests.data.channelDropCampaigns, T19), T19 + 1000);
  assert.deepEqual(again, []);
});

test('merge: fresh replaces its own, a chest is never replaced by none, ended dropped, bounded, unchanged kept', () => {
  const chestsSeen = mergeSubBadges([], gtaPage(T19).badges, T19);
  // A poll sees no GTAVI sub badge (no pools): the page's stay.
  const afterPoll = mergeSubBadges(chestsSeen, parseSubBadges(cc, T19 + 60000), T19 + 60000);
  assert.equal(afterPoll.filter((b) => b.campaignId === GTA).length, 3);
  // The same again soon after: the stored entries themselves, so nothing is written.
  const same = mergeSubBadges(afterPoll, gtaPage(T19 + 120000).badges, T19 + 120000);
  assert.ok(same.every((b, i) => b === afterPoll[i]));
  // Rewritten after SEEN_AGAIN_MS.
  const old = mergeSubBadges(afterPoll, gtaPage(T19 + SEEN_AGAIN_MS + 60000).badges, T19 + SEEN_AGAIN_MS + 60000);
  assert.equal(old.find((b) => b.id === SUB1).at, T19 + SEEN_AGAIN_MS + 60000);
  // Ended: GTAVI's ends 12-01 07:59.
  assert.deepEqual(mergeSubBadges(afterPoll, [], Date.parse('2026-12-02T00:00:00Z')), []);
  const many = Array.from({ length: MAX_SEEN_SUBS + 10 }, (_, i) => ({ ...chestsSeen[0], id: `g${i}` }));
  assert.equal(mergeSubBadges([], many, T19).length, MAX_SEEN_SUBS);
  for (const bad of [null, 'x', [null, {}, { id: 'x' }]]) assert.deepEqual(mergeSubBadges(bad, [], T19), []);
});

test('a channel\'s own sub badge stored by the first build is not listed and goes at the next write', () => {
  // As found in hovjsyy's storage on 2026-11-29 (a65ef65): a streamer's 2-sub badge, scope channel.
  const old = { id: 'g-nov', campaignId: 'c-nov', campaign: 'Goodbye November 2026', name: 'Goodbye November 2026', art: ['https://static-cdn.jtvnw.net/badges/v1/x/3'], rewardIds: ['r-nov'], subs: 2, endAt: T22 + 86400000, scope: 'channel', at: T22 - 60000 };
  const plush = parseSubBadges(osrs, T22);
  assert.deepEqual(names(subBadges({ state: state(), seen: [old, ...plush], claimed: [] }, T22)), ['RuneScape GnomePlush']);
  assert.deepEqual(mergeSubBadges([old], [], T22), []);
  assert.deepEqual(mergeSubBadges([old], plush, T22).map((b) => b.name), ['RuneScape GnomePlush']);
});

// The sitewide list (ViewerDropsDashboard) with OSRS Hardcore Worlds' two campaigns as hovjsyy's
// stored list had them on 2026-11-29 (IDs, owner Twitch Gaming, box art, end; the sub one 1 sub, the
// watch one 60 min), in the 2026-11-06 capture's shape. The sub drop's ID is the reward group ID
// from the 2026-11-22 capture (highlight-omitted), which is what lets a seen badge fill it in. Riot's
// Worlds sub drop stands for a sub drop from another owner (Pt. 2 ran to 12-01 in that list).
const OSRS_SUB = '1f04121b-9c6b-4ae8-bdd5-9833c96a64ae';
const PLUSH_GROUP = 'cb6a58a2-e350-11f1-90f7-0a58a9feac02';
const BOX = 'https://static-cdn.jtvnw.net/ttv-boxart/459931_IGDB-120x160.jpg';
function sitewide(at = T22) {
  const d = load('dashboard-2026-11-06.json');
  const list = d.data.currentUser.dropCampaigns;
  const osrsCampaign = (id, drop) => ({
    __typename: 'DropCampaign', id, name: 'OSRS Hardcore Worlds', status: 'ACTIVE',
    startAt: '2026-11-18T13:04:32Z', endAt: '2026-11-30T23:59:59.999Z',
    game: { __typename: 'Game', boxArtURL: BOX, displayName: 'Old School RuneScape', id: '459931' },
    owner: { __typename: 'Organization', id: 'tg', name: 'Twitch Gaming' },
    self: { __typename: 'DropCampaignSelfEdge', isAccountConnected: false },
    timeBasedDrops: [{ __typename: 'TimeBasedDrop', requiredTurboSubs: 0, ...drop }],
  });
  list.push(
    osrsCampaign(OSRS_SUB, { id: PLUSH_GROUP, requiredMinutesWatched: 0, requiredSubs: 1 }),
    osrsCampaign('a8ce1281-5c82-4fbe-9a18-3e7d02e1e7b6', { id: '0cc61e0f-e351-11f1-9433-0a58a9feac02', requiredMinutesWatched: 60, requiredSubs: 0 }),
  );
  list.find((c) => c.owner?.name === 'Riot Games').endAt = '2026-12-01T17:59:59.999Z';
  return parseDirectory(d, at);
}

test('global sub badges come from the sitewide list, without opening a channel', () => {
  const directory = sitewide();
  const sub = directory.campaigns.filter((c) => c.id === OSRS_SUB);
  assert.deepEqual(sub.map((c) => c.subDrops), [[{ id: PLUSH_GROUP, subs: 1 }]]);
  assert.equal(directory.campaigns.find((c) => c.id === 'a8ce1281-5c82-4fbe-9a18-3e7d02e1e7b6').subDrops, undefined, 'a watch drop is no sub drop');
  // Only Twitch Gaming's: Riot's sub drop is in the list too, and left out.
  assert.equal(directory.campaigns.some((c) => c.owner === 'Riot Games' && c.subDrops), true);
  assert.deepEqual(globalSubDrops(directory, T22).map((g) => g.key), [`${OSRS_SUB}/${PLUSH_GROUP}`]);
  assert.deepEqual(subBadges({ state: state(), seen: [], claimed: [], directory }, T22), [{
    id: `${OSRS_SUB}/${PLUSH_GROUP}`, name: 'OSRS Hardcore Worlds', art: [BOX], campaign: 'Old School RuneScape', need: 'Subscribe or gift a sub', open: null,
    browse: { label: 'Browse Old School RuneScape', href: 'https://www.twitch.tv/directory/game/Old%20School%20RuneScape' },
    left: '9D', ends: 'ends Nov 30', urgency: 'later',
  }]);
});

test('a global sub badge seen on a channel takes over its sitewide row: one row, with the badge', () => {
  const directory = sitewide();
  const seen = mergeSubBadges([], parseSubBadges(osrs, T22), T22);
  const rows = subBadges({ state: state(), seen, claimed: [], directory }, T22);
  assert.deepEqual(rows.map((r) => [r.name, r.campaign]), [['RuneScape GnomePlush', 'OSRS Hardcore Worlds']]);
  assert.match(rows[0].art[0], /twitch-quests-assets/, 'the badge\'s own art, not the box art');
  // Its category comes from the sitewide list, since a seen badge keeps no game; with no list, no link.
  assert.equal(rows[0].browse.href, 'https://www.twitch.tv/directory/game/Old%20School%20RuneScape');
  assert.equal(subBadges({ state: state(), seen, claimed: [] }, T22)[0].browse, null);
});

test('a global sub badge from the sitewide list is left out when done, earned for now, or ended', () => {
  const directory = sitewide();
  const claimed = [{ campaignId: OSRS_SUB, groupId: PLUSH_GROUP, endAt: Date.parse('2026-11-30T23:59:59.999Z') }];
  assert.deepEqual(subBadges({ state: state(), seen: [], claimed, directory }, T22), []);
  const s = state({ subSeen: { groups: [{ campaignId: OSRS_SUB, id: PLUSH_GROUP, status: 'CLAIMED' }] } });
  assert.deepEqual(subBadges({ state: s, seen: [], claimed: [], directory }, T22), []);
  // A badge seen on a channel and already done does not come back as its campaign.
  const seen = mergeSubBadges([], parseSubBadges(osrs, T22), T22);
  assert.deepEqual(subBadges({ state: state(), seen, claimed, directory }, T22), []);
  const after = Date.parse('2026-12-01T00:00:00Z');
  assert.deepEqual(globalSubDrops(directory, after), []);
  assert.deepEqual(subBadges({ state: state(), seen: [], claimed: [], directory }, after), []);
  for (const bad of [null, 'x', { campaigns: 'x' }, { campaigns: [null, { kind: 'drop', owner: 'Twitch Gaming', id: 'c', name: 'N', endAt: T22 + 1, subDrops: [null, { id: 'd', subs: 0 }, { id: 5, subs: 1 }] }] }]) {
    assert.deepEqual(globalSubDrops(bad, T22), []);
  }
});

// hovjsyy's stored sitewide list on 2026-11-29: the five Twitch Gaming sub campaigns and Riot's, by
// their real names (drop IDs replaced), against the real GlobalBadges answer from the same day.
const globals = load('global-badges-2026-11-29.json');
const listed = (name, game, owner = 'Twitch Gaming') => ({ kind: 'drop', id: `c-${name}`, name, game, owner, art: `https://static-cdn.jtvnw.net/ttv-boxart/${game.length}-120x160.jpg`, endAt: T22 + 86400000, subDrops: [{ id: `d-${name}`, subs: 1 }] });
const live = () => ({ campaigns: [
  listed('Warrior Jar Alexander', 'ELDEN RING'),
  listed('OSRS Hardcore Worlds', 'Old School RuneScape'),
  listed('Horde and Alliance Badges', 'World of Warcraft'),
  listed('DOOM: The Dark Ages Badge', 'DOOM: The Dark Ages'),
  listed('Gallica Badge', 'Metaphor: ReFantazio'),
  listed('Worlds - Sub Drop Pt. 2', 'League of Legends', 'Riot Games'),
] });
const art = (id) => `https://static-cdn.jtvnw.net/badges/v1/${id}/3`;

test('global badges matched by name: four of five live ones; Gnome Plush is out of reach of its campaign name', () => {
  const badges = parseGlobalBadges(globals);
  const matched = matchGlobalBadges(live(), badges);
  assert.deepEqual(matched.campaigns.map((c) => [c.name, c.badge ?? null]), [
    ['Warrior Jar Alexander', { name: 'Warrior Jar Alexander', art: [art('a080167b-6264-404b-b9b1-e5a68348299f')] }],
    ['OSRS Hardcore Worlds', null],
    // Each title is in two sets; the one named after it, not the older `warcraft` one.
    ['Horde and Alliance Badges', { name: 'Horde and Alliance Badges', art: [art('8dfb6f30-1ec1-497a-91e4-028a704b4f57'), art('59d5bb2e-0d62-4116-a6bc-79cd5afe9246')] }],
    ['DOOM: The Dark Ages Badge', { name: 'DOOM: The Dark Ages', art: [art('80e404b7-673b-4ca8-ab69-1779f9685eec')] }],
    ['Gallica Badge', { name: 'Gallica', art: [art('d2adf631-2045-4246-9c34-201487e809ae')] }],
    ['Worlds - Sub Drop Pt. 2', null],
  ]);
  const rows = subBadges({ state: state(), seen: [], claimed: [], directory: matched }, T22);
  const doom = rows.find((r) => r.name === 'DOOM: The Dark Ages');
  assert.deepEqual([doom.campaign, doom.art], ['DOOM: The Dark Ages Badge', [art('80e404b7-673b-4ca8-ab69-1779f9685eec')]]);
  const osrsRow = rows.find((r) => r.name === 'OSRS Hardcore Worlds');
  assert.deepEqual([osrsRow.campaign, osrsRow.art[0]], ['Old School RuneScape', 'https://static-cdn.jtvnw.net/ttv-boxart/20-120x160.jpg'], 'no match: the box art stays');
  assert.equal(rows.find((r) => r.name === 'Horde and Alliance Badges').art.length, 2);
  // No badges read: the list is unchanged.
  for (const none of [null, [], undefined]) assert.deepEqual(matchGlobalBadges(live(), none), live());
  for (const bad of [null, {}, { data: { badges: null } }, { data: { badges: [] }, errors: [{ message: 'x' }] }]) assert.equal(parseGlobalBadges(bad), null);
});

test('global badges are asked signed out, and a failure gives nothing rather than throwing', async () => {
  let sent;
  const ok = await fetchGlobalBadges(async (url, init) => { sent = init; return new Response(JSON.stringify(globals)); });
  assert.equal(ok.length > 0, true);
  assert.equal(Object.keys(sent.headers).some((h) => /authorization/i.test(h)), false, 'no token');
  assert.equal(await fetchGlobalBadges(async () => { throw new TypeError('offline'); }), null);
  assert.equal(await fetchGlobalBadges(async () => new Response('x', { status: 500 })), null);
  assert.equal(await fetchGlobalBadges(async () => new Response(JSON.stringify({ errors: [{ message: 'failed integrity check' }], data: { badges: null } }))), null);
});

test('GlobalBadges: a body that stalls after the headers is null after the timeout, never a hang (review of #22)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = fetchGlobalBadges(async () => ({ ok: true, json: () => new Promise(() => {}) }));
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(10000);
  assert.equal(await pending, null);
});

test('timeLeft: Twitch\'s pill, days rounded up, then hours, then minutes; nothing once ended', () => {
  const end = Date.parse('2026-11-30T23:59:59.999Z'); // GnomePlush's end.
  assert.equal(timeLeft(end, Date.parse('2026-11-29T12:00:00Z')), '2D', 'a day and a half reads 2D');
  assert.equal(timeLeft(end, end - 86400000), '1D');
  assert.equal(timeLeft(end, end - 86400000 + 1), '24H');
  assert.equal(timeLeft(end, end - 5 * 3600000 + 1), '5H');
  assert.equal(timeLeft(end, end - 3600000 + 1), '60M');
  assert.equal(timeLeft(end, end - 1), '1M');
  assert.equal(timeLeft(end, end), '');
  assert.equal(timeLeft(NaN, end), '', 'never "NaND"');
});

test('urgency: the pill\'s colour, red under a day, amber under three, green after (hovjsyy, 2026-11-30)', () => {
  const end = Date.parse('2026-11-30T23:59:59.999Z');
  const day = 86400000;
  assert.equal(urgency(end, end - 1), 'soon');
  assert.equal(urgency(end, end - day + 1), 'soon', 'reads 24H');
  assert.equal(urgency(end, end - day), 'near', 'reads 1D');
  assert.equal(urgency(end, end - 3 * day + 1), 'near', 'reads 3D');
  assert.equal(urgency(end, end - 3 * day), 'later');
  assert.equal(urgency(end, end - 12 * day), 'later');
});

// hovjsyy owns Horde and Alliance (earned 2026-11-06), and the panel still listed them on 2026-11-29:
// the sitewide row has no reward ID for the owned list. Twitch's own Inventory answer names the
// campaign and group of each earned reward, and they are the sitewide sub drop's own.
const earnedCapture = load('earned-rewards-2026-11-29.json');
const HORDE = '3e27da93-de21-4977-91db-e889991c7ff1';
const HORDE_GROUP = 'b205eb5c-d24f-11f1-a440-0a58a9feac02';
const T29 = Date.parse('2026-11-29T18:00:00Z');

test('a global sub badge in Inventory\'s earned rewards is left out (Horde and Alliance, 2026-11-29)', () => {
  const directory = parseDirectory({ data: { currentUser: { dropCampaigns: [structuredClone(earnedCapture.horde)] } } }, T29);
  const obs = { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] };
  const before = update(undefined, obs, T29);
  assert.deepEqual(names(subBadges({ state: before, seen: [], claimed: [], directory }, T29)), ['Horde and Alliance Badges']);

  const { earned } = parseInventory(structuredClone(earnedCapture.inventory));
  assert.ok(earned.some((g) => g.campaignId === HORDE && g.id === HORDE_GROUP));
  assert.equal(earned.length, 3, 'one per group: Horde and Alliance share theirs');
  const s = update(before, { ...obs, subEarned: earned }, T29);
  assert.deepEqual(subBadges({ state: s, seen: [], claimed: [], directory }, T29), []);
  // Not read this poll (field failed or missing): the last list stays.
  const later = update(s, { ...obs, subEarned: null }, T29 + 60000);
  assert.deepEqual(subBadges({ state: later, seen: [], claimed: [], directory }, T29 + 60000), []);
  // Another account, or signed out: forgotten, so it is listed again.
  const other = update(later, { ...obs, accountChanged: true }, T29 + 120000);
  assert.equal(other.subEarned, null);
  assert.deepEqual(names(subBadges({ state: other, seen: [], claimed: [], directory }, T29 + 120000)), ['Horde and Alliance Badges']);
  assert.equal(update(later, { error: { kind: 'auth', message: 'Not logged in' } }, T29 + 120000).subEarned, null);
});

test('earned groups: unknown is never "none", and only CLAIMED or CLAIMABLE counts', () => {
  const inv = () => structuredClone(earnedCapture.inventory.data.currentUser.inventory);
  const edges = inv().earnedDropRewards.edges;
  assert.equal(parseEarnedGroups({}), null, 'missing field');
  assert.equal(parseEarnedGroups({ earnedDropRewards: null }), null, 'Twitch\'s null for a failed field');
  assert.equal(parseEarnedGroups(inv(), [{ message: 'service error', path: ['currentUser', 'inventory', 'earnedDropRewards'] }]), null);
  assert.equal(parseEarnedGroups(inv(), [{ message: 'service error' }]), null, 'an error about nothing named');
  assert.equal(parseEarnedGroups(inv(), [{ message: 'service error', path: ['currentUser', 'inventory', 'gameEventDrops'] }]).length, 3, 'another field\'s error says nothing about this one');
  const status = (s) => parseEarnedGroups({ earnedDropRewards: { edges: [{ node: { ...edges[0].node, status: s } }] } }).length;
  assert.equal(status('CLAIMED'), 1);
  assert.equal(status('CLAIMABLE'), 1);
  assert.equal(status('EXPIRED'), 0);
  assert.equal(status('ABANDONED'), 0);
  assert.equal(status(undefined), 1, 'BadgeCollectionEarnedRewards gives no status: listed is earned');
  assert.equal(parseEarnedGroups({ earnedDropRewards: { edges: [{ node: { campaign: { id: 'c' } } }] } }).length, 0, 'neither group nor reward');
  assert.deepEqual(parseEarnedGroups({ earnedDropRewards: { edges: [null, {}, { node: { status: 'CLAIMED', campaign: { id: 5 }, group: { id: 'g' } } }] } }), []);
  const many = Array.from({ length: MAX_EARNED_GROUPS + 10 }, (_, i) => ({ node: { status: 'CLAIMED', campaign: { id: 'c' }, group: { id: `g${i}` } } }));
  assert.equal(parseEarnedGroups({ earnedDropRewards: { edges: many } }).length, MAX_EARNED_GROUPS);
  // A shape never seen costs the poll nothing: Inventory still parses.
  const odd = structuredClone(earnedCapture.inventory);
  odd.data.currentUser.inventory.earnedDropRewards = { edges: 'x' };
  assert.equal(parseInventory(odd).earned, null);
});

// hovjsyy's extension polls Inventory on its pinned hash (8337eb85), which has no earnedDropRewards
// (2026-11-29: no earned groups stored after a good poll). Twitch's Inventory page also sends
// BadgeCollectionEarnedRewards, which answered with the same list (same HAR).
test('earned rewards are asked on their own when Inventory lacks them, and only when due', async () => {
  const earnedAnswer = structuredClone(earnedCapture.badgeCollection);
  const fake = (answer) => {
    const asked = [];
    const f = async (_url, init) => {
      const ops = JSON.parse(init.body);
      asked.push(...ops.map((o) => o.operationName));
      return new Response(JSON.stringify(ops.map((o) => {
        if (o.operationName === 'Inventory') return { data: { currentUser: { inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } };
        if (o.operationName === 'BadgeCollectionEarnedRewards') return answer;
        throw new Error(o.operationName);
      })));
    };
    return { f, asked };
  };
  const got = fake(earnedAnswer);
  const snap = await fetchSnapshot('tok', [], got.f, {}, { askEarned: true });
  assert.deepEqual(got.asked, ['Inventory', 'BadgeCollectionEarnedRewards']);
  assert.ok(snap.earned.some((g) => g.campaignId === HORDE));
  assert.equal(snap.askedEarned, true, 'sent, so background.js starts its wait');
  // Inventory failing first: never sent, so the wait must not start (review of #22).
  const down = async () => new Response('x', { status: 500 });
  await assert.rejects(fetchSnapshot('tok', [], down, {}, { askEarned: true }));
  const notDue = fake(earnedAnswer);
  assert.equal((await fetchSnapshot('tok', [], notDue.f, {}, {})).earned, null);
  assert.deepEqual(notDue.asked, ['Inventory'], 'not asked when not due');
  assert.equal((await fetchSnapshot('tok', [], fake(earnedAnswer).f, {}, {})).askedEarned, false);
  // Its failures are "not read", never "nothing earned", and never cost the poll.
  const blocked = fake({ errors: [{ message: 'failed integrity check', extensions: { code: 'IntegrityCheckFailed' } }], data: null });
  const b = await fetchSnapshot('tok', [], blocked.f, {}, { askEarned: true });
  assert.equal(b.earned, null);
  assert.deepEqual(b.campaigns, []);
  assert.equal((await fetchSnapshot('tok', [], fake({ data: { currentUser: null } }).f, {}, { askEarned: true })).earned, null);
  // Due only while the sitewide list has a global sub badge, at most every EARNED_EVERY_MS.
  const directory = parseDirectory({ data: { currentUser: { dropCampaigns: [structuredClone(earnedCapture.horde)] } } }, T29);
  assert.equal(earnedDue(directory, null, T29), true);
  assert.equal(earnedDue(directory, T29 - EARNED_EVERY_MS + 1000, T29), false);
  assert.equal(earnedDue(directory, T29 - EARNED_EVERY_MS, T29), true);
  assert.equal(earnedDue(null, null, T29), false);
  // The Badges tab opened: a minute's gap instead (background.js 'earned').
  assert.equal(earnedDue(directory, T29 - EARNED_OPEN_MS, T29, EARNED_OPEN_MS), true);
  assert.equal(earnedDue(directory, T29 - EARNED_OPEN_MS + 1000, T29, EARNED_OPEN_MS), false);
  assert.equal(earnedDue(null, null, T29, EARNED_OPEN_MS), false, 'no global sub badge: nothing to ask for');
  assert.equal(earnedDue(directory, null, Date.parse('2026-12-02T00:00:00Z')), false, 'ended');
});

// After 5f948fe hovjsyy's Brave still listed Horde and Alliance: the ask worked, but its nodes have no
// group and no status (only the campaign and the reward), so every one was skipped and an empty list
// stored. Twitch's Inventory page shows each of them as earned.
test('BadgeCollectionEarnedRewards\' own answer leaves out the global and the seen badges it lists', async () => {
  const answer = structuredClone(earnedCapture.badgeCollection);
  assert.ok(answer.data.currentUser.inventory.earnedDropRewards.edges.every((x) => x.node.status === undefined && x.node.group === undefined), 'the shape captured');
  const f = async (_url, init) => new Response(JSON.stringify(JSON.parse(init.body).map((o) => (o.operationName === 'Inventory'
    ? { data: { currentUser: { inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } } : answer))));
  const snap = await fetchSnapshot('tok', [], f, {}, { askEarned: true });
  assert.equal(snap.earned.length, 4, 'one per reward when no group is given');

  const directory = parseDirectory({ data: { currentUser: { dropCampaigns: [structuredClone(earnedCapture.horde)] } } }, T29);
  const obs = { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] };
  const s = update(update(undefined, obs, T29), { ...obs, subEarned: snap.earned }, T29);
  assert.deepEqual(subBadges({ state: s, seen: [], claimed: [], directory }, T29), [], 'Horde and Alliance: its campaign has one drop');
  // A campaign with more drops than this one: an earned reward there could be another drop's.
  const two = structuredClone(directory);
  two.campaigns.find((c) => c.id === HORDE).drops = 2;
  assert.deepEqual(names(subBadges({ state: s, seen: [], claimed: [], directory: two }, T29)), ['Horde and Alliance Badges']);
  // A badge seen on a channel: its own reward ID is in the list (GnomePlush, OSRS's campaign).
  const gnome = { id: 'cb6a58a2-e350-11f1-90f7-0a58a9feac02', campaignId: '1f04121b-9c6b-4ae8-bdd5-9833c96a64ae', name: 'RuneScape GnomePlush', subs: 1, endAt: T29 + 86400000, rewardIds: ['b497eb8f-e34f-11f1-bff9-0a58a9feac02'] };
  assert.deepEqual(names(subBadges({ state: update(undefined, obs, T29), seen: [gnome], claimed: [], directory: two }, T29)), ['RuneScape GnomePlush', 'Horde and Alliance Badges']);
  assert.deepEqual(names(subBadges({ state: s, seen: [gnome], claimed: [], directory: two }, T29)), ['Horde and Alliance Badges']);
});

test('stored entries of any shape never throw and never show half a row', () => {
  const rows = subBadges({ state: null, seen: [null, 1, {}, { id: 'a', campaignId: 'c', name: 'N', subs: 0, endAt: T22 + 1 }, { id: 'b', campaignId: 'c', name: 'M', subs: 2, endAt: T22 + 1, art: ['javascript:alert(1)', 'https://x/y.png'] }], claimed: 'x' }, T22);
  assert.deepEqual(rows, [{ id: 'c/b', name: 'M', art: ['https://x/y.png'], campaign: '', need: 'Subscribe or gift 2 subs', open: null, browse: null, left: '1M', ends: 'ends in 1m', urgency: 'soon' }]);
});
