// NOTE: Annual Recap's Gold Recap stayed in Inventory at 2940 of 20 on a channel with no other drops, and hid the drop of the tab that could earn, seen 2026-12-10
import test from 'node:test';
import assert from 'node:assert/strict';
import { update } from './invariants.mjs';
import { channelDrops, chipView } from '../extension/lib/chip.js';

const T0 = Date.parse('2026-12-10T16:21:23Z');
const MIN = 60000;
const END = '2026-12-29T17:59:59Z';
const REWARDS = { ids: [], complete: true };
const player = (i, hidden) => ({ hasVideo: true, paused: false, ended: false, readyState: 4, currentTime: 100 + i * 60, hidden });
const camp = (id, minutes, required) => ({
  id, name: id, status: 'ACTIVE', endAt: END,
  timeBasedDrops: [{ id: `${id}-drop`, name: `${id} reward`, requiredMinutesWatched: required, self: { currentMinutesWatched: minutes, isClaimed: false, hasPreconditionsMet: true } }],
});
// NOTE: the once-only rule: Gold Recap repeats on two days, but these drops are earned for good, so a running total over the requirement is earned (day-repeat.test.mjs has the repeating case), seen 2026-12-10
const chan = (login, campaigns) => ({ id: login, login, displayName: login, live: true, campaigns, repeats: Object.fromEntries(campaigns.map((c) => [`${c.id}-drop`, { times: 1, reset: null }])) });
const session = (login, id, minutes, required) => ({ login, displayName: login, dropId: `${id}-drop`, minutes, required });

function runEchoInFrontDeltaBehind(polls, echoCampaigns, answersAt) {
  const channels = [chan('delta', [{ id: 'grrgle' }]), chan('echo_247', echoCampaigns)];
  let s;
  for (let i = 0; i < polls; i++) {
    const answers = answersAt(i);
    s = update(s, {
      rewards: REWARDS,
      session: answers.sessions[0] ?? null,
      streams: channels.map((channel, n) => ({ tabId: n + 1, login: channel.login, channel, tab: {}, player: player(i, n === 0) })),
      ...answers,
    }, T0 + i * MIN);
  }
  return s;
}
const view = (s, login) => {
  const r = channelDrops(s, login, { pending: true });
  return { drops: r.drops.map((d) => d.name), from: r.from, also: r.also ? [r.also.drops.map((d) => d.name), r.also.from] : null };
};

test('a drop listed past its requirement does not hide the drop another tab can earn', () => {
  const s = runEchoInFrontDeltaBehind(5, [{ id: 'recap' }], (i) => ({
    campaigns: [camp('recap', 2931 + i, 20), camp('grrgle', 80, 240)],
    sessions: [session('echo_247', 'recap', 2931 + i, 20)],
  }));
  assert.ok(s.active.some((d) => d.id === 'recap-drop' && d.remaining <= 0), 'still listed, as on Twitch');
  assert.deepEqual(view(s, 'echo_247'), { drops: ['grrgle reward'], from: 'delta', also: null });
  assert.deepEqual(view(s, 'delta'), { drops: ['grrgle reward'], from: null, also: null });
  assert.deepEqual(view(s, null), { drops: ['grrgle reward'], from: 'delta', also: null });
  const chip = chipView(s, T0 + 4 * MIN, 'echo_247');
  assert.deepEqual([chip.pct, chip.tone, chip.text], [33, 'warn', 'Close tab'], 'not 100%, and not green: the minutes go to the earned drop');
  assert.match(s.verdict.wasted.message, /delta can earn grrgle: close or pause echo_247/);
});

test('the same while the other tab is the one rising', () => {
  const s = runEchoInFrontDeltaBehind(4, [{ id: 'recap' }], (i) => ({
    campaigns: [camp('recap', 2943, 20), camp('grrgle', 80 + i, 240)],
    sessions: [session('delta', 'grrgle', 80 + i, 240), session('echo_247', 'recap', 2943, 20)],
  }));
  assert.deepEqual(view(s, 'echo_247'), { drops: ['grrgle reward'], from: 'delta', also: null });
  const chip = chipView(s, T0 + 3 * MIN, 'echo_247');
  assert.deepEqual([chip.pct, chip.tone], [34, 'ok']);
  assert.match(chip.title, /^grrgle reward: 83\/240 min\. Earning on delta\.$/);
});

test('with nothing else open that can earn, the reached drop is still shown on its channel', () => {
  const s = update(undefined, {
    campaigns: [camp('recap', 20, 20)], rewards: REWARDS, session: null, sessions: [],
    streams: [{ tabId: 1, login: 'echo_247', channel: chan('echo_247', [{ id: 'recap' }]), tab: {}, player: player(0, false) }],
  }, T0);
  assert.deepEqual(view(s, 'echo_247'), { drops: ['recap reward'], from: null, also: null });
  assert.equal(chipView(s, T0, 'echo_247').pct, 100);
});

test('a channel with its own unfinished drop lists it, and the one rising on another tab as well', () => {
  const s = runEchoInFrontDeltaBehind(4, [{ id: 'daily' }], (i) => ({
    campaigns: [camp('daily', 12, 60), camp('grrgle', 80 + i, 240)],
    sessions: [session('delta', 'grrgle', 80 + i, 240), session('echo_247', 'daily', 12, 60)],
  }));
  assert.deepEqual(view(s, 'echo_247'), { drops: ['daily reward'], from: null, also: [['grrgle reward'], 'delta'] });
  assert.deepEqual(view(s, 'delta'), { drops: ['grrgle reward'], from: null, also: null });
  const chip = chipView(s, T0 + 3 * MIN, 'echo_247');
  assert.equal(chip.pct, 34, 'the chip is about the drop that is rising');
  assert.match(chip.title, /^grrgle reward: 83\/240 min\. Earning on delta\.$/);
});

test('two tabs on the same campaign list its drops once, not again under the credited tab', () => {
  const s = runEchoInFrontDeltaBehind(4, [{ id: 'grrgle' }], (i) => ({
    campaigns: [camp('grrgle', 80 + i, 240)],
    sessions: [session('delta', 'grrgle', 80 + i, 240)],
  }));
  assert.deepEqual(view(s, 'echo_247').also, null);
  assert.deepEqual(view(s, 'echo_247').drops, ['grrgle reward']);
});

test('a sitewide reward campaign whose progress cannot be read (the GTAVI shape) does not hide the rising drop', () => {
  const reward = { id: 'daily', name: 'daily', rewardCampaign: true, game: 'Special Events', endAt: END, watchDrops: [{ id: 'daily-drop', name: 'daily reward', required: 60 }] };
  const s = runEchoInFrontDeltaBehind(4, [reward], (i) => ({
    campaigns: [camp('grrgle', 80 + i, 240)],
    sessions: [session('delta', 'grrgle', 80 + i, 240), session('echo_247', 'daily', 250, 60)],
  }));
  const r = view(s, 'echo_247');
  assert.deepEqual(r.drops, ['daily reward']);
  assert.deepEqual(r.also, [['grrgle reward'], 'delta']);
  assert.equal(chipView(s, T0 + 3 * MIN, 'echo_247').pct, 34);
});

test('when a channel cannot be checked, everything is listed, the reached drop last', () => {
  const echo = { ...chan('echo_247', []), unknown: true };
  let s;
  for (let i = 0; i < 3; i++) {
    s = update(s, {
      campaigns: [camp('recap', 2943, 20), camp('grrgle', 80 + i, 240)], rewards: REWARDS, session: null, sessions: [],
      streams: [{ tabId: 1, login: 'echo_247', channel: echo, tab: {}, player: player(i, false) }],
    }, T0 + i * MIN);
  }
  s.active.sort((a, b) => a.remaining - b.remaining);
  assert.deepEqual(view(s, 'echo_247').drops, ['grrgle reward', 'recap reward']);
  assert.equal(chipView(s, T0 + 2 * MIN, 'echo_247').pct, 34);
});

test('a finished drop never comes before one still to earn', () => {
  const two = camp('recap', 2931, 20);
  two.timeBasedDrops.push({ ...camp('recap', 5, 60).timeBasedDrops[0], id: 'purple' });
  const s = runEchoInFrontDeltaBehind(1, [{ id: 'recap' }], () => ({ campaigns: [two], sessions: [session('echo_247', 'recap', 2931, 20)] }));
  assert.deepEqual(channelDrops(s, 'echo_247').drops.map((d) => d.id), ['purple', 'recap-drop']);
  assert.equal(chipView(s, T0, 'echo_247').pct, 8);
});
