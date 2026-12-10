// NOTE: harnesses import `update` from here instead of tracker.js; every tracking miss so far (channel badge, dismissed highlight, omitted OSRS watch drop) broke this rule one case at a time, seen 2026-11-22
import { update as realUpdate } from '../extension/lib/tracker.js';
import { channelDrops } from '../extension/lib/chip.js';

const fedWith = new WeakMap();
/** Polls and credited drops put through the invariant; INVARIANT_COUNT=1 npm test prints them per test file. */
export const checked = { polls: 0, credited: 0 };
if (process.env.INVARIANT_COUNT === '1') process.on('exit', () => console.log(`invariant ${process.argv[1]?.split(/[\\/]/).pop()}: ${checked.polls} polls, ${checked.credited} credited`));

/** The credited drops this poll that a view leaves out, as readable strings. */
export function creditedNotListed(prevSessions, sessions, state) {
  const out = [];
  for (const x of sessions || []) {
    if (!x?.login || !x.dropId || typeof x.minutes !== 'number' || !(x.minutes < x.required)) continue;
    const before = (prevSessions || []).find((p) => p?.dropId === x.dropId);
    if (!before || typeof before.minutes !== 'number' || !(x.minutes > before.minutes)) continue;
    const st = (state.streams || []).find((t) => t.login === x.login);
    if (!st) continue;
    checked.credited += 1;
    if (st.channelState === 'sub_only' || st.channelState === 'no_drops') out.push(`${x.login} reads ${st.channelState} while ${x.dropId} rises ${before.minutes} to ${x.minutes}`);
    const listed = channelDrops(state, x.login, { pending: true }).drops.some((d) => d.id === x.dropId);
    if (!listed) out.push(`${x.dropId} rising on ${x.login} is not in its My Drops`);
    // NOTE: a sitewide campaign on one tab (GTAVI, then Gold Recap) hid the rising drop of another, seen 2026-12-10
    for (const t of st.credited ? state.streams : []) {
      if (!t.login || t.login === x.login) continue;
      const seen = channelDrops(state, t.login, { pending: true });
      if (![...seen.drops, ...(seen.also?.drops ?? [])].some((d) => d.id === x.dropId)) out.push(`${x.dropId} rising on ${x.login} cannot be seen from ${t.login}`);
    }
  }
  return out;
}

/** Drop-in for tracker.js update: throws when a drop Twitch is crediting on an open channel (session minutes rose since the previous answer, still under the requirement) is missing from that channel's My Drops, or the channel reads "Sub drops only" or "No Drops". "Crediting" is read from the answers fed into the poll, never from the tracker's state. */
export function update(prev, obs, now) {
  const next = realUpdate(prev, obs, now);
  checked.polls += 1;
  const sessions = obs?.sessions || (obs?.session ? [obs.session] : null);
  if (sessions) {
    const bad = creditedNotListed(prev ? fedWith.get(prev) : null, sessions, next);
    if (bad.length) throw new Error(`Credited drop not tracked: ${bad.join('; ')}`);
    if (next && typeof next === 'object') fedWith.set(next, sessions);
  }
  return next;
}
