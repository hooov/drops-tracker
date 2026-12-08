/**
 * Why minutes stopped while a stream that can earn is open (verdict.cause, set by diagnose() in
 * tracker.js). autoReload: Auto-reload may reload the tab. reloadButton: the panel offers Reload.
 * They differ for no_video on purpose: a player the extension cannot see may only have been moved
 * by Twitch, so it never reloads by itself, but the user may choose to.
 */
export const STALL_CAUSES = {
  uncounted: { autoReload: true, reloadButton: true },
  frozen: { autoReload: true, reloadButton: true },
  ended: { autoReload: true, reloadButton: true },
  asleep: { autoReload: true, reloadButton: true },
  no_video: { autoReload: false, reloadButton: true },
  paused: { autoReload: false, reloadButton: false },
  claim_first: { autoReload: false, reloadButton: false },
  too_many: { autoReload: false, reloadButton: false },
  second_stream: { autoReload: false, reloadButton: false },
};

/**
 * A tab's video player (stream.playerState, from classifyPlayer() in tracker.js). label: the
 * Open streams row. stall: the stalled verdict's message when this is why, given the tab's name.
 * playing never explains a stall.
 */
export const PLAYER_STATES = {
  playing: { label: null, stall: null },
  asleep: { label: 'Tab asleep', stall: (name) => `The browser put the ${name} tab to sleep.` },
  paused: { label: 'Paused', stall: (name) => `${name} is paused.` },
  frozen: { label: 'Player frozen', stall: (name) => `The ${name} player is frozen.` },
  ended: { label: 'Player ended', stall: (name) => `The ${name} player has ended.` },
  no_video: { label: 'No player', stall: (name) => `Cannot see a player in the ${name} tab, and Twitch is not adding minutes.` },
};

/**
 * What a tab's channel can do for Drops (stream.channelState, from classifyChannel() in
 * tracker.js). Only eligible can earn. label: the Open streams row when it is not earning.
 */
export const CHANNEL_STATES = {
  eligible: { label: 'Can earn, not credited' },
  no_drops: { label: 'No Drops on this channel' },
  sub_only: { label: 'Sub drops only' },
  badge_unseen: { label: 'Badge timer, no minutes reported' },
  // NOTE: every timed badge here left Twitch's in-progress list within a minute or two of its requirement, which is how an earned badge looked (tracker.js leftBadges). seen 2026-11-20
  badge_left: { label: 'Badge likely earned' },
  blocked: { label: 'Next drop cannot count yet' },
  finished: { label: 'Campaign finished' },
  offline: { label: 'Offline' },
  unknown: { label: 'Cannot check this channel' },
  // NOTE: Twitch not counting it is not the same as the campaign not having started; shown for a campaign running since the day before. seen 2026-11-19
  unstarted: { label: 'Not counting yet' },
  // NOTE: a reward campaign with no progress, not owned and not called claimed by the channel page: finished and not started look the same. hooov/drops-tracker#17
  reward_unproven: { label: 'Cannot tell if finished' },
  // NOTE: progress from the reward inventory or a session total is shown as Twitch reports it, never judged; the tracker saw about 15 of 250 counted minutes there and called a hang. seen 2026-11-18
  reward: { label: 'Reward campaign' },
  not_channel: { label: 'Uses a stream slot' },
};

/** The one channel state that can earn. */
export const canEarn = (stream) => stream?.channelState === 'eligible';

/**
 * Every verdict.code the tracker writes. The extra fields each one may carry are listed so a reader
 * knows what is meaningful where: anything else on a verdict is left over and must not be read.
 */
export const VERDICT_CODES = {
  starting: [],
  waiting: ['since'],
  earning: ['channel', 'slow', 'wasted', 'rate'],
  stalled: ['since', 'cause', 'message', 'tabId', 'otherTabId'],
  idle: ['hasStreams', 'lost', 'limited', 'badge', 'blocked', 'unstarted', 'unproven', 'reward', 'badgeLeft', 'dropLeft', 'rewardDone', 'since', 'message'],
  signed_out: ['message'],
  api_changed: ['message'],
  error: ['message'],
};

/** Still earning; the headline says "Earning slowly". One line to give it a colour of its own. */
export const SLOW_TONE = 'ok';

/** Tone of a verdict: one meaning per colour, see docs/state-machines.md "Colour". */
export function verdictTone(v) {
  switch (v?.code) {
    case 'stalled': return 'bad';
    case 'earning':
      if (v.wasted) return v.wasted.reason === 'too_late' || v.wasted.actionable ? 'warn' : 'idle';
      return v.slow ? SLOW_TONE : 'ok';
    case 'waiting':
    case 'starting': return 'wait';
    case 'signed_out': return 'warn';
    case 'api_changed':
    case 'error': return 'unknown';
    case 'idle':
      if (v.lost) return 'warn';
      if (v.limited) return v.unstarted || v.blocked || v.unproven ? 'idle' : 'unknown';
      return 'idle';
    default: return 'idle';
  }
}

/** Toolbar badge colours by tone. The chip and panel use Twitch's own tokens for the same tones. */
export const TONE_COLORS = {
  ok: '#067647',
  warn: '#b54708',
  bad: '#d92d20',
  unknown: '#667085',
  idle: '#667085',
  wait: '#175cd3',
  info: '#6941c6',
};

/** Reward inventory groups read at most (twitch.js): an answer this long may have been cut short. Two campaigns, eight groups, seen 2026-11-19. */
export const MAX_REWARD_GROUPS = 200;

/** Watched minutes before a credit rate means anything: below this, "slow" is not judged. */
export const RATE_MIN_MINUTES = 10;
