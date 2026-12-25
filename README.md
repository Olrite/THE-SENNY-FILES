# sk4.lol

Archive of sennyk4's Twitch broadcasts, with chat replay and public chat/stream stats. The site is served at [sk4.lol](https://sk4.lol).

```
 VPS (Docker)                         Backblaze B2 (private bucket)
 ┌────────────────────────┐  upload   ┌────────────────────────────┐
 │ archiver               │ ────────► │ vods/<id>/video.mp4        │
 │  - polls Twitch Helix  │           │ vods/<id>/thumbnail.jpg    │
 │  - yt-dlp (1080p)      │           │ vods/<id>/chat.json        │
 │  - TwitchDownloaderCLI │           │ vods/<id>/chat-raw.json.gz │
 │  - live viewer samples │           └─────────────┬──────────────┘
 └──────────┬─────────────┘                         │ free egress (Bandwidth Alliance)
            │ ingest API (bearer token)             ▼
            ▼                         ┌────────────────────────────┐
 ┌────────────────────────┐           │ Cloudflare Worker          │ ◄── visitors
 │ Cloudflare D1          │ ◄──────── │  /         VOD grid        │
 │ VOD metadata, chat and │           │  /vod      player + chat   │
 │ stream statistics      │           │  /stats    stats           │
 └────────────────────────┘           │  /media/*  B2 proxy        │
                                      └────────────────────────────┘
```

- `web/` – Cloudflare Worker serving the static site, the JSON API, and a signed proxy to the private B2 bucket.
- `archiver/` – Docker service that polls Twitch, downloads each finished broadcast plus its chat, uploads to B2, and reports metadata/stats to the Worker. It also samples live viewer counts every couple of minutes.

## Costs

Measured on sennyk4's VODs, 1080p60 is about **3.4 GB per hour** (≈14 GB for a typical 4–5 hour stream).

| Item | Cost |
| --- | --- |
| Cloudflare Worker + D1 | Free tier (Workers Paid is $5/mo if you exceed 100k requests/day) |
| B2 storage | ~$6–7 per TB per month; streaming daily adds ~0.5 TB/month |
| B2 → Cloudflare bandwidth | Free |
| VPS | ~$4–6/mo |

Archives are kept at 1080p until 90 days after the stream date, then re-encoded to 720p, which cuts each VOD's storage by roughly half from that point on.

## Setup

### 1. Backblaze B2

1. Create a **private** bucket (e.g. `sennyk4-vods`). Note its S3 endpoint, e.g. `https://s3.us-west-004.backblazeb2.com`.
2. Create two application keys restricted to that bucket:
   - **Read and Write** – for the archiver.
   - **Read Only** – for the Worker.

### 2. Twitch app

Create an application at <https://dev.twitch.tv/console/apps> and copy the Client ID and a Client Secret.

### 3. Website (Cloudflare)

```powershell
cd web
npm install
npx wrangler login
npx wrangler d1 create sennyk4-vods      # paste the database_id into wrangler.jsonc
npm run db:migrate
npx wrangler secret put B2_ACCESS_KEY_ID      # read-only key ID
npx wrangler secret put B2_SECRET_ACCESS_KEY  # read-only application key
npx wrangler secret put INGEST_TOKEN          # long random string, also used by the archiver
npm run deploy
```

Set `B2_ENDPOINT` and `B2_BUCKET` in `wrangler.jsonc` to match your bucket. The Worker is attached to `sk4.lol`.

Local development: `npm run db:migrate:local`, put the same secrets in `web/.dev.vars`, then `npm run dev`. Open `http://localhost:8787`.

### 4. Archiver (VPS)

Use any Linux VPS with Docker (x86-64 or ARM64). The disk needs roughly **2.2× the largest VOD** free, because the download is remuxed before upload. That's about 40 GB for normal streams; Twitch splits marathons into 48-hour VODs, which need ~360 GB, so attach a block volume if sennyk4 does those.

```bash
git clone <this repo> && cd sk4-lol/archiver
cp .env.example .env    # fill in Twitch, B2 read/write key, SITE_URL and INGEST_TOKEN
docker compose up -d --build
docker compose logs -f
```

On first start (`BACKFILL=true`) it archives every past broadcast still on Twitch, oldest first, because Twitch deletes the oldest VODs first. After that it checks for new VODs every 10 minutes and skips a VOD while its stream is still live.

## How it works

- **Video**: `yt-dlp` picks the best rendition at or below `MAX_HEIGHT` (1080p60 for sennyk4), then `ffmpeg` remuxes it with `+faststart` so browsers can seek immediately. Nothing is re-encoded at archive time.
- **Long-term resolution**: 90 days after the stream date (`created_at`), the archiver downloads the archived file from B2, re-encodes it to 720p (keeping the frame rate), uploads the smaller file over the original, and records the new size. Starting 7 days before that date, the grid and the VOD page show a notice. A broadcast that is already older than 90 days when it is archived is re-encoded on the next archiver pass. `DOWNSCALE_AFTER_DAYS`, `DOWNSCALE_NOTICE_DAYS`, and `DOWNSCALE_HEIGHT` in `wrangler.jsonc` control the notice; the archiver's `DOWNSCALE_AFTER_DAYS` and `DOWNSCALE_HEIGHT` must match. The VPS disk needs room for the original plus the 720p copy while this runs.
- **Chat**: `TwitchDownloaderCLI chatdownload` fetches the full chat. The raw JSON is kept gzipped in B2, and a compact replay file is generated for the player. Twitch, 7TV and BTTV emotes are recognized.
- **Stats**: per-VOD chatter and emote counts plus a per-minute message timeline are stored in D1. Each chatter row also records links sent, `@sennyk4` mentions, and emotes used. Archives saved before those counts existed are recomputed from the stored raw chat. Live viewer counts are sampled while sennyk4 is live. The stats page aggregates these into leaderboards, viewer and message charts, category totals and a weekday/hour schedule heatmap. Visitors can limit that page to a from/to stream-date range.
- **Search**: the VOD search matches titles and Twitch categories. A broadcast matches if any of its category chapters match, so a stream that switched games still shows up for each category it used.
- **Not-yet-archived VODs**: on every check the archiver sends the site the full list of VODs on Twitch, so new broadcasts appear in the grid immediately with an "On Twitch" badge and play in Twitch's embedded player. Once archived, they switch to the archived copy with chat replay. If an archived file ever fails to load, the page falls back to Twitch's player. Unarchived entries are removed once Twitch deletes the VOD; archived VODs are kept permanently. Twitch's embed only works on the domain the page is served from (and `localhost`, not `127.0.0.1`, during development).
- **Retries**: failures are retried on later passes, up to `MAX_ATTEMPTS` times per VOD, tracked in `data/state.db`.
- **Admin dashboard**: `/admin` is not linked from the public site. It is locked with `ADMIN_PASSWORD`, and can also sit behind Cloudflare Access. After sign-in it shows VPS and archiver status, D1 table counts, archive totals, the current task, recent transfers, and errors. The archiver posts that status to `/api/ingest/status`.
- **Bots** listed in `IGNORED_CHATTERS` (`wrangler.jsonc`) are excluded from chatter leaderboards.

Removing a VOD: call `DELETE /api/ingest/vod/<id>` with the ingest token, then delete `vods/<id>/` from B2.
