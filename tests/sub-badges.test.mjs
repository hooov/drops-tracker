// The Sub badges list in the Badges tab: badges that need bought or gifted subs, listed only, earned
// ones left out. Built from captured answers through the real parsers.
// gta-sub-chests-2026-11-22.json: GTAVI's channelDropCampaigns read with its chests' pools (probed
// by badge-farmer, 2026-11-22), the shape DropChannelCampaignsProgress selects (facts doc).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  parseSubBadges, parsePageSubBadges, mergeSubBadges, parseSubProgress, mergeClaimedGroups, MAX_SEEN_SUBS, SEEN_AGAIN_MS,
} from '../extension/lib/twitch.js';
import { update } from '../extension/lib/tracker.js';
import { subBadges, subNeed } from '../extension/lib/badges.js';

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

test('a channel\'s own sub badge, from ChannelDropsCampaigns: its BADGE, its sub count, scope channel', () => {
  const found = parseSubBadges(cc, T19);
  const fox = found.find((b) => b.campaignId === FOX);
  assert.equal(fox.name, 'Foxtrot Sub Badge');
  assert.equal(fox.subs, 1);
  assert.equal(fox.scope, 'channel');
  assert.deepEqual(fox.rewardIds, ['afe7874f-e437-11f1-8716-0a58a9feac02']);
  assert.deepEqual(fox.art, ['https://static-cdn.jtvnw.net/badges/v1/00000000-0000-4000-8000-000000000002/3']);
  assert.equal(JSON.stringify(found).includes('20000010'), false, 'no channel is kept');
  // GTAVI's chests come without their pool here, so an emote chest cannot be told from a badge one.
  assert.equal(found.some((b) => b.campaignId === GTA), false);
  assert.equal(found.length, 1);
});

test('a sitewide game sub badge (BADGE) is kept as sitewide', () => {
  const [plush] = parseSubBadges(osrs, T22);
  assert.equal(plush.name, 'RuneScape GnomePlush');
  assert.equal(plush.scope, 'sitewide');
  assert.equal(plush.subs, 1);
});

test('the channel page\'s answer has the pools: GTAVI\'s three sub badge chests, not its emote chests', () => {
  const { badges } = gtaPage();
  assert.deepEqual(badges.map((b) => [b.id, b.name, b.subs, b.scope]), [
    [SUB1, 'GTA Sub 1 Badge', 1, 'sitewide'],
    [SUB2, 'GTA Sub 2 Badge', 2, 'sitewide'],
    [SUB3, 'GTA Sub 3 Badge', 3, 'sitewide'],
  ]);
  assert.deepEqual(badges[0].rewardIds, [], 'a chest is in no owned list');
});

test('ended, watch groups, no sub count, unreadable, and errors add nothing', () => {
  assert.deepEqual(parseSubBadges(cc, Date.parse('2026-12-02T00:00:00Z')), []);
  assert.deepEqual(parseSubBadges({ ...structuredClone(cc), errors: [{ message: 'x' }] }, T19), []);
  for (const bad of [null, {}, { data: {} }, { data: { channelDropCampaigns: null } }]) assert.deepEqual(parseSubBadges(bad, T19), []);
  const noCount = structuredClone(cc);
  for (const c of noCount.data.channelDropCampaigns) for (const g of c.rewardGroups) if (g.progressCriteria.requirements) g.progressCriteria.requirements.subs = null;
  assert.deepEqual(parseSubBadges(noCount, T19), []);
  assert.equal(parsePageSubBadges({ data: {} }, T22), null);
  assert.equal(parsePageSubBadges({ data: { channelDropCampaignsProgress: [] }, errors: [{ message: 'x' }] }, T22), null);
});

test('subNeed: "a sub" for one, a count otherwise', () => {
  assert.equal(subNeed(1), 'Subscribe or gift a sub');
  assert.equal(subNeed(3), 'Subscribe or gift 3 subs');
});

test('listed: channel badges first, then fewest subs; no progress, and Open only with a live channel running it', () => {
  const seen = mergeSubBadges([], [...gtaPage(T19).badges, ...parseSubBadges(cc, T19)], T19);
  const s = state({
    streams: [
      { login: 'alphatv', displayName: 'AlphaTV', channelState: 'eligible', campaignIds: [GTA], badges: [] },
      { login: 'bravo', displayName: 'Bravo', channelState: 'offline', campaignIds: [], badges: [{ id: FOX }] },
    ],
  });
  const rows = subBadges({ state: s, seen, claimed: [] }, T19);
  assert.deepEqual(names(rows), ['Foxtrot Sub Badge', 'GTA Sub 1 Badge', 'GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
  assert.deepEqual(rows.map((r) => r.scope), ['Channel', 'Sitewide', 'Sitewide', 'Sitewide']);
  assert.deepEqual(rows.map((r) => r.need), ['Subscribe or gift a sub', 'Subscribe or gift a sub', 'Subscribe or gift 2 subs', 'Subscribe or gift 3 subs']);
  assert.equal(rows[1].campaign, 'GTAVI Launch Celebration');
  assert.equal(rows[0].open, null, 'its channel is offline');
  assert.deepEqual(rows[1].open, { name: 'AlphaTV', href: 'https://www.twitch.tv/alphatv' });
  assert.equal(JSON.stringify(rows).match(/of \d|progress|minutes/), null, 'no progress shown');
  // A channel's own badge on its live channel gets the link too.
  s.streams[1].channelState = 'eligible';
  assert.deepEqual(subBadges({ state: s, seen, claimed: [] }, T19)[0].open, { name: 'Bravo', href: 'https://www.twitch.tv/bravo' });
  // A login that is not one is never put in a link.
  s.streams[1].login = 'x/../evil';
  assert.equal(subBadges({ state: s, seen, claimed: [] }, T19)[0].open, null);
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
  const seen = mergeSubBadges([], [...parsed.badges, ...parseSubBadges(cc, at)], at);
  assert.deepEqual(names(subBadges({ state: state(), seen, claimed }, at)), ['Foxtrot Sub Badge', 'GTA Sub 3 Badge']);
  // Earned for today comes back once that time has passed.
  assert.deepEqual(names(subBadges({ state: state(), seen, claimed }, at + 3600001)), ['Foxtrot Sub Badge', 'GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
  // Owned: the BADGE is in the owned list.
  const owns = state({ rewards: { ids: ['afe7874f-e437-11f1-8716-0a58a9feac02'], wholeAt: at } });
  assert.deepEqual(names(subBadges({ state: owns, seen, claimed }, at)), ['GTA Sub 3 Badge']);
  // Not in a whole owned list is not proof of anything for a sub badge: it stays.
  assert.equal(names(subBadges({ state: state({ rewards: { ids: [], wholeAt: at } }), seen, claimed }, at)).includes('Foxtrot Sub Badge'), true);
  // Ended: Foxtrot's campaign ends 11-19 23:00.
  assert.deepEqual(names(subBadges({ state: state(), seen, claimed }, Date.parse('2026-11-20T00:00:00Z'))), ['GTA Sub 2 Badge', 'GTA Sub 3 Badge']);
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
  // Foxtrot's ends 11-19 23:00.
  assert.equal(mergeSubBadges(afterPoll, [], Date.parse('2026-11-20T00:00:00Z')).some((b) => b.campaignId === FOX), false);
  const many = Array.from({ length: MAX_SEEN_SUBS + 10 }, (_, i) => ({ ...chestsSeen[0], id: `g${i}` }));
  assert.equal(mergeSubBadges([], many, T19).length, MAX_SEEN_SUBS);
  for (const bad of [null, 'x', [null, {}, { id: 'x' }]]) assert.deepEqual(mergeSubBadges(bad, [], T19), []);
});

test('stored entries of any shape never throw and never show half a row', () => {
  const rows = subBadges({ state: null, seen: [null, 1, {}, { id: 'a', campaignId: 'c', name: 'N', subs: 0, endAt: T22 + 1 }, { id: 'b', campaignId: 'c', name: 'M', subs: 2, endAt: T22 + 1, art: ['javascript:alert(1)', 'https://x/y.png'] }], claimed: 'x' }, T22);
  assert.deepEqual(rows, [{ id: 'c/b', name: 'M', art: ['https://x/y.png'], scope: 'Sitewide', campaign: '', need: 'Subscribe or gift 2 subs', open: null }]);
});
