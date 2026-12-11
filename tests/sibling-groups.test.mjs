// NOTE: Pokemon Holiday Collection has three 20-minute groups, each named for the same ball, three times a day-window each; only the first has ever counted (1 grant, a window, 20 minutes) while the other two sat at 0 with no window, so the panel showed Munchlax three times with two at 0 of 20 beside "earned for today"; values from Tyler's stored state, channel names replaced, seen 2026-12-11
import test from 'node:test';
import assert from 'node:assert/strict';
import { update } from './invariants.mjs';

const NOW = Date.parse('2026-12-11T17:08:47Z');
const MIN = 60000;
const CAMPAIGN = '5d5b49b2-0522-4e40-910a-787248c32b5d';
const FIRST = '026f921d-965d-41fa-81c2-60dce4680d62';
const SECOND = '75dbbcd8-b527-4295-92fd-d78a7145ad5e';
const THIRD = '8f27f741-4744-4593-9ae6-51ba73fb0d2f';
const END = '2027-01-30T06:00:00Z';
const WINDOW_END = 1797013035000;

const group = (id, over = {}) => ({
  id, campaignId: CAMPAIGN, badge: false, earned: false, grants: 0, minutes: 0, nextEligibleAt: null,
  preconditionsMet: true, repeatTimes: 3, required: 20, status: 'IN_PROGRESS', windowEnd: null, ...over,
});
const watchDrop = (id) => ({ id, name: 'Great Ball', required: 20, endAt: END, benefitIds: ['ball'], image: 'https://static-cdn.jtvnw.net/x.png' });
const channel = (login, campaigns) => ({ id: login, login, displayName: login, live: true, campaigns });
const pokemon = { id: CAMPAIGN, name: 'Pokemon Holiday Collection', channelOwned: false, rewardCampaign: true, game: 'Pokemon Holiday Collection', endAt: END, benefitIds: ['ball'], watchDrops: [FIRST, SECOND, THIRD].map(watchDrop) };
const stream = (ch, tabId) => ({ tabId, login: ch.login, channel: ch, tab: {}, player: { hasVideo: true, paused: false, ended: false, readyState: 4, currentTime: 100 + tabId, hidden: false } });

function poll(groups) {
  const here = channel('alpha_247', [pokemon]);
  const other = channel('beta', [{ id: 'other', name: 'Other', channelOwned: false, game: 'Other Game', endAt: END, benefitIds: ['o'], watchDrops: [{ id: 'other-drop', name: 'Sword', required: 240, endAt: END, benefitIds: ['o'] }] }]);
  const campaigns = [{ id: 'other', name: 'Other', status: 'ACTIVE', endAt: END, game: { displayName: 'Other Game' }, timeBasedDrops: [{ id: 'other-drop', name: 'Sword', requiredMinutesWatched: 240, self: { currentMinutesWatched: 10, isClaimed: false, hasPreconditionsMet: true } }] }];
  let s;
  for (let i = 0; i < 3; i++) {
    const session = { login: 'alpha_247', displayName: 'alpha_247', dropId: FIRST, minutes: 45 + i, required: 20 };
    s = update(s, { campaigns, rewards: { ids: [], complete: true }, session, sessions: [session], rewardGroups: groups, streams: [stream(here, 1), stream(other, 2)] }, NOW + i * MIN);
  }
  return s;
}

test('a group that has never started is not listed beside a sibling that is counting, since only the sibling has ever moved', () => {
  const s = poll([group(FIRST, { grants: 1, minutes: 20, windowEnd: WINDOW_END }), group(SECOND), group(THIRD)]);
  const listed = s.active.filter((d) => d.campaignId === CAMPAIGN).map((d) => d.id);
  assert.deepEqual(listed.filter((id) => id !== FIRST), [], 'the two groups that never started are not offered as 0 of 20');
  assert.equal(s.verdict.wasted?.reason, 'earned', 'the headline stays: the counting group is done for today');
  assert.equal(s.resting.some((d) => d.id === FIRST), true, 'the finished group stays listed with its timer');
});

test('before any group has started, every group is listed as not started', () => {
  const s = poll([group(FIRST), group(SECOND), group(THIRD)]);
  assert.deepEqual(s.active.filter((d) => d.campaignId === CAMPAIGN).map((d) => d.id).sort(), [FIRST, SECOND, THIRD].sort());
});

test('once a sibling has been granted every repeat, the next group is listed again', () => {
  const s = poll([group(FIRST, { grants: 3, minutes: 20, windowEnd: WINDOW_END }), group(SECOND), group(THIRD)]);
  const listed = s.active.filter((d) => d.campaignId === CAMPAIGN).map((d) => d.id);
  assert.equal(listed.includes(SECOND) || listed.includes(THIRD), true);
});
