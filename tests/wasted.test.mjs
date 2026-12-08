// Minutes Twitch spends where they cannot help, and what My Drops lists meanwhile. Shaped on two
// debug bundles from 2026-11-09: Twitch kept crediting a channel badge already earned (362 and 363
// of 360) ahead of an open Marvel Rivals tab, then credited a World of Tanks drop needing 179
// minutes with about 95 left in its campaign. Through the real tracker, not hand-made state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { badge } from '../extension/lib/tracker.js';
import { update } from './invariants.mjs';
import { channelDrops, chipView } from '../extension/lib/chip.js';
import { streamRows, rateText } from '../extension/lib/panel.js';

const T0 = Date.parse('2026-11-09T14:00:00Z');
const MIN = 60000;
const LATER = '2026-11-20T00:00:00Z';
const REWARDS = { ids: [], complete: true };
const OWNED = { ids: ['loyalty-benefit'], complete: true }; // Twitch lists an earned badge as owned.
const player = (i) => ({ hasVideo: true, paused: false, ended: false, readyState: 4, currentTime: 100 + i * 60 });
const watch = (id, minutes, required, endAt = LATER) => ({
  id, name: id, status: 'ACTIVE', endAt,
  timeBasedDrops: [{ id: `${id}-drop`, name: `${id} reward`, requiredMinutesWatched: required, endAt, self: { currentMinutesWatched: minutes, isClaimed: false, hasPreconditionsMet: true } }],
});
// A channel badge: never in Inventory, its minutes come only from the session.
const BADGE = { id: 'badge', name: 'Loyalty badge', channelOwned: true, endAt: LATER, benefitIds: ['loyalty-benefit'], watchDrops: [{ id: 'badge-drop', name: 'loyalty', required: 360 }] };
const chan = (login, campaigns) => ({
  id: login, login, displayName: login, live: true, campaigns,
  badges: campaigns.filter((c) => c.channelOwned).map((c) => ({ id: c.id, name: c.name, endAt: c.endAt, drops: c.watchDrops.map((d) => ({ ...d, subs: 0 })) })),
});
const stream = (channel, i, tabId) => ({ tabId, login: channel.login, channel, tab: {}, player: player(i) });
const session = (login, dropId, minutes, required) => ({ login, displayName: login, dropId, minutes, required });

function poll(s, i, { campaigns, channels, sessions, rewards = REWARDS }) {
  return update(s, { campaigns, rewards, session: sessions[0] ?? null, sessions, streams: channels.map((c, n) => stream(c, i, n + 1)) }, T0 + i * MIN);
}

// Golf-like: the badge earned at 360 and owned from then on, its session still rising past it;
// rivals open in another tab, not rising. As in the bundle: golf reads "finished", not eligible.
function badgeRun(withRivalsTab) {
  const golf = chan('golf', [BADGE]);
  const india = chan('india', [{ id: 'rivals' }]);
  let s;
  for (let i = 0; i < 5; i++) {
    const minutes = 358 + i;
    s = poll(s, i, {
      campaigns: [watch('rivals', 69, 360)],
      channels: withRivalsTab ? [golf, india] : [golf],
      sessions: [session('golf', 'badge-drop', minutes, 360)],
      rewards: minutes >= 360 ? OWNED : REWARDS,
    });
  }
  assert.equal(s.streams.find((st) => st.login === 'golf').channelState, 'finished');
  return s;
}

test('a badge already earned and still credited: My Drops does not borrow unrelated drops', () => {
  const s = badgeRun(false);
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.channel, 'golf');
  assert.deepEqual(channelDrops(s, 'golf'), { drops: [], from: null });
  assert.deepEqual(channelDrops(s, null), { drops: [], from: null });
});

test('a badge already earned and still credited is called out, naming the tab that could earn', () => {
  const s = badgeRun(true);
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.wasted?.reason, 'earned');
  assert.match(s.verdict.wasted.message, /loyalty/);
  assert.match(s.verdict.wasted.message, /already earned/);
  assert.match(s.verdict.wasted.message, /india can earn rivals/);
  assert.match(s.verdict.wasted.message, /close or pause golf/);
  const chip = chipView(s, T0 + 2 * MIN, 'golf');
  assert.equal(chip.tone, 'warn');
  assert.match(chip.title, /already earned/);
});

test('a badge already earned with nothing else open still says the minutes do nothing', () => {
  const s = badgeRun(false);
  assert.equal(s.verdict.wasted?.reason, 'earned');
  assert.doesNotMatch(s.verdict.wasted.message, /close or pause/);
});

test('a drop that cannot finish before its campaign ends is called out', () => {
  const ends = new Date(T0 + 95 * MIN).toISOString();
  const juliet = chan('juliet', [{ id: 'tanks' }]);
  const india = chan('india', [{ id: 'rivals' }]);
  let s;
  for (let i = 0; i < 3; i++) {
    s = poll(s, i, {
      campaigns: [watch('tanks', i, 180, ends), watch('rivals', 70, 360)],
      channels: [india, juliet],
      sessions: [session('juliet', 'tanks-drop', i, 180)],
    });
  }
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.channel, 'juliet');
  assert.equal(s.verdict.wasted?.reason, 'too_late');
  assert.match(s.verdict.wasted.message, /tanks reward cannot finish before its campaign ends/);
  assert.match(s.verdict.wasted.message, /india can earn rivals: close or pause juliet/);
});

test('ordinary earning is not called wasted', () => {
  const india = chan('india', [{ id: 'rivals' }]);
  let s;
  for (let i = 0; i < 3; i++) {
    s = poll(s, i, { campaigns: [watch('rivals', 70 + i, 360)], channels: [india], sessions: [session('india', 'rivals-drop', 70 + i, 360)] });
  }
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.wasted, null);
  assert.equal(chipView(s, T0 + 2 * MIN, 'india').tone, 'ok');
});

test('a session still naming an earned drop while the next drop rises is not called wasted', () => {
  // Drop a (60) earned; b (240) in the same campaign keeps rising, as drops in a campaign tick
  // together. The session never names b, so the tracker falls back to the last one, which is a.
  const india = chan('india', [{ id: 'rivals' }]);
  const camp = (m) => ({
    id: 'rivals', name: 'rivals', status: 'ACTIVE', endAt: LATER,
    timeBasedDrops: [
      { id: 'a', name: 'a', requiredMinutesWatched: 60, endAt: LATER, self: { currentMinutesWatched: Math.min(m, 60), dropInstanceID: m >= 60 ? 'got' : null, isClaimed: false, hasPreconditionsMet: true } },
      { id: 'b', name: 'b', requiredMinutesWatched: 240, endAt: LATER, self: { currentMinutesWatched: m, isClaimed: false, hasPreconditionsMet: true } },
    ],
  });
  let s;
  for (let i = 0; i < 6; i++) {
    const m = 57 + i; // a reaches 60 and stops (capped); b keeps going
    s = poll(s, i, { campaigns: [camp(m)], channels: [india], sessions: [session('india', 'a', Math.min(m, 60), 60)] });
  }
  assert.equal(s.session?.dropId, 'a', 'the session still names the earned drop');
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.wasted, null, 'b is rising: ordinary earning');
  // The earned drop has left the active list, but its campaign is the one rising: its next
  // drop's percentage still shows on the toolbar badge and the chip.
  assert.equal(s.creditedCampaign, 'rivals');
  assert.equal(badge(s).text, `${s.active[0].pct}%`);
  assert.equal(chipView(s, T0 + 5 * MIN, 'india').pct, s.active[0].pct);
});

test('a quiet poll between credits keeps the warning instead of flickering it off', () => {
  const s = badgeRun(true);
  assert.equal(s.verdict.wasted?.reason, 'earned');
  const golf = chan('golf', [BADGE]);
  const india = chan('india', [{ id: 'rivals' }]);
  // Same reading as the last poll: nothing rose this minute.
  const quiet = poll(s, 5, { campaigns: [watch('rivals', 69, 360)], channels: [golf, india], sessions: [session('golf', 'badge-drop', 362, 360)], rewards: OWNED });
  assert.equal(quiet.verdict.code, 'earning');
  assert.equal(quiet.verdict.wasted?.reason, 'earned');
});

test('credited outside this browser: nothing to close here, so no call to action', () => {
  // The session names a channel with no tab here. Its drop is earned, but there is nothing to close.
  const india = chan('india', [{ id: 'rivals' }]);
  let s;
  for (let i = 0; i < 3; i++) {
    s = poll(s, i, { campaigns: [watch('rivals', 70 + i, 360)], channels: [india], sessions: [session('elsewhere', 'gone-drop', 400 + i, 360)] });
  }
  assert.equal(s.verdict.wasted ?? null, null);
});

// Live test 2026-11-14: the poll where a 30-minute drop reached 30 of 30 read as "already earned,
// Twitch is still crediting it" for one poll. Reaching the requirement is earning it, not waste.
test('the minute that completes a drop is not called wasted', () => {
  const india = chan('india', [{ id: 'rivals' }]);
  let s;
  [28, 29, 30].forEach((m, i) => {
    // As on Twitch: the poll that reaches the requirement already lists the drop as earned
    // (a dropInstanceID), so it leaves the active list in that same poll.
    const campaign = watch('rivals', m, 30);
    if (m >= 30) campaign.timeBasedDrops[0].self.dropInstanceID = 'instance-1';
    s = poll(s, i, { campaigns: [campaign], channels: [india], sessions: [session('india', 'rivals-drop', m, 30)] });
    assert.equal(s.verdict.wasted ?? null, null, `poll at ${m} of 30`); // The first poll is waiting: no field at all.
  });
  assert.equal(s.verdict.code, 'earning');
});

// NOTE: a 20-minute drop with no instance ID stayed listed at 234 of 20 beside a flat 37 of 60, seen 2026-12-08.
function listedPastRun(from, polls) {
  const kilo = chan('kilo', [{ id: 'recap' }]);
  const india = chan('india', [{ id: 'rivals' }]);
  let s;
  for (let i = 0; i < polls; i++) {
    const m = from + i;
    s = poll(s, i, { campaigns: [watch('recap', m, 20), watch('rivals', 37, 60)], channels: [india, kilo], sessions: [session('kilo', 'recap-drop', m, 20)] });
  }
  return s;
}

test('a drop still listed but past its requirement and still credited is called out', () => {
  const s = listedPastRun(230, 5);
  assert.ok(s.active.some((d) => d.id === 'recap-drop' && d.remaining <= 0), 'still listed, as on Twitch');
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.wasted?.reason, 'earned');
  assert.match(s.verdict.wasted.message, /kilo's recap reward is already earned/);
  assert.match(s.verdict.wasted.message, /india can earn rivals: close or pause kilo/);
  assert.equal(s.verdict.wasted.opens, null);
  assert.equal(chipView(s, T0 + 4 * MIN, 'india').tone, 'warn');
});

test('Open streams and the rate line agree with the wasted headline', () => {
  const s = listedPastRun(230, 5);
  const rows = streamRows(s);
  assert.deepEqual(rows.map((r) => [r.login, r.label, r.tone]), [['india', 'Can earn, not credited', ''], ['kilo', 'Already earned', 'warn']]);
  assert.match(rateText(s), /^\d+ of the last \d+ watched minutes counted\. The latest went to recap reward, already earned\.$/);
  const ok = listedPastRun(10, 5);
  assert.equal(streamRows(ok).find((r) => r.login === 'kilo').label, 'Earning');
  assert.match(rateText(ok), /counted$/);
});

test('a listed drop reaching its requirement exactly is not called wasted', () => {
  const s = listedPastRun(18, 3);
  assert.equal(s.verdict.code, 'earning');
  assert.equal(s.verdict.wasted ?? null, null);
});

// Live test 2026-11-14: after the credited badge tab was closed, the warning kept telling the user
// to close it for two quiet polls. A kept judgement needs the same channel still open.
test('closing the wasted channel clears the warning on the next quiet poll', () => {
  const s = badgeRun(true);
  assert.equal(s.verdict.wasted?.reason, 'earned');
  const india = chan('india', [{ id: 'rivals' }]);
  const next = poll(s, 5, { campaigns: [watch('rivals', 69, 360)], channels: [india], sessions: [] });
  assert.equal(next.verdict.wasted, null);
});
