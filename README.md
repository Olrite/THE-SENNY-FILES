# THE SENNY FILES

Archive of sennyk4's Twitch broadcasts, with chat replay and public chat and stream stats.

The site is available at [sk4.lol](https://sk4.lol) and [senny.olrite.dev](https://senny.olrite.dev).

## Pages

- **VODs** (`/`): a grid of past broadcasts. Each tile shows the title, stream date, duration, and whether the broadcast is archived or still on Twitch.
- **Watch** (`/vod?id=...`): the player, category timeline, chat replay, and per-stream chat stats.
- **Stats** (`/stats`): site-wide chat and stream statistics.

The header links to VODs and Stats, shows a LIVE button when sennyk4 is streaming, and has a light/dark theme toggle.

## VODs

The Filter button opens title, category, date, status, and sort controls. Title search matches the stream title. Category search matches any Twitch category used during the broadcast, so a stream that switched games still appears for each category it used. Date limits the grid to one stream day. Show can limit the grid to archived broadcasts or broadcasts still on Twitch. Sort can order by newest, oldest, archived first, or On Twitch first.

Filters stay open while they are being edited. They apply when Apply is pressed, and the menu closes on Apply or a click outside the filters. The Filter button reads Filters on while a filter is active.

Broadcasts still on Twitch appear in the grid as soon as the stream ends and play in Twitch's embedded player. After a broadcast is archived, the same page plays the archived copy with chat replay. If the archived file fails to load, the page falls back to Twitch. Unarchived entries leave the grid once Twitch deletes the VOD. Archived broadcasts stay on the site.

## Watch page

Archived broadcasts play in the site player. Clicking the video plays or pauses it. The player includes volume, playback speed, quality, and fullscreen. A lower quality can be prepared in the browser. Hovering the timeline shows the time and a thumbnail preview. Category changes are marked on the timeline.

The info under the player lists the stream date, duration, and the top categories. If there are more categories, hovering the category icon shows the full breakdown and how much of the stream each category covered.

Archived chat plays beside the video, including Twitch, 7TV, and BTTV emotes. Below the player, chat activity shows messages per minute; clicking the chart jumps to that moment. The page also lists the stream's top chatters and top emotes.

Broadcasts that are not archived yet play from Twitch and do not have the archived chat replay or per-stream stats.

## Stats

The stats page is calculated from archived broadcasts and live viewer counts. It shows totals, viewers per stream, chat messages per stream, the most streamed categories, and a weekday and hour schedule in the visitor's local time.

Leaderboards cover top chatters, top emoters, top linkers, top chatters who @sennyk4, and top emotes. Bot accounts are left out of the chatter lists.

The From and To dates update the stats as soon as a date is chosen. Last 30 days and All time are shortcuts. All time only includes streams that were still public on Twitch when this archive started on December 24, 2026. It does not include every stream sennyk4 has ever done.

## How archives are kept

New broadcasts are added after the stream ends. The archived video starts at up to 1080p. Ninety days after the stream date, the stored copy is reduced to 720p. Starting seven days before that change, the grid and the watch page show a notice.
