import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { noBadgeCampaigns, unresolvedGlobalBadgeCampaigns, resolveGlobalBadgeGames, carryNoBadge, settleNoBadge } from '../extension/lib/twitch.js';
import { update } from '../extension/lib/tracker.js';
import { unearnedBadges } from '../extension/lib/badges.js';

// NOTE: the real signed-out Game Awards answer of 2026-12-10, its one reward an EMOTE. seen 2026-12-10
const fx = JSON.parse(readFileSync(new URL('./fixtures/event-badges-2026-12-10.json', import.meta.url)));
const TGA = 'a24c3efc-1e4c-421a-9daa-f5ab97695e97';
const NOW = Date.parse('2026-12-10T12:00:00Z');
const state = () => update(undefined, { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] }, NOW);
const answerWith = (rewards, extraGroups = []) => {
  const a = structuredClone(fx.gameAwardsChannel);
  a.data.channelDropCampaigns[0].rewardGroups[0].rewards = rewards;
  a.data.channelDropCampaigns[0].rewardGroups.push(...extraGroups);
  return a;
};
const reward = (distributionType) => ({ id: 'r', name: 'R', thumbnailURL: 'https://static-cdn.jtvnw.net/x.gif', ...(distributionType ? { distributionType } : {}) });
const listed = (id, name, over = {}) => ({
  kind: 'drop', id, name, game: 'Game', owner: 'Twitch Gaming', art: null, startAt: NOW - 86400000, endAt: NOW + 86400000, minutes: 30, subs: false, ...over,
});
const rows = (campaigns) => unearnedBadges({ state: state(), seen: [], directory: { campaigns }, claimed: [] }, NOW);

test('The Game Awards 2026, as captured: every watch reward is an emote, so it is shown to hold no badge', () => {
  assert.deepEqual(noBadgeCampaigns(fx.gameAwardsChannel), [TGA]);
});

test('the row goes only once flagged; an unflagged or unknown one stays', () => {
  assert.deepEqual(rows([listed(TGA, 'The Game Awards 2026')]).map((r) => r.name), ['The Game Awards 2026']);
  assert.deepEqual(rows([listed(TGA, 'The Game Awards 2026', { noBadge: true })]), []);
});

test('not shown, so not hidden: a badge, a pool, an unnamed type, an unreadable group, errors, a missing list', () => {
  assert.deepEqual(noBadgeCampaigns(answerWith([reward('EMOTE'), reward('BADGE')])), [], 'mixed with a badge');
  assert.deepEqual(noBadgeCampaigns(answerWith([reward('POOL')])), [], 'a pool could hold a badge');
  assert.deepEqual(noBadgeCampaigns(answerWith([reward(null)])), [], 'type unknown');
  assert.deepEqual(noBadgeCampaigns(answerWith([])), [], 'no reward listed');
  assert.deepEqual(noBadgeCampaigns(answerWith([reward('EMOTE')], [{ progressCriteria: {} }])), [], 'a group that cannot be read');
  const failed = answerWith([reward('EMOTE')]);
  failed.errors = [{ message: 'x' }];
  for (const bad of [failed, null, {}, { data: { channelDropCampaigns: null } }]) assert.deepEqual(noBadgeCampaigns(bad), []);
});

test('a mixed campaign: the emote watch reward with a badge on sub is hidden, the badge on watch is not', () => {
  const sub = { id: 's', progressCriteria: { requirementType: 'SUB', requirements: { subs: 1 } }, rewards: [reward('BADGE')] };
  assert.deepEqual(noBadgeCampaigns(answerWith([reward('EMOTE')], [sub])), [TGA]);
  const watchBadge = { id: 'w', progressCriteria: { requirementType: 'WATCH', requirements: { minutesWatched: 60 } }, rewards: [reward('BADGE')] };
  assert.deepEqual(noBadgeCampaigns(answerWith([reward('EMOTE')], [watchBadge])), []);
});

test('with the row gone: other rows keep their tags and order, and a quiet re-open does not look a flagged campaign up again', () => {
  const list = rows([listed(TGA, 'The Game Awards 2026', { noBadge: true }), listed('b', 'Other', { endAt: NOW + 2 * 86400000 })]);
  assert.deepEqual(list.map((r) => r.name), ['Other']);
  const dir = { campaigns: [listed(TGA, 'The Game Awards 2026', { noBadge: true }), listed('b', 'Other')] };
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(dir, [], [], NOW, { skipNoBadge: true }).campaigns.map((c) => c.id), ['b']);
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(dir, [], [], NOW).campaigns.map((c) => c.id), [TGA, 'b'], 'a Load looks it up again');
});

const GAME = 'The Game Awards';
const live = (n) => ({ data: { game: { id: '1879354110', streams: { edges: Array.from({ length: n }, (_, i) => ({ node: { broadcaster: { id: `ch${i}`, roles: { isPartner: true, isAffiliate: false } } } })) } } } });
const network = (channelAnswer, seen = []) => async (_url, init) => {
  const body = JSON.parse(init.body);
  seen.push(body.length);
  if (body[0]?.query?.includes('GameLive')) return new Response(JSON.stringify(body.map(() => live(1))));
  return new Response(JSON.stringify(body.map(() => channelAnswer)));
};
// NOTE: the same steps acceptCapture runs after parsing a Load, with only the network faked. seen 2026-12-10
async function load(prevCampaigns, fresh, channelAnswer, seen) {
  const campaigns = carryNoBadge(prevCampaigns, fresh);
  const slice = unresolvedGlobalBadgeCampaigns({ campaigns }, [], [], NOW);
  const resolved = await resolveGlobalBadgeGames(slice, network(channelAnswer, seen), {}, NOW);
  return settleNoBadge(campaigns, resolved);
}
const tga = (over) => listed(TGA, 'The Game Awards 2026', { game: GAME, ...over });

test('a Load with the captured Game Awards answer drops the row from the list the panel shows, and keeps the others', async () => {
  const fresh = [tga(), listed('b', 'Other', { game: 'Other game', endAt: NOW + 2 * 86400000 })];
  assert.deepEqual(rows(fresh).map((r) => r.name), ['The Game Awards 2026', 'Other'], 'before the lookup');
  const saved = await load([], fresh, fx.gameAwardsChannel);
  assert.equal(saved.find((c) => c.id === TGA).noBadge, true);
  assert.equal(saved.find((c) => c.id === 'b').noBadge, undefined);
  assert.deepEqual(rows(saved).map((r) => r.name), ['Other']);
  assert.deepEqual(rows(saved.filter((c) => c.id === TGA)), [], 'the only row hidden: an empty list');
});

test('a badge Twitch adds later clears the mark on the next Load, and the row is listed again', async () => {
  const marked = await load([], [tga()], fx.gameAwardsChannel);
  assert.deepEqual(rows(marked), []);
  const later = await load(marked, [tga()], answerWith([reward('EMOTE'), reward('BADGE')]));
  assert.equal('noBadge' in later[0], false);
  assert.deepEqual(rows(later).map((r) => r.name), ['The Game Awards 2026']);
});

test('the mark is asked again within the same request limits, and not by a quiet re-open', async () => {
  const marked = await load([], [tga()], fx.gameAwardsChannel);
  const seen = [];
  await load(marked, [tga()], fx.gameAwardsChannel, seen);
  assert.deepEqual(seen, [1, 1], 'one GameLive batch and one channel batch, as for an unmarked campaign');
  assert.deepEqual(unresolvedGlobalBadgeCampaigns({ campaigns: marked }, [], [], NOW, { skipNoBadge: true }).campaigns, []);
});

test('a campaign missing from a readable answer is listed again; one still showing no badge stays marked', async () => {
  const marked = await load([], [tga()], fx.gameAwardsChannel);
  const gone = await load(marked, [tga()], { data: { channelDropCampaigns: [] } });
  assert.deepEqual(rows(gone).map((r) => r.name), ['The Game Awards 2026']);
  const again = await load(marked, [tga()], fx.gameAwardsChannel);
  assert.equal(again[0].noBadge, true);
});

test('a failed or unreadable answer never adds a mark and never clears one', async () => {
  const bad = [null, {}, { data: { channelDropCampaigns: null } }, { errors: [{ message: 'x' }] }, { data: { channelDropCampaigns: 'x' } }];
  const marked = await load([], [tga()], fx.gameAwardsChannel);
  for (const answer of bad) {
    assert.equal((await load([], [tga()], answer))[0].noBadge, undefined, 'no mark added');
    assert.equal((await load(marked, [tga()], answer))[0].noBadge, true, 'no mark cleared');
  }
  const offline = async () => { throw new TypeError('offline'); };
  const resolved = await resolveGlobalBadgeGames({ campaigns: [tga()] }, offline, {}, NOW);
  assert.equal(settleNoBadge([tga({ noBadge: true })], resolved)[0].noBadge, true);
  assert.equal(settleNoBadge([tga()], resolved)[0].noBadge, undefined);
});

test('two channels disagree: one proving an emote does not hide the row when the other cannot prove it', async () => {
  const proven = fx.gameAwardsChannel;
  const unknown = answerWith([reward(null)]);
  const mixed = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body[0]?.query?.includes('GameLive')) return new Response(JSON.stringify(body.map(() => live(2))));
    return new Response(JSON.stringify(body.map((_op, i) => (i === 0 ? proven : unknown))));
  };
  const out = await resolveGlobalBadgeGames({ campaigns: [tga()] }, mixed, {}, NOW);
  assert.deepEqual(out.noBadge, []);
});

test('a quiet re-open skips a marked campaign even when it also has a sub drop not yet learned', () => {
  const dir = { campaigns: [tga({ noBadge: true, subDrops: [{ id: 'sub1' }] })] };
  assert.deepEqual(unresolvedGlobalBadgeCampaigns(dir, [], [], NOW, { skipNoBadge: true }).campaigns, []);
  assert.equal(unresolvedGlobalBadgeCampaigns(dir, [], [], NOW).campaigns.length, 1);
});

test('a mark carries over a Load only for a campaign still listed', () => {
  const next = carryNoBadge([tga({ noBadge: true }), listed('gone', 'Gone', { noBadge: true })], [tga(), listed('b', 'Other')]);
  assert.deepEqual(next.map((c) => [c.id, c.noBadge]), [[TGA, true], ['b', undefined]]);
});
