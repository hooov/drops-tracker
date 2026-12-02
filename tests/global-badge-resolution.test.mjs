// Global game badge resolution and mixed watch/sub badge accuracy (2026-12-01).
// Real shapes: mixed campaigns like TPM - Winter Drops Fest (Two Point Pet Rock watch + Two Point
// Dino sub) where Twitch's campaign imageURL is the sub badge, and signed-out GameLive +
// ChannelDropsCampaigns resolution on directory Load.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSeenBadges, parseSubBadges, mergeSeenBadges, mergeSubBadges,
  parseGameChannels, resolveGlobalBadgeGames, unresolvedGlobalBadgeCampaigns, PINNED,
} from '../extension/lib/twitch.js';
import { update } from '../extension/lib/tracker.js';
import { unearnedBadges, subBadges } from '../extension/lib/badges.js';

const T0 = Date.parse('2026-12-01T12:00:00Z');
const END = '2026-12-29T14:58:59.999Z';
const DINO_IMG = 'https://static-cdn.jtvnw.net/twitch-quests-assets/CAMPAIGN/dino-campaign.png';
const DINO_REWARD_IMG = 'https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/dino-reward.png';
const ROCK_REWARD_IMG = 'https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/pet-rock-reward.png';
const SANTA_REWARD_IMG = 'https://static-cdn.jtvnw.net/twitch-quests-assets/REWARD/santa-hat-reward.png';

const owning = (...ids) => update(undefined, { campaigns: [], rewards: { ids, complete: true }, session: null, sessions: [], streams: [] }, T0);

const mixedCampaign = (includeSub = true) => ({
  id: 'camp-tpm',
  name: 'TPM - Winter Drops Fest',
  brandName: '',
  imageURL: DINO_IMG,
  detailsURL: null,
  startAt: '2026-12-01T00:00:00Z',
  endAt: END,
  game: { id: '1433665303', displayName: 'Two Point Museum' },
  rewardGroups: [
    ...(includeSub ? [{
      id: 'grp-dino',
      name: '',
      progressCriteria: {
        requirementType: 'SUB',
        requirements: { subs: 1, minutesWatched: null },
        repeatableConfig: null,
        categories: [{ id: '1433665303', displayName: 'Two Point Museum' }],
        channels: null,
      },
      rewards: [{ id: 'rew-dino', name: 'Two Point Dino', distributionType: 'BADGE', thumbnailURL: DINO_REWARD_IMG }],
    }] : []),
    {
      id: 'grp-rock',
      name: '',
      progressCriteria: {
        requirementType: 'WATCH',
        requirements: { subs: null, minutesWatched: 30 },
        repeatableConfig: null,
        categories: [{ id: '1433665303', displayName: 'Two Point Museum' }],
        channels: null,
      },
      rewards: [{ id: 'rew-rock', name: 'Two Point Pet Rock', distributionType: 'BADGE', thumbnailURL: ROCK_REWARD_IMG }],
    },
  ],
});

const watchOnlyCampaign = () => ({
  id: 'camp-osrs',
  name: 'OSRS Nostalgia Campaign',
  brandName: '',
  imageURL: 'https://static-cdn.jtvnw.net/twitch-quests-assets/CAMPAIGN/osrs.png',
  detailsURL: null,
  startAt: '2026-12-01T00:00:00Z',
  endAt: END,
  game: { id: '459931', displayName: 'Old School RuneScape' },
  rewardGroups: [{
    id: 'grp-santa',
    name: '',
    progressCriteria: {
      requirementType: 'WATCH',
      requirements: { subs: null, minutesWatched: 60 },
      repeatableConfig: null,
      categories: [{ id: '459931', displayName: 'Old School RuneScape' }],
      channels: null,
    },
    rewards: [{ id: 'rew-santa', name: 'RuneScape Santa Hat', distributionType: 'BADGE', thumbnailURL: SANTA_REWARD_IMG }],
  }],
});

test('mixed watch+sub campaign shows each badge with its own name and art, not the campaign image on the watch badge', () => {
  const answer = { data: { channelDropCampaigns: [mixedCampaign(true)] } };
  const seen = mergeSeenBadges([], parseSeenBadges(answer, '1433665303', T0), T0);
  const subs = mergeSubBadges([], parseSubBadges(answer, T0), T0);
  const [watchRow] = unearnedBadges({ state: owning(), seen, directory: null, claimed: [] }, T0);
  const [subRow] = subBadges({ state: owning(), seen: subs, claimed: [], directory: null }, T0);

  assert.equal(watchRow.name, 'Two Point Pet Rock');
  assert.equal(watchRow.campaign, 'TPM - Winter Drops Fest');
  assert.equal(watchRow.art, ROCK_REWARD_IMG, 'watch badge uses its own reward art, not the Dino campaign image');
  assert.equal(watchRow.badgeArt, true);
  assert.equal(watchRow.watch, 'Watch 30m');
  assert.equal(watchRow.left, '29D');
  assert.equal(watchRow.urgency, 'later');

  // Urgency shifts under 3 days (near) and under 1 day (soon).
  const nearAt = Date.parse(END) - 2 * 86400000;
  const soonAt = Date.parse(END) - 5 * 3600000;
  const nearRow = unearnedBadges({ state: owning(), seen, directory: null, claimed: [] }, nearAt)[0];
  const soonRow = unearnedBadges({ state: owning(), seen, directory: null, claimed: [] }, soonAt)[0];
  assert.deepEqual([nearRow.left, nearRow.urgency], ['2D', 'near']);
  assert.deepEqual([soonRow.left, soonRow.urgency], ['5H', 'soon']);

  assert.equal(subRow.name, 'Two Point Dino');
  assert.equal(subRow.campaign, 'TPM - Winter Drops Fest');
  assert.deepEqual(subRow.art, [DINO_REWARD_IMG]);
  assert.equal(subRow.need, 'Subscribe or gift a sub');
});

test('unresolved Twitch Gaming watch/mixed campaigns from directory surface in unearnedBadges with Browse link', () => {
  const directory = {
    at: T0,
    triedAt: T0,
    error: null,
    campaigns: [
      {
        kind: 'drop', id: 'camp-osrs', name: 'OSRS Nostalgia Campaign', game: 'Old School RuneScape',
        owner: 'Twitch Gaming', art: 'https://static-cdn.jtvnw.net/ttv-boxart/459931-120x160.jpg',
        startAt: T0 - 1000, endAt: Date.parse(END), drops: 1, minutes: 60, subs: false,
      },
      {
        kind: 'drop', id: 'camp-tpm', name: 'TPM - Winter Drops Fest', game: 'Two Point Museum',
        owner: 'Twitch Gaming', art: 'https://static-cdn.jtvnw.net/ttv-boxart/1433665303-120x160.jpg',
        startAt: T0 - 1000, endAt: Date.parse(END), drops: 2, minutes: 30, subs: true,
        subDrops: [{ id: 'grp-dino', subs: 1 }],
      },
      {
        kind: 'drop', id: 'camp-other', name: 'Regular In-Game Drop', game: 'Other Game',
        owner: 'Some Studio', art: null, startAt: T0 - 1000, endAt: Date.parse(END), drops: 1, minutes: 60, subs: false,
      },
    ],
  };
  const rows = unearnedBadges({ state: owning(), seen: [], directory, claimed: [] }, T0);
  assert.deepEqual(rows.map((r) => [r.name, r.campaign, r.kind, r.watch, r.more, r.link?.label]), [
    ['OSRS Nostalgia Campaign', 'Old School RuneScape', 'unseen', 'Watch 1h', false, 'Browse Old School RuneScape'],
    ['TPM - Winter Drops Fest', 'Two Point Museum', 'unseen', 'Watch 30m', true, 'Browse Two Point Museum'],
  ]);
  // Once resolved and already owned, the directory fallback row disappears too.
  const seen = mergeSeenBadges([], parseSeenBadges({ data: { channelDropCampaigns: [watchOnlyCampaign()] } }, '459931', T0), T0);
  const after = unearnedBadges({ state: owning('rew-santa'), seen, directory, claimed: [] }, T0);
  assert.deepEqual(after.map((r) => r.id), ['camp-tpm']);
});

test('parseGameChannels prefers Partners/Affiliates over non-monetized channels and caps at 2', () => {
  const ans = {
    data: {
      game: {
        id: '1433665303',
        streams: {
          edges: [
            { node: { broadcaster: { id: 'non1', roles: { isPartner: false, isAffiliate: false } } } },
            { node: { broadcaster: { id: 'aff1', roles: { isPartner: false, isAffiliate: true } } } },
            { node: { broadcaster: { id: 'aff1', roles: { isPartner: false, isAffiliate: true } } } },
            { node: { broadcaster: { id: 'part1', roles: { isPartner: true, isAffiliate: false } } } },
            { node: { broadcaster: { id: 'part2', roles: { isPartner: true, isAffiliate: false } } } },
          ],
        },
      },
    },
  };
  assert.deepEqual(parseGameChannels(ans), { gameId: '1433665303', channelIds: ['aff1', 'part1'] });
  // Falls back to non-monetized when no partner/affiliate is live.
  const onlyNon = { data: { game: { id: '1', streams: { edges: [{ node: { broadcaster: { id: 'n1', roles: { isPartner: false, isAffiliate: false } } } }] } } } };
  assert.deepEqual(parseGameChannels(onlyNon), { gameId: '1', channelIds: ['n1'] });
  for (const bad of [null, {}, { data: { game: null } }, { data: { game: { id: '1', streams: { edges: [] } } } }, { data: { game: { id: '1' } }, errors: [{ message: 'x' }] }]) {
    assert.equal(parseGameChannels(bad), null);
  }
});

test('resolveGlobalBadgeGames runs signed out, resolves watch + sub badges, ignores unrelated campaigns, and retries stale hashes', async () => {
  const directory = {
    campaigns: [
      { kind: 'drop', id: 'camp-tpm', name: 'TPM - Winter Drops Fest', game: 'Two Point Museum', owner: 'Twitch Gaming', minutes: 30, subs: true, subDrops: [{ id: 'grp-dino', subs: 1 }], endAt: Date.parse(END) },
      { kind: 'drop', id: 'camp-osrs', name: 'OSRS Nostalgia Campaign', game: 'Old School RuneScape', owner: 'Twitch Gaming', minutes: 60, subs: false, endAt: Date.parse(END) },
      { kind: 'drop', id: 'camp-riot', name: 'LoL Sub Drop', game: 'League of Legends', owner: 'Riot Games', minutes: 0, subs: true, subDrops: [{ id: 'd1', subs: 1 }], endAt: Date.parse(END) },
    ],
  };
  const calls = [];
  const staleHash = 'a'.repeat(64);
  const fetchImpl = async (_url, init) => {
    assert.equal(Object.keys(init.headers).some((h) => /authorization/i.test(h)), false, 'must stay signed out');
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body[0]?.query?.includes('GameLive')) {
      assert.deepEqual(body.map((b) => b.variables.name), ['Two Point Museum', 'Old School RuneScape'], 'non-Twitch Gaming skipped');
      return new Response(JSON.stringify([
        { data: { game: { id: '1433665303', streams: { edges: [
          { node: { broadcaster: { id: 'tpm-non', roles: { isPartner: false, isAffiliate: false } } } },
          { node: { broadcaster: { id: 'tpm-aff', roles: { isPartner: false, isAffiliate: true } } } },
        ] } } } },
        { data: { game: { id: '459931', streams: { edges: [
          { node: { broadcaster: { id: 'osrs-part', roles: { isPartner: true, isAffiliate: false } } } },
        ] } } } },
      ]));
    }
    const hash = body[0]?.extensions?.persistedQuery?.sha256Hash;
    if (hash === staleHash) {
      return new Response(JSON.stringify(body.map(() => ({ errors: [{ message: 'PersistedQueryNotFound' }] }))));
    }
    assert.equal(hash, PINNED.ChannelDropsCampaigns[0]);
    return new Response(JSON.stringify(body.map((op) => {
      const ch = op.variables.channelID;
      if (ch === 'tpm-aff') {
        return { data: { channelDropCampaigns: [
          mixedCampaign(true),
          { ...watchOnlyCampaign(), id: 'unrelated-camp', name: 'Unrelated' },
          { ...mixedCampaign(true), id: 'creator-camp', brandName: 'CREATOR_LED_BADGE_CAMPAIGN' },
        ] } };
      }
      if (ch === 'tpm-non') return { data: { channelDropCampaigns: [mixedCampaign(false)] } };
      return { data: { channelDropCampaigns: [watchOnlyCampaign()] } };
    })));
  };

  const out = await resolveGlobalBadgeGames(directory, fetchImpl, { working: { ChannelDropsCampaigns: staleHash } }, T0);
  assert.equal(calls.length, 3, '1 GameLive + 1 stale retry + 1 pinned ChannelDropsCampaigns');
  assert.deepEqual(out.seenBadges.map((b) => [b.id, b.more, b.groups[0].rewards[0].art]), [
    ['camp-tpm', true, ROCK_REWARD_IMG],
    ['camp-osrs', false, SANTA_REWARD_IMG],
  ]);
  assert.deepEqual(out.seenSubBadges.map((s) => [s.campaignId, s.name, s.art[0]]), [
    ['camp-tpm', 'Two Point Dino', DINO_REWARD_IMG],
  ]);
  // Failure returns empty without throwing; no targets sends zero requests.
  assert.deepEqual(await resolveGlobalBadgeGames(directory, async () => { throw new TypeError('offline'); }, {}, T0), { seenBadges: [], seenSubBadges: [] });
  let asked = 0;
  assert.deepEqual(await resolveGlobalBadgeGames({ campaigns: [directory.campaigns[2]] }, async () => { asked++; return new Response('[]'); }, {}, T0), { seenBadges: [], seenSubBadges: [] });
  assert.equal(asked, 0);
});

test('unresolvedGlobalBadgeCampaigns picks only active Twitch Gaming campaigns missing from seenBadges or seenSubBadges', () => {
  const directory = {
    campaigns: [
      { kind: 'drop', id: 'camp-tpm', name: 'TPM - Winter Drops Fest', game: 'Two Point Museum', owner: 'Twitch Gaming', minutes: 30, subs: true, subDrops: [{ id: 'grp-dino', subs: 1 }], startAt: T0 - 1000, endAt: Date.parse(END) },
      { kind: 'drop', id: 'camp-osrs', name: 'OSRS Nostalgia Campaign', game: 'Old School RuneScape', owner: 'Twitch Gaming', minutes: 60, subs: false, startAt: T0 - 1000, endAt: Date.parse(END) },
      { kind: 'drop', id: 'camp-ended', name: 'Old', game: 'Old Game', owner: 'Twitch Gaming', minutes: 60, subs: false, startAt: T0 - 2000, endAt: T0 - 1 },
      { kind: 'drop', id: 'camp-future', name: 'Future', game: 'Future Game', owner: 'Twitch Gaming', minutes: 60, subs: false, startAt: T0 + 1000, endAt: Date.parse(END) },
      { kind: 'drop', id: 'camp-other', name: 'Studio Drop', game: 'Other', owner: 'Other Studio', minutes: 60, subs: false, startAt: T0 - 1000, endAt: Date.parse(END) },
    ],
  };
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(directory, [], [], T0).campaigns.map((c) => c.id), ['camp-tpm', 'camp-osrs']);
  // Watch resolved for TPM, but its sub drop still missing -> TPM stays unresolved.
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(directory, [{ id: 'camp-tpm' }, { id: 'camp-osrs' }], [], T0).campaigns.map((c) => c.id), ['camp-tpm']);
  // Both watch and sub resolved -> nothing left to fetch.
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(directory, [{ id: 'camp-tpm' }, { id: 'camp-osrs' }], [{ campaignId: 'camp-tpm', id: 'grp-dino' }], T0).campaigns, []);
  for (const bad of [null, {}, { campaigns: 'x' }]) {
    assert.deepEqual(unresolvedGlobalBadgeCampaigns(bad, null, null, T0), { campaigns: [] });
  }
});
