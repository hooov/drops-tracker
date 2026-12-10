/** Most repeating drops whose own day is kept in state (s.repeats). */
export const REPEATS_MAX = 40;

const dateOr = (value, fallback) => {
  const t = Date.parse(value);
  return Number.isNaN(t) ? fallback : t;
};

function ruleOf(id, streams, rec, reading) {
  let found = null;
  for (const st of streams) {
    const r = st.channel?.repeats?.[id];
    if (r && (!found || (r.times > 1 && !(found.times > 1)))) found = r;
  }
  if (found) return found;
  if (reading?.repeatTimes > 1) return { times: reading.repeatTimes, reset: reading.reset ?? null };
  if (rec && rec.times !== undefined) return { times: rec.times, reset: rec.reset ?? null };
  return null;
}

function newest(campaignId, id, readings, groups, groupsAt) {
  let best = null;
  for (const x of Array.isArray(readings) ? readings : []) {
    if (x?.campaignId === campaignId && x.id === id && typeof x.at === 'number' && (!best || x.at > best.at)) best = x;
  }
  for (const g of Array.isArray(groups) ? groups : []) {
    if (g?.campaignId !== campaignId || g.id !== id || !(g.repeatTimes > 0) || typeof groupsAt !== 'number') continue;
    if (!best || groupsAt >= best.at) {
      best = { at: groupsAt, repeatTimes: g.repeatTimes, reset: null, minutes: g.minutes, grants: g.grants, windowEnd: g.windowEnd, nextEligibleAt: g.nextEligibleAt };
    }
  }
  return best;
}

/**
 * Inventory gives a repeating drop only as a running total (2940 of 20), so after day one it reads
 * earned. This rewrites each Inventory drop on an open channel whose rule says it repeats (or whose
 * total is over its requirement with no rule readable) into what is known of today:
 * - rest: today's minutes are done; startAt and restUntil say when the next day opens.
 * - open: today's minutes, from the newest reading plus the total's rise since it (judged, so a flat
 *   day is still a hang).
 * - unreadable: runningTotal and unjudged, so it is listed as not readable and never called earned.
 * Anything else (once-only, every day granted, no reason to think it repeats) is left as Inventory gave it.
 * Our own count never calls the last day earned: the total is not proof (it read 234 of 20 on a
 * drop with one grant). readings: stored repeatProgress; groups: the reward inventory's, read at
 * groupsAt; claimed: Set of "campaign/group"; prev: the records of the last poll. Returns the
 * rewritten campaigns, the next records (bound: REPEATS_MAX), pseudo groups for openWindowUnknown and
 * nextStart, the IDs that repeat or may, and the rest and unreadable drops apart.
 */
export function judgeRepeats({ campaigns, streams, readings, groups, groupsAt, claimed, prev, now, gapMs }) {
  const records = { ...(prev && typeof prev === 'object' ? prev : {}) };
  const pseudo = [];
  const repeating = new Set();
  const rest = [];
  const unreadable = [];
  const counting = [];
  const out = campaigns.map((c) => {
    if (!streams.some((st) => (st.channel?.campaigns || []).some((x) => x.id === c.id))) return c;
    const restDrops = [];
    const unreadableDrops = [];
    const countingDrops = [];
    const drops = (c.timeBasedDrops || []).map((d) => {
      const T = d.self?.currentMinutesWatched;
      const required = d.requiredMinutesWatched;
      if (!d.self || d.self.isClaimed !== false || d.self.dropInstanceID || !(required > 0) || typeof T !== 'number') return d;
      const over = T > required;
      const lost = () => {
        if (!over) return d;
        const x = { ...d, runningTotal: true, unjudged: true };
        unreadableDrops.push(x);
        return x;
      };
      const before = records[d.id]?.campaignId === c.id ? records[d.id] : null;
      const reading = newest(c.id, d.id, readings, groups, groupsAt);
      const rule = ruleOf(d.id, streams, before, reading);
      if (!rule) return lost();
      if (rule.times === 1) {
        delete records[d.id];
        return d;
      }
      repeating.add(d.id);
      if (rule.times == null) return lost();
      if (claimed.has(`${c.id}/${d.id}`) || (reading && reading.grants != null && reading.grants >= rule.times)) return d;
      const rec = { ...(before || {}), campaignId: c.id, times: rule.times, reset: rule.reset ?? null, endAt: dateOr(c.endAt, null), required };
      rec.days ??= 0;
      if (reading && (!rec.read || reading.at > rec.read.at)) {
        rec.read = {
          at: reading.at,
          minutes: reading.minutes,
          grants: reading.grants,
          windowEnd: reading.windowEnd,
          nextEligibleAt: reading.nextEligibleAt,
          totalAt: now - reading.at <= gapMs ? T : null,
        };
        rec.base = undefined;
        rec.riseAt = null;
        rec.ownEnd = null;
        rec.days = 0;
      }
      const r = rec.read;
      const resting = (end, grants) => {
        pseudo.push({ id: d.id, campaignId: c.id, repeatTimes: rule.times, required, grants, minutes: required, windowEnd: end, nextEligibleAt: null });
        const x = { ...d, window: true, unjudged: true, startAt: new Date(end).toISOString(), restUntil: end, self: { ...d.self, currentMinutesWatched: 0 } };
        restDrops.push(x);
        return x;
      };
      const counting = (minutes, grants, windowEnd) => {
        pseudo.push({ id: d.id, campaignId: c.id, repeatTimes: rule.times, required, grants, minutes, windowEnd, nextEligibleAt: null });
        const x = { ...d, window: true, self: { ...d.self, currentMinutesWatched: minutes } };
        countingDrops.push(x);
        return x;
      };
      let view;
      if (!r) {
        view = lost();
      } else {
        const done = typeof r.minutes === 'number' && r.minutes >= required;
        const restEnd = r.nextEligibleAt ?? r.windowEnd;
        if (done && restEnd != null && now < restEnd) {
          view = resting(restEnd, r.grants ?? 1);
        } else if (!done && typeof r.minutes === 'number' && r.windowEnd != null && now < r.windowEnd) {
          const minutes = r.totalAt == null ? null : r.minutes + Math.max(0, T - r.totalAt);
          view = minutes == null || minutes >= required ? lost() : counting(minutes, r.grants ?? 0, r.windowEnd);
        } else if (r.windowEnd == null && r.nextEligibleAt == null && (done || r.totalAt == null)) {
          view = lost();
        } else {
          // NOTE: the window ended, so day two is counted from the total at the first check after it, or from a page answer read after it (the tab opened on day two); a gap with the total moved since the last check may hide minutes, so it is not guessed, seen 2026-12-10.
          const readAfterWindow = r.totalAt != null && (r.windowEnd == null || r.at >= r.windowEnd) && (r.nextEligibleAt == null || r.at >= r.nextEligibleAt);
          if (rec.base === undefined && readAfterWindow) rec.base = r.totalAt;
          if (rec.base === undefined) {
            const was = before && typeof before.lastT === 'number' && before.lastAt != null ? before : null;
            rec.base = was && !(now - was.lastAt > gapMs && T > was.lastT) ? T : null;
          }
          if (rec.base == null) {
            view = lost();
          } else {
            if (rec.ownEnd != null && now >= rec.ownEnd) {
              rec.base = T;
              rec.riseAt = null;
              rec.ownEnd = null;
              rec.days += 1;
            }
            const minutes = Math.max(0, T - rec.base);
            if (minutes > 0 && rec.riseAt == null) {
              rec.riseAt = now;
              rec.ownEnd = rec.reset != null ? now + rec.reset * 1000 : null;
            }
            const grants = (r.grants ?? 0) + rec.days;
            if (minutes < required) view = counting(minutes, grants, rec.ownEnd);
            else if (grants + 1 < rec.times && rec.ownEnd != null && now < rec.ownEnd) view = resting(rec.ownEnd, grants + 1);
            else view = lost();
          }
        }
      }
      rec.lastT = T;
      rec.lastAt = now;
      records[d.id] = rec;
      return view;
    });
    if (restDrops.length) rest.push({ ...c, timeBasedDrops: restDrops });
    if (unreadableDrops.length) unreadable.push({ ...c, timeBasedDrops: unreadableDrops });
    if (countingDrops.length) counting.push({ ...c, timeBasedDrops: countingDrops });
    return drops.some((x, i) => x !== (c.timeBasedDrops || [])[i]) ? { ...c, timeBasedDrops: drops } : c;
  });
  const kept = Object.entries(records)
    .filter(([, x]) => x?.endAt == null || now < x.endAt)
    .sort((a, b) => (a[1].lastAt ?? 0) - (b[1].lastAt ?? 0))
    .slice(-REPEATS_MAX);
  return { campaigns: out, records: Object.fromEntries(kept), pseudo, repeating, rest, unreadable, counting };
}
