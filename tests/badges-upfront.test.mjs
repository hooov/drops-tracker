import test from 'node:test';
import assert from 'node:assert/strict';
import { unearnedBadges } from '../extension/lib/badges.js';
import {
  MAX_BATCH, carryNoBadge, matchGlobalBadges, parseGlobalBadges, parseSeenBadges, resolveGlobalBadgeGames, settleNoBadge, unresolvedGlobalBadgeCampaigns,
} from '../extension/lib/twitch.js';

const NOW = Date.parse('2026-12-11T17:00:00Z');
const END = '2026-12-31T07:58:59.999Z';
const drop = (id, game, over = {}) => ({ kind: 'drop', id, name: `${id} name`, game, owner: 'Twitch Gaming', art: null, startAt: NOW - 1000, endAt: Date.parse(END), drops: 1, minutes: 30, subs: false, ...over });
const reward = (id, over = {}) => ({ kind: 'reward', id, name: 'Pokémon Holiday Collection', game: '', owner: 'Pokemon', art: null, startAt: NOW - 1000, endAt: Date.parse(END), minutes: 20, sitewide: true, rewards: ['Empoleon'], linkUrl: 'https://help.twitch.tv/x', ...over });
const group = (id, name, type = 'BADGE') => ({
  id,
  rewards: [{ id: `r-${id}`, name, distributionType: type, thumbnailURL: `https://example.com/${id}.png` }],
  progressCriteria: { requirementType: 'WATCH', requirements: { minutesWatched: 30, subs: 0 }, repeatableConfig: null, categories: [], channels: [] },
});
const campaign = (id, groups, game = { id: 'g' }) => ({ id, name: `${id} name`, endAt: END, startAt: null, brandName: '', game, rewardGroups: groups });

// NOTE: Twitch refuses a batch over 35 whole, and a channel with Drops off answers null; seen 2026-12-11
function twitch(carries, { channels = 10, failBatch = () => false } = {}) {
  const sizes = [];
  const fetchImpl = async (_url, init) => {
    const ops = JSON.parse(init.body);
    assert.equal(init.headers.Authorization, undefined, 'signed out');
    sizes.push(ops.length);
    if (ops.length > 35) return new Response(JSON.stringify({ errors: [{ message: 'Invalid GraphQL request', extensions: { code: 'BATCH_LIMIT_EXCEEDED' } }] }));
    if (failBatch(sizes.length)) return new Response('', { status: 503 });
    return new Response(JSON.stringify(ops.map((o) => (o.query
      ? { data: { game: { id: `id-${o.variables.name}`, drops: { edges: Array.from({ length: channels }, (_, i) => ({ node: { broadcaster: { id: `${o.variables.name}#${i}`, roles: { isPartner: true } } } })) }, streams: { edges: [] } } } }
      : { data: { channelDropCampaigns: carries(o.variables.channelID) } }))));
  };
  return { fetchImpl, sizes };
}
const rowsOf = (directory, seen = []) => unearnedBadges({ state: null, seen, directory, claimed: [] }, NOW);
const thirty = Array.from({ length: 30 }, (_, i) => drop(`c${i}`, `Game ${i}`));
const ownBadge = (channel) => { const i = channel.match(/Game (\d+)#/)[1]; return [campaign(`c${i}`, [group(`g${i}`, `Badge ${i}`)])]; };

test('a list of more games than one batch holds still fills every badge in', async () => {
  const net = twitch(ownBadge);
  const out = await resolveGlobalBadgeGames({ campaigns: thirty }, net.fetchImpl, {}, NOW);
  assert.ok(net.sizes.every((n) => n <= MAX_BATCH), `batches ${net.sizes}`);
  assert.equal(out.seenBadges.length, 30);
  assert.deepEqual(rowsOf({ campaigns: thirty }, out.seenBadges).map((r) => r.name).sort(), thirty.map((_, i) => `Badge ${i}`).sort());
});

test('one refused batch does not lose the badges of the others', async () => {
  const out = await resolveGlobalBadgeGames({ campaigns: thirty }, twitch(ownBadge, { failBatch: (n) => n === 2 }).fetchImpl, {}, NOW);
  assert.ok(out.seenBadges.length >= 12, String(out.seenBadges.length));
});

test('a campaign only a later channel lists is still found', async () => {
  const net = twitch((channel) => (channel.endsWith('#6') ? [campaign('late', [group('g', 'Late Badge')])] : []));
  const out = await resolveGlobalBadgeGames({ campaigns: [drop('late', 'G')] }, net.fetchImpl, {}, NOW);
  assert.deepEqual(out.seenBadges.map((b) => b.id), ['late']);
  assert.deepEqual(out.limited, []);
});

test('limited is said only when enough channels were read, and clears once a channel lists it', async () => {
  const dir = { campaigns: [drop('dnd', 'D')] };
  const none = await resolveGlobalBadgeGames(dir, twitch(() => []).fetchImpl, {}, NOW);
  assert.deepEqual(none.limited, ['dnd']);
  assert.deepEqual((await resolveGlobalBadgeGames(dir, twitch(() => [], { channels: 4 }).fetchImpl, {}, NOW)).limited, [], 'four channels are too few');
  assert.deepEqual((await resolveGlobalBadgeGames(dir, twitch(() => null).fetchImpl, {}, NOW)).limited, [], 'Drops off says nothing');
  const marked = settleNoBadge(dir.campaigns, none);
  assert.equal(marked[0].limited, true);
  assert.equal(carryNoBadge(marked, dir.campaigns)[0].limited, true, 'kept over a Load');
  const [row] = rowsOf({ campaigns: marked });
  assert.equal(row.status, 'Only counts on certain channels');
  assert.equal(row.link, null, 'no link to a category where watching earns nothing');
  const listed = await resolveGlobalBadgeGames(dir, twitch(() => [campaign('dnd', [group('g', 'X')])]).fetchImpl, {}, NOW);
  assert.equal('limited' in settleNoBadge(marked, listed)[0], false);
});

test('a sitewide campaign is looked up without a channel open', async () => {
  const directory = { campaigns: [reward('poke')] };
  const slice = unresolvedGlobalBadgeCampaigns(directory, [], [], NOW);
  assert.deepEqual(slice.campaigns.map((c) => c.id), ['poke']);
  const out = await resolveGlobalBadgeGames(slice, twitch(() => [campaign('poke', [group('g', 'Poké Ball', 'POOL')], null)]).fetchImpl, {}, NOW);
  assert.deepEqual(rowsOf(directory, out.seenBadges).map((r) => [r.name, r.status]), [['Poké Ball', 'Cannot tell if earned']]);
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(directory, out.seenBadges, [], NOW).campaigns, [], 'not asked again');
});

// NOTE: titles and descriptions as Twitch's GlobalBadges gave them; seen 2026-12-11
const badges = parseGlobalBadges({ data: { badges: [
  ['Clixmas', 'clixmas', 'This badge was earned by watching Clix during Clixmas!'],
  ['Santa Clix', 'santa-clix', "This badge was earned by gifting 3 subs in Clix's channel during Clixmas."],
  ['D&D Red Dragon', 'dnd-red-dragon', "This badge was earned by watching 30 minutes on the /dnd channel during D&D Dungeon Masters: Heroes of Baldur's Gate!"],
  ['Brysko', 'brysko', 'This badge was earned by subscribing or gifting a sub to a Warframe streamer during the launch of Warframe: Tau.'],
  ['Empoleon', 'empoleon', 'This badge was earned by evolving a badge from the 2026 Twitch Winter Drops Fest Pokémon Chat Badge Campaign.'],
].map(([title, setID, description]) => ({ id: setID, setID, version: '1', title, description, imageURL: `https://example.com/${setID}.png` })) } });

test("Twitch's own description names the badge, and the one channel it counts on", () => {
  const directory = matchGlobalBadges({ campaigns: [
    drop('red', 'Dungeons & Dragons', { name: 'D&D Red Dragon Badge', limited: true }),
    drop('clix', 'Special Events', { name: 'Clixmas', minutes: 180, subs: true, subDrops: [{ id: 's', subs: 3 }], limited: true }),
    drop('brysko', 'Warframe', { name: 'Brysko Badge' }),
    reward('poke'),
  ] }, badges);
  const rows = new Map(rowsOf(directory).map((r) => [r.id, r]));
  assert.deepEqual([rows.get('red').name, rows.get('red').badgeArt, rows.get('red').status, rows.get('red').link], [
    'D&D Red Dragon', true, "Only counts on dnd's channel", { label: 'Open dnd', href: 'https://www.twitch.tv/dnd' },
  ]);
  assert.deepEqual([rows.get('clix').name, rows.get('clix').art, rows.get('clix').status], [
    'Clixmas', 'https://example.com/clixmas.png', 'This badge was earned by watching Clix during Clixmas!',
  ]);
  assert.equal(rows.get('brysko').badgeArt, false, 'a trimmed name is not matched to a sub badge');
  assert.deepEqual([rows.get('poke').name, rows.get('poke').status, rows.get('poke').watch], [
    'Pokémon Holiday Collection', 'Includes Empoleon, evolved from an earlier badge', 'Watch at least 20m',
  ]);
});

test('an emote beside a badge neither shows as a badge nor keeps an earned campaign listed', () => {
  const item = { data: { channelDropCampaigns: [campaign('mix', [group('b', 'The Badge'), group('e', 'The Emote', 'EMOTE')]), campaign('only', [group('x', 'Emote', 'EMOTE')], null)] } };
  const seen = parseSeenBadges(item, 'g', NOW);
  assert.deepEqual(seen.map((c) => [c.id, c.cut, c.groups.flatMap((g) => g.rewards.map((r) => r.name))]), [['mix', false, ['The Badge']]]);
  assert.deepEqual(unearnedBadges({ state: { rewards: { ids: ['r-b'], wholeAt: NOW } }, seen, directory: null, claimed: [] }, NOW), []);
});
