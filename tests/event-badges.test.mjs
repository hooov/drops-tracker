import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseGlobalBadges, matchGlobalBadges, parseSeenBadges } from '../extension/lib/twitch.js';
import { update } from '../extension/lib/tracker.js';
import { unearnedBadges } from '../extension/lib/badges.js';

// NOTE: real signed-out answers of 2026-12-10, no token (the fixture says what each one is). seen 2026-12-10
const fx = JSON.parse(readFileSync(new URL('./fixtures/event-badges-2026-12-10.json', import.meta.url)));
const NOW = Date.parse('2026-12-10T12:00:00Z');
const state = () => update(undefined, { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] }, NOW);
const listed = (name, game, minutes, end, over = {}) => ({
  kind: 'drop', id: `id-${name}`, name, game, owner: 'Twitch Gaming', art: 'https://static-cdn.jtvnw.net/ttv-boxart/1-120x160.jpg',
  startAt: Date.parse('2026-12-02T00:00:00Z'), endAt: Date.parse(end), minutes, subs: false, ...over,
});
const directory = () => ({ campaigns: [
  listed('The Game Awards 2026', 'The Game Awards', 30, '2026-12-12T07:59:59Z'),
  listed('Clixmas', 'Special Events', 180, '2026-12-13T23:29:00Z'),
] });
const rows = (dir) => unearnedBadges({ state: state(), seen: [], directory: dir, claimed: [] }, NOW);

test('why Clixmas and the Game Awards were never resolved: the category lookup cannot reach them', () => {
  assert.equal(fx.clixChannel.data.channelDropCampaigns, null);
  const reward = fx.gameAwardsChannel.data.channelDropCampaigns[0].rewardGroups[0].rewards[0];
  assert.equal(reward.distributionType, 'EMOTE');
  assert.deepEqual(parseSeenBadges(fx.gameAwardsChannel, '1879354110', NOW), []);
});

test('Clixmas shows its own badge from GlobalBadges; the Game Awards, with no badge of that name, keeps the category picture', () => {
  const matched = matchGlobalBadges(directory(), parseGlobalBadges(fx.globalBadges));
  const [tga, clix] = ['The Game Awards 2026', 'Clixmas'].map((n) => rows(matched).find((r) => r.name === n));
  assert.equal(clix.art, 'https://static-cdn.jtvnw.net/badges/v1/0ae5be58-e857-48be-bcba-79237374eee1/3');
  assert.equal(clix.badgeArt, true);
  assert.equal(clix.campaign, 'Special Events');
  assert.equal(clix.watch, 'Watch 3h');
  assert.equal(clix.status, '');
  assert.equal(tga.art, 'https://static-cdn.jtvnw.net/ttv-boxart/1-120x160.jpg');
  assert.equal(tga.badgeArt, false);
  assert.equal(tga.status, 'Open a channel in it to see its badges');
});

test('a title shared by several different badges is not guessed', () => {
  const shared = parseGlobalBadges({ data: { badges: [1, 2, 3].map((n) => ({ setID: `duelyst_${n}`, version: '1', title: 'Duelyst', imageURL: `https://static-cdn.jtvnw.net/badges/v1/d${n}/3` })) } });
  const matched = matchGlobalBadges({ campaigns: [listed('Duelyst', 'Duelyst', 60, '2026-12-13T23:29:00Z')] }, shared);
  assert.equal(matched.campaigns[0].badge, undefined);
});

test('no guessing: only an exact name, never another year, a trimmed name, another owner or a campaign that also asks for subs', () => {
  const dir = { campaigns: [
    listed('The Game Awards 2024', 'The Game Awards', 30, '2026-12-12T07:59:59Z'),
    listed('Santa Clix Badge', 'Special Events', 0, '2026-12-13T23:29:00Z', { subDrops: [{ id: 'd', subs: 3 }] }),
    listed('Clixmas', 'Special Events', 180, '2026-12-13T23:29:00Z', { subDrops: [{ id: 'e', subs: 1 }] }),
    listed('Clixmas', 'Special Events', 180, '2026-12-13T23:29:00Z', { owner: 'Someone Else', id: 'x' }),
  ] };
  const matched = matchGlobalBadges(dir, parseGlobalBadges(fx.globalBadges));
  assert.deepEqual(matched.campaigns.map((c) => c.badge?.name ?? null), [null, 'Santa Clix', 'Clixmas', null]);
  for (const r of rows(matched).filter((x) => x.kind === 'unseen')) assert.equal(r.badgeArt, false, r.name);
});
