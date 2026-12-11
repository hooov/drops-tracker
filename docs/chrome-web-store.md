# Chrome Web Store listing

Live at https://chromewebstore.google.com/detail/drops-tracker/ijgmbcfeemlooekeibhgimikgmejohlh (item id `ijgmbcfeemlooekeibhgimikgmejohlh`). The README and hovjsyy.dev link there.

Everything the developer dashboard asks for, ready to paste. Keep it in step with the extension: a
change to what it reads, stores or sends must update the privacy tab answers here and the policy at
https://hovjsyy.dev/drops-tracker/privacy/ (source: the `hooov/hovjsyy.dev` repo). A change to what
it does to tabs must update "What it does to your tabs" below: leaving behaviour out of the
description counts as misleading (store-policy audit, 2026-11-09).

## Files
| Field | File | Made by |
|---|---|---|
| Package | `dist/drops-tracker-<version>.zip` | `npm run package` |
| Screenshots, 1280x800, upload in their numbered order | `docs/store/1-earning-1280x800.png` to `4-badges-1280x800.png` | `npm run store-images` |
| Small promo tile, 440x280 | `docs/store/promo-tile-440x280.png` | `npm run store-images` |
| Store icon, 128x128 | taken from the package | `npm run icons` |

Take store images only from `docs/store/`. The README images in `docs/screenshots/` are other sizes, and the dashboard rejects them with "The image size is incorrect".

Bump `version` in `extension/manifest.json` before every upload after the first: the store rejects a version it has already seen.

## Store listing tab
**Title:** comes from the manifest: Drops Tracker

**Summary:** comes from the manifest description (132 characters at most).

**Category:** Entertainment

**Language:** English

**Description:**
```
Twitch's Drops progress only updates when you reload the page, and sometimes Twitch quietly stops counting your watch-time while the stream keeps playing normally. You find out an hour later.

Drops Tracker asks Twitch once a minute, and right away when you open a channel, how many minutes you actually have, and treats rising minutes as the only proof that you are earning.

WHAT YOU SEE
- A small chip in the chat row, beside your channel points, with your progress and a count of drops ready to claim
- "Hung" when minutes stop rising while a stream that can earn is open, with the likely cause: paused, frozen player, a second stream playing, too many streams open, or a drop waiting to be claimed
- A warning when Twitch is crediting a drop you already earned, or one that cannot finish before its campaign ends, naming an open stream that could earn instead
- A toolbar badge, a desktop notification, and an on-page warning that stays visible in fullscreen
- My Drops: what the channel you are on can earn, with progress and time left
- All Drops: every Drops campaign running on Twitch right now
- Badges: a channel's own sub and watch-time badges, the badges you have not earned yet (which badge to go for next, and how long it takes), and the sitewide and game badges that need a sub or a gifted sub
- Settings: the two helpers below, claim reminders, optional badge alerts, and an optional Developer mode with a per-minute log for bug reports

WHAT IT DOES TO YOUR TABS
Two helpers, both on by default and both can be switched off in the Settings tab:
- It reloads open twitch.tv/drops pages every 5 minutes (adjustable), because they never update by themselves.
- It reloads a stream tab whose minutes have stopped for 6 minutes: at most 3 tries, never on a paused stream or when another stream is the likely cause.
The All Drops and Badges tabs briefly open twitch.tv/drops/campaigns in a background tab when they need a newer list (or when you press Refresh), read the list, then close it.

WHAT IT NEVER DOES
It never claims a drop, never simulates watching, and never opens a stream for you. It talks only to Twitch, has no analytics, and sends nothing to the developer.

PRIVACY
Your Twitch login is read from your browser for each check and sent only to Twitch. Everything the extension keeps stays on your device. Full policy: https://hovjsyy.dev/drops-tracker/privacy/

Open source (GPL-3.0): https://github.com/hooov/drops-tracker

Unofficial and not affiliated with Twitch.
```

**Homepage URL:** https://hovjsyy.dev/drops-tracker/

**Support URL:** https://github.com/hooov/drops-tracker/issues

**Official URL:** leave empty unless hovjsyy.dev is verified in Google Search Console under the same Google account.

**Mature content:** No

## Privacy practices tab
**Single purpose:** the same sentence as the privacy policy's Limited Use paragraph.
```
Tracks your Twitch Drops: shows whether Twitch is actually crediting your Drops watch-minutes, warns you and helps when it stops, and lists the Drops you can earn.
```

**Permission justifications:**

| Permission | Justification |
|---|---|
| alarms | Checks Drops progress with Twitch once a minute, and once more when a channel page or the panel's Badges tab opens. An alarm keeps that check running while the service worker is asleep. |
| cookies | Reads the user's own Twitch sign-in cookie (auth-token) on twitch.tv to request their Drops progress from Twitch, the same way twitch.tv does. It is read for each request, sent only to gql.twitch.tv, and never stored or sent anywhere else. Twitch's public list of global badges, and public live-channel badge details for Twitch Gaming game campaigns, are asked without it. A short one-way fingerprint of it, which it cannot be worked out from, is held in memory until the browser closes, only to notice another account signing in. |
| notifications | Shows a desktop notification when Drops minutes stop rising, because the toolbar badge cannot be seen while a stream is fullscreen, when a drop is ready to claim (can be switched off), once when a drop with no claim step has probably been earned, and once when a reward campaign is finished. |
| scripting | Reads the video player's state (playing, paused, frozen, muted) in open Twitch tabs to explain why minutes stopped, shows a small warning on the Twitch page, and adds the progress chip to Twitch tabs that were already open when the extension was installed or updated. Only on twitch.tv. |
| storage | Keeps, locally: the latest tracking state, the user's settings, a one-day log of watched minutes, a record of the last 10 drops Twitch credited on a channel its lists did not name (channel, drop, campaign, time), the cached All Drops list (with, for each sitewide campaign that needs subscriptions, up to 5 of its drop identifiers and sub counts, and the badge name, images and one-line description matched to it from Twitch's global badge list; replaced at each new load), the reward names and images of up to 20 repeating reward drops read from Twitch's channel page, which reward drops that page says the user has finished (up to 100, each removed when its campaign ends), the badge campaigns seen on channels the user opened or looked up signed out for Twitch Gaming game campaigns (names, dates, images, details links, categories, badge names and images, watch minutes and repeat settings; up to 100, each removed when its campaign ends, and never the channel), the sitewide and game badges seen there or looked up signed out that need subscriptions (names, images, how many subs, dates; up to 60, each removed when its campaign ends, and never the channel), which of those Twitch's channel page says the user already has (up to 100, each removed when its campaign ends, and all of them on signing out or switching account), which drop rewards Twitch lists as earned on the user's account (campaign, reward group and reward identifiers only; up to 500, replaced by each new answer, removed on signing out or switching account), the Twitch query identifiers learned from its page, a list of which requests its page makes (names, identifiers, setting names and types, never values, capped at 150), and small timers for the auto-refresh and auto-reload helpers. |
| webRequest | Observes the request bodies twitch.tv sends to gql.twitch.tv, to learn the current query identifiers when Twitch rotates them, and to note which requests the page makes (their names, identifiers and the names and types of their settings, never values), so the extension keeps working when Twitch changes how it serves Drops. Non-blocking; nothing else from those requests is kept, and headers are not read. |
| Host permissions `https://www.twitch.tv/*`, `https://m.twitch.tv/*`, `https://gql.twitch.tv/*` | The extension only works on Twitch. Content scripts on www.twitch.tv and m.twitch.tv add the progress chip and panel, and progress is requested from gql.twitch.tv. It does not run on any other site. |

**Are you using remote code?** No.
```
All JavaScript ships in the package. The only dynamic import() calls load the extension's own files through chrome.runtime.getURL.
```

**Data usage, what user data is collected:** tick these four, nothing else. Over-disclosing costs nothing; under-disclosing is a policy violation.
- **Authentication information:** the Twitch auth-token cookie, sent to Twitch.
- **Web history:** the addresses of open twitch.tv tabs, from which channel names are sent to Twitch to look up their Drops, a one-day log of which channel was watched each minute, and the last 10 channels where Twitch credited a drop its lists did not name, all kept on the device.
- **User activity:** the request bodies Twitch's own page sends to gql.twitch.tv (network monitoring), kept only for query identifiers and request names.
- **Website content:** video player state, Twitch's Drops data shown in the panel, the badge campaigns seen on channels the user opened or looked up signed out for Twitch Gaming game campaigns (names, dates, images, details links, categories, badge names and images, watch minutes and repeat settings; up to 100, each removed when its campaign ends, no channel kept), the sitewide and game badges seen there or looked up signed out that need subscriptions and which of them the user already has, the drop rewards Twitch lists as earned on the account (identifiers only), Twitch's public global badge list (titles and images, asked without the user's login, kept only as the names and images matched to sitewide sub campaigns), public live-channel badge details for Twitch Gaming game campaigns (asked without the user's login, kept only as the badge details above, no channel kept), and the reward names and images a repeating reward drop has per day and which reward drops are finished, read from the answer Twitch's channel page receives.

**Certifications:** tick all three (not sold to third parties, not used for unrelated purposes, not used for creditworthiness or lending).

**Privacy policy URL:** https://hovjsyy.dev/drops-tracker/privacy/

## Distribution tab
**Visibility:** Public. **Regions:** All regions. **Payment:** Free.

## Test instructions for the reviewer
```
Sign in to Twitch in the browser, then open any live channel that has Drops enabled (twitch.tv/directory, "Drops Enabled" tag). Within a minute the chip beside the channel points reads the drop's progress, and the toolbar badge shows the percentage. Click the chip or the toolbar icon for the panel.

The All Drops tab lists every campaign on Twitch; to read it, it briefly opens twitch.tv/drops/campaigns in a background tab and closes it. The Badges tab does the same when it needs a newer list, or when you press Refresh.

The Settings tab has two helpers, both on by default and both can be switched off: reloading open twitch.tv/drops pages every 5 minutes, and reloading a stream tab whose minutes stopped for 6 minutes (at most 3 tries).

Signed out, the chip and panel say "Signed out" and no request is sent to Twitch with a login.
```

## Account (once, before the first upload)
- One-time registration fee, paid by the account owner.
- Contact email: hovjsy@proton.me, verified from the dashboard's Account tab.
- Trader declaration (EU): non-trader, if the extension stays free with no business behind it.
- 2-Step Verification on the Google account, which the dashboard requires before publishing.
