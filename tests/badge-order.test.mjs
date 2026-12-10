import test from 'node:test';
import assert from 'node:assert/strict';
import { update } from '../extension/lib/tracker.js';
import { subBadges, unearnedBadges } from '../extension/lib/badges.js';

const NOW = Date.parse('2026-12-10T12:00:00Z');
const DAY = 86400000;
const state = () => update(undefined, { campaigns: [], rewards: { ids: [], complete: true }, session: null, sessions: [], streams: [] }, NOW);
const drop = (name, endDays, over = {}) => ({
  kind: 'drop', id: `id-${name}`, name, game: 'Game', owner: 'Twitch Gaming', art: null, startAt: NOW - DAY,
  endAt: endDays == null ? null : NOW + endDays * DAY, minutes: 60, subs: false, ...over,
});
const sub = (name, endDays, subs) => drop(name, endDays, { minutes: 0, subs: true, subDrops: [{ id: `d-${name}`, subs }] });

test('Sub badges: soonest end first, then fewest subs', () => {
  const directory = { campaigns: [sub('Late five', 9, 5), sub('Soon five', 2, 5), sub('Soon one', 2, 1), sub('Mid', 5, 3)] };
  const names = subBadges({ state: state(), seen: [], claimed: [], directory }, NOW).map((r) => r.name);
  assert.deepEqual(names, ['Soon one', 'Soon five', 'Mid', 'Late five']);
});

test('Badges not earned yet: soonest end first, no end date last', () => {
  const directory = { campaigns: [drop('Never', null), drop('Nine', 9), drop('Two', 2), drop('Five', 5)] };
  const names = unearnedBadges({ state: state(), seen: [], directory, claimed: [] }, NOW).map((r) => r.name);
  assert.deepEqual(names, ['Two', 'Five', 'Nine', 'Never']);
});
