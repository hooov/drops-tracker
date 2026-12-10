// NOTE: Annual Recap 2026's Gold Recap needs 20 minutes on two days; Inventory gives only a running total (2940 of 20), so after day one it read "already earned". Values from DropChannelCampaignsProgress, signed in, and from Tyler's stored checks (the reward inventory answered and never listed it), seen 2026-12-10
import test from 'node:test';
import assert from 'node:assert/strict';
import { badge, events } from '../extension/lib/tracker.js';
import { update } from './invariants.mjs';
import { channelDrops, chipView } from '../extension/lib/chip.js';
import { rateText, streamRows, verdictText } from '../extension/lib/panel.js';
import * as twitch from '../extension/lib/twitch.js';

const MIN = 60000;
const DAY = 86400000;
const CAMPAIGN = '19a3478a-d053-489b-8e7c-32a819ea2eed';
const GOLD = '56d12006-f037-11f1-9e4c-0a58a9feac02';
const START = Date.parse('2026-12-10T15:05:20Z');
const END = START + DAY;
const READ = START + 5 * 3600000;
const CAMPAIGN_END = '2027-01-08T15:00:00Z';
const iso = (t) => new Date(t).toISOString();

const criteria = (repeat = {}) => ({
  requirementType: 'WATCH',
  requirements: { minutesWatched: 20, subs: null },
  repeatableConfig: repeat && { repeatableTimes: 2, resetIntervalSeconds: 86400, shouldCompleteAllRepeatsToEarn: true, ...repeat },
  channels: null,
  categories: [{ id: 'game-1', displayName: 'Some Game' }],
});
const pageAnswer = (self = {}, repeat) => ({ data: { channelDropCampaignsProgress: [{
  id: CAMPAIGN, name: 'Annual Recap 2026', brandName: '', endAt: CAMPAIGN_END,
  rewardGroups: [{
    id: GOLD, name: 'Gold Recap', progressCriteria: criteria(repeat), rewards: [{ id: 'gold', name: 'Gold Recap', distributionType: 'BADGE', pool: null }],
    self: {
      status: 'IN_PROGRESS', currentMinutesWatched: 20, grantCount: 1, nextEligibleAt: null,
      currentWindow: { startedAt: iso(START), expiresAt: iso(END) }, hasPreconditionsMet: true, ...self,
    },
  }],
}] } });
const campaignListAnswer = (repeat) => ({ data: { channelDropCampaigns: [{
  id: CAMPAIGN, name: 'Annual Recap 2026', brandName: '', startAt: '2026-12-08T15:00:00Z', endAt: CAMPAIGN_END, imageURL: null, game: { displayName: 'Some Game' },
  rewardGroups: [{ id: GOLD, name: 'Gold Recap', progressCriteria: criteria(repeat), rewards: [{ id: 'gold', name: 'Gold Recap', distributionType: 'BADGE' }] }],
}] } });
const inventoryDrop = (minutes) => ({
  id: CAMPAIGN, name: 'Annual Recap 2026', status: 'ACTIVE', endAt: CAMPAIGN_END,
  timeBasedDrops: [{ id: GOLD, name: 'Gold Recap', requiredMinutesWatched: 20, endAt: CAMPAIGN_END, self: { currentMinutesWatched: minutes, isClaimed: false, dropInstanceID: null, hasPreconditionsMet: true } }],
});
const OTHER = {
  id: 'grrgle', name: 'grrgle', status: 'ACTIVE', endAt: CAMPAIGN_END,
  timeBasedDrops: [{ id: 'grrgle-drop', name: 'grrgle reward', requiredMinutesWatched: 240, self: { currentMinutesWatched: 80, isClaimed: false, hasPreconditionsMet: true } }],
};

async function channelFromRealPoll(repeat, campaignListFails) {
  const answers = {
    Inventory: { data: { currentUser: { id: 'u', inventory: { dropCampaignsInProgress: [], gameEventDrops: [] } } } },
    VideoPlayerStreamInfoOverlayChannel: { data: { user: { id: '1', displayName: 'echo_247', stream: { id: 's' }, broadcastSettings: { game: { id: 'game-1' } } } } },
    DropsHighlightService_AvailableDrops: { data: { channel: { viewerDropCampaigns: [{
      id: CAMPAIGN, name: 'Annual Recap 2026', endAt: CAMPAIGN_END, game: { displayName: 'Some Game' }, summary: { isRewardCampaign: false },
      timeBasedDrops: [{ id: GOLD, name: 'Gold Recap', requiredMinutesWatched: 20, requiredSubs: 0, endAt: CAMPAIGN_END, benefitEdges: [{ benefit: { id: 'gold', name: 'Gold Recap' } }] }],
    }] } } },
    DropCurrentSessionContext: { data: { currentUser: { dropCurrentSession: null } } },
    ChannelDropsCampaigns: campaignListFails ? { errors: [{ message: 'service timeout' }], data: { channelDropCampaigns: null } } : campaignListAnswer(repeat),
  };
  const fetchImpl = async (_url, init) => new Response(JSON.stringify(JSON.parse(init.body).map((o) => answers[o.operationName] ?? { data: {} })), { status: 200 });
  return (await twitch.fetchSnapshot('t', ['echo_247'], fetchImpl, {}, { now: READ })).channels.echo_247;
}

const storedDay = (page, readAt) => (page && twitch.parseRepeatProgress ? twitch.mergeRepeatProgress([], twitch.parseRepeatProgress(page), readAt) : []);

async function pollEachMinute({ s, from, polls, total, page = null, readAt = from, repeat, campaignListFails, alone = false, log = [], extra = {} }) {
  const echo = await channelFromRealPoll(repeat, campaignListFails);
  const delta = { id: '2', login: 'delta', displayName: 'delta', live: true, campaigns: [{ id: 'grrgle' }] };
  const channels = alone ? [echo] : [echo, delta];
  for (let i = 0; i < polls; i++) {
    const now = from + i * MIN;
    const session = { login: 'echo_247', displayName: 'echo_247', dropId: GOLD, minutes: total(i), required: 20 };
    const prev = s;
    s = update(s, {
      campaigns: alone ? [inventoryDrop(total(i))] : [inventoryDrop(total(i)), OTHER],
      rewards: { ids: [], complete: true }, session, sessions: [session], repeatProgress: storedDay(page, readAt), rewardGroups: [],
      streams: channels.map((channel, n) => ({ tabId: n + 1, login: channel.login, channel, tab: {}, player: { hasVideo: true, paused: false, ended: false, readyState: 4, currentTime: 100 + now / 1000, hidden: n > 0 } })),
      ...extra,
    }, now);
    log.push(...events(prev, s, now));
  }
  return s;
}

const views = (s, now) => {
  const mine = channelDrops(s, 'echo_247', { pending: true });
  const chip = chipView(s, now, 'echo_247');
  return {
    headline: verdictText(s, now, 'echo_247').join(' | '),
    wasted: s.verdict.wasted?.message ?? null,
    mine: mine.drops.map((d) => [d.name, d.minutes ?? null, d.opensAt ?? null]),
    chip: [chip.text, chip.pct, chip.tone],
    badge: badge(s).text,
    row: streamRows(s).find((r) => r.login === 'echo_247').label,
  };
};
const claimsNothing = (v, why) => assert.doesNotMatch(JSON.stringify(v), /already earned|earned for today|do nothing|[Cc]lose|finished|Done/, why);

test('day one done, one day left: done for today with the time the next day opens, in every view', async () => {
  const s = await pollEachMinute({ from: READ, polls: 5, total: (i) => 2940 + i, page: pageAnswer(), alone: true });
  const v = views(s, READ + 4 * MIN);
  assert.match(v.headline, /^Done for today on echo_247 \| Gold Recap is earned for today\. The next one opens at /);
  assert.equal(s.verdict.wasted.opens, END);
  assert.deepEqual(v.mine, [['Gold Recap', null, END]], 'a card with the opening time, not "Watch time reached"');
  assert.deepEqual(v.chip, ['Done', 100, 'idle']);
  assert.equal(v.badge, '');
  assert.equal(v.row, 'Done for today');
  assert.match(rateText(s), /Gold Recap, done for today\.$/);
});

test('day one done while another tab can earn: says today, names the tab, and does not say earned for good', async () => {
  const s = await pollEachMinute({ from: READ, polls: 5, total: (i) => 2940 + i, page: pageAnswer() });
  const v = views(s, READ + 4 * MIN);
  assert.match(v.wasted, /^echo_247's Gold Recap is earned for today, .*these minutes do nothing.*delta can earn grrgle: close or pause echo_247\.$/);
  assert.doesNotMatch(v.headline + v.wasted, /already earned/);
  assert.deepEqual(v.chip, ['Close tab', 33, 'warn']);
  assert.equal(v.badge, '!');
  assert.equal(v.row, 'Done for today');
  assert.deepEqual(v.mine.map(([name]) => name), ['grrgle reward'], 'the drop that can be earned now');
});

test('day two in progress: that day\'s minutes in every view, never wasted, from the page\'s new answer', async () => {
  const from = END + 10 * MIN;
  const page = pageAnswer({ currentMinutesWatched: 5, currentWindow: { startedAt: iso(from - 5 * MIN), expiresAt: iso(from - 5 * MIN + DAY) } });
  const s = await pollEachMinute({ from, polls: 5, total: (i) => 3200 + i, page });
  const v = views(s, from + 4 * MIN);
  assert.equal(v.headline.split(' | ')[0], 'Earning on echo_247');
  assert.equal(v.wasted, null);
  assert.deepEqual(v.mine[0], ['Gold Recap', 9, null]);
  assert.deepEqual(v.chip, ['45%', 45, 'ok']);
  assert.equal(v.badge, '45%');
  assert.equal(v.row, 'Earning');
});

test('a tab left open into day two: the count restarts when the window ends, without a new page answer', async () => {
  const from = END - 3 * MIN;
  const after = (polls) => pollEachMinute({ from, polls, total: (i) => 3000 + i, page: pageAnswer() });
  assert.match(views(await after(3), from + 2 * MIN).wasted, /earned for today/);
  const s = await after(11);
  const v = views(s, from + 10 * MIN);
  assert.equal(v.wasted, null);
  assert.deepEqual(v.mine[0], ['Gold Recap', 7, null], 'minutes since the first check after the window ended');
  assert.deepEqual([v.badge, v.chip[1]], ['35%', 35]);
  assert.equal(s.streams[0].channelState, 'eligible');
});

for (const [name, self] of Object.entries({
  'still shows the ended window': {},
  'shows no window': { currentMinutesWatched: 0, currentWindow: null },
})) {
  test(`the tab closed overnight and opened on day two, when the page's answer ${name}: that day's minutes are shown`, async () => {
    const one = await pollEachMinute({ from: READ, polls: 3, total: (i) => 2940 + i, page: pageAnswer() });
    const from = END + 3 * 3600000;
    const s = await pollEachMinute({ s: one, from, polls: 6, total: (i) => 3100 + i, page: pageAnswer(self), readAt: from - MIN });
    const v = views(s, from + 5 * MIN);
    assert.equal(v.wasted, null);
    assert.deepEqual(v.mine[0], ['Gold Recap', 5, null]);
    assert.deepEqual([v.badge, v.row], ['25%', 'Earning']);
  });
}

test('a next day Twitch dated ahead is not counted from the total read before it', async () => {
  const opens = READ + 10 * MIN;
  const page = pageAnswer({ currentWindow: null, nextEligibleAt: iso(opens) });
  const s = await pollEachMinute({ from: READ, polls: 14, total: (i) => 2940 + i, page });
  assert.deepEqual(views(s, READ + 13 * MIN).mine[0], ['Gold Recap', 3, null]);
});

test('the last day reached by our own count alone is not called earned', async () => {
  const from = END - 3 * MIN;
  const log = [];
  const s = await pollEachMinute({ from, polls: 40, total: (i) => 3000 + i, page: pageAnswer(), log });
  claimsNothing(views(s, from + 39 * MIN));
  assert.equal(s.verdict.wasted, null);
  assert.deepEqual(log, [], 'and nothing is announced');
});

test('day two flat while its tab plays is still called a hang', async () => {
  const from = END + 10 * MIN;
  const page = pageAnswer({ currentMinutesWatched: 5, currentWindow: { startedAt: iso(from - 5 * MIN), expiresAt: iso(from - 5 * MIN + DAY) } });
  const s = await pollEachMinute({ from, polls: 12, total: (i) => 3200 + Math.min(i, 3), page, alone: true });
  assert.equal(s.verdict.code, 'stalled');
});

test('every day granted: already earned, as before', async () => {
  const s = await pollEachMinute({ from: READ, polls: 5, total: (i) => 2940 + i, page: pageAnswer({ status: 'CLAIMED', grantCount: 2 }) });
  const v = views(s, READ + 4 * MIN);
  assert.match(v.wasted, /^echo_247's Gold Recap is already earned, .*close or pause echo_247\.$/);
  assert.deepEqual([v.badge, v.row], ['!', 'Already earned']);
});

test('a drop Twitch says is earned once: already earned, as before', async () => {
  const s = await pollEachMinute({ from: READ, polls: 5, total: (i) => 2940 + i, repeat: null });
  assert.match(views(s, READ + 4 * MIN).wasted, /is already earned/);
});

for (const [name, options] of Object.entries({
  'the repeat is known but no page answer gives the day': {},
  'the campaign list failed': { campaignListFails: true },
  'the repeat is unreadable': { repeat: { repeatableTimes: null } },
})) {
  test(`no claim that it is earned when ${name}`, async () => {
    const log = [];
    const s = await pollEachMinute({ from: READ, polls: 8, total: (i) => 2940 + i, log, ...options });
    const v = views(s, READ + 7 * MIN);
    claimsNothing(v);
    assert.equal(v.wasted, null);
    assert.deepEqual(v.mine[0], ['Gold Recap', null, null], 'listed, with no made-up minutes');
    assert.deepEqual(log, []);
  });
}

test('a window that ended while the browser was closed: day two is not guessed unless the total stood still', async () => {
  const one = await pollEachMinute({ from: READ, polls: 3, total: (i) => 2940 + i, page: pageAnswer() });
  const later = END + 3 * 3600000;
  const back = (total) => pollEachMinute({ s: one, from: later, polls: 4, total, page: pageAnswer(), readAt: READ });
  const v = views(await back((i) => 3100 + i), later + 3 * MIN);
  claimsNothing(v);
  assert.deepEqual(v.mine[0], ['Gold Recap', null, null]);
  assert.deepEqual(views(await back((i) => 2942 + i), later + 3 * MIN).mine[0], ['Gold Recap', 3, null]);
});

test('the reward inventory, when it lists the drop, is read the same way', async () => {
  const group = { campaignId: CAMPAIGN, id: GOLD, badge: false, required: 20, minutes: 20, status: 'IN_PROGRESS', earned: false, preconditionsMet: true, repeatTimes: 2, grants: 1, windowEnd: END, nextEligibleAt: null };
  const s = await pollEachMinute({ from: READ, polls: 3, total: (i) => 2940 + i, alone: true, extra: { rewardGroups: [group] } });
  assert.deepEqual(views(s, READ + 2 * MIN).mine, [['Gold Recap', null, END]]);
});

test('day one a minute short and gone from Inventory is not announced as earned', async () => {
  const log = [];
  const s = await pollEachMinute({ from: READ, polls: 3, total: (i) => 17 + i, log });
  await pollEachMinute({ s, from: READ + 3 * MIN, polls: 3, total: () => 19, log, extra: { campaigns: [OTHER], session: null, sessions: [] } });
  assert.deepEqual(log.filter((e) => e.type === 'earned'), []);
});

test('another account\'s day is forgotten', async () => {
  const one = await pollEachMinute({ from: READ, polls: 3, total: (i) => 2940 + i, page: pageAnswer() });
  const s = await pollEachMinute({ s: one, from: READ + 3 * MIN, polls: 1, total: () => 50, extra: { accountChanged: true } });
  claimsNothing(views(s, READ + 3 * MIN));
});

test('parseRepeatProgress keeps repeating watch groups; an answer with an error changes nothing', () => {
  const [g] = twitch.parseRepeatProgress(pageAnswer());
  assert.deepEqual(g, { campaignId: CAMPAIGN, id: GOLD, endAt: Date.parse(CAMPAIGN_END), required: 20, repeatTimes: 2, reset: 86400, minutes: 20, grants: 1, windowEnd: END, nextEligibleAt: null });
  assert.deepEqual(twitch.parseRepeatProgress(pageAnswer({}, null)), []);
  assert.equal(twitch.parseRepeatProgress({ ...pageAnswer(), errors: [{ message: 'x' }] }), null);
  assert.equal(twitch.parseRepeatProgress({ data: null }), null);
  const many = Array.from({ length: 150 }, (_, i) => ({ ...g, id: `g${i}` }));
  assert.equal(twitch.mergeRepeatProgress([], many, READ).length, twitch.MAX_REPEAT_GROUPS);
  assert.deepEqual(twitch.mergeRepeatProgress([{ ...g, at: 1 }], [], Date.parse(CAMPAIGN_END)), [], 'gone when its campaign ends');
});
