"""Watches a Twitch channel, archives every past broadcast to B2, and records live viewer samples.

Similar in spirit to Ganymede's "watched channel" mode: poll Twitch, queue new VODs,
download video + chat, then hand metadata to the website.
"""

import gzip
import json
import logging
import shutil
import threading
import time
from datetime import datetime, timezone

from .chat import extract_chapters, fetch_third_party_emotes, process_chat
from .config import Config
from .download import download_chat, download_video, downscale_video, make_thumbnail, probe
from .site import SiteClient
from .state import State
from .storage import B2Storage
from .twitch import TwitchClient, parse_twitch_duration

log = logging.getLogger("archiver")


def twitch_thumbnail(video: dict):
    # Twitch serves a 404 placeholder URL (containing "_404") while a VOD is still being processed.
    url = video.get("thumbnail_url") or ""
    if not url or "_404" in url:
        return None
    return url.replace("%{width}", "640").replace("%{height}", "360")


class Archiver:
    def __init__(self, config: Config):
        self.config = config
        self.twitch = TwitchClient(config.twitch_client_id, config.twitch_client_secret)
        self.site = SiteClient(config.site_url, config.ingest_token)
        self.storage = B2Storage(config.b2_endpoint, config.b2_bucket, config.b2_key_id, config.b2_application_key)
        self.state = State(config.data_dir / "state.db")
        self.user = self.twitch.get_user(config.channel)
        self.live_stream = None
        self.live_lock = threading.Lock()
        self.started_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        log.info("Watching %s (user id %s)", self.user["display_name"], self.user["id"])

    # -- live sampling -------------------------------------------------------

    def sample_forever(self):
        while True:
            try:
                stream = self.twitch.get_live_stream(self.user["id"])
                with self.live_lock:
                    self.live_stream = stream
                if stream:
                    self.site.post_sample({
                        "stream_id": stream["id"],
                        "sampled_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "viewer_count": stream["viewer_count"],
                        "game": stream.get("game_name") or None,
                        "title": stream.get("title"),
                        "started_at": stream["started_at"],
                    })
                    log.info("Live: %s viewers, %s", stream["viewer_count"], stream.get("game_name"))
            except Exception:
                log.exception("Live sample failed")
            time.sleep(self.config.poll_seconds)

    # -- VOD archiving -------------------------------------------------------

    def pending_vods(self) -> list:
        videos = self.twitch.get_archives(self.user["id"])
        # Lists every Twitch VOD on the site right away; unarchived ones play through Twitch's embed.
        self.site.sync_twitch_vods(
            [
                {
                    "id": v["id"],
                    "stream_id": v.get("stream_id"),
                    "title": v["title"],
                    "created_at": v["created_at"],
                    "duration_seconds": parse_twitch_duration(v["duration"]),
                    "view_count": v.get("view_count"),
                    "thumbnail_url": twitch_thumbnail(v),
                }
                for v in videos
            ],
            complete=True,
        )
        archived = self.site.archived_ids()
        with self.live_lock:
            live_id = self.live_stream["id"] if self.live_stream else None
        pending = []
        for video in videos:
            if video["id"] in archived:
                continue
            if not self.config.backfill and video["created_at"] < self.started_at:
                continue
            if live_id and video.get("stream_id") == live_id:
                log.info("Skipping VOD %s until the stream ends", video["id"])
                continue
            if self.state.attempts(video["id"]) >= self.config.max_attempts:
                continue
            pending.append(video)
        # Oldest first: Twitch expires the oldest VODs first.
        return sorted(pending, key=lambda v: v["created_at"])

    def archive(self, video: dict, third_party: dict) -> None:
        vod_id = video["id"]
        workdir = self.config.data_dir / "work" / vod_id
        if workdir.exists():
            shutil.rmtree(workdir)
        workdir.mkdir(parents=True)
        prefix = f"vods/{vod_id}"
        log.info("Archiving VOD %s: %s", vod_id, video["title"])

        # Chat first: it's small, and if the VOD gets deleted mid-download we at least keep chat locally.
        chat_stats = None
        chapters = []
        chat_key = None
        duration = parse_twitch_duration(video["duration"])
        try:
            raw_chat_path = download_chat(vod_id, workdir)
            raw_chat = json.loads(raw_chat_path.read_text(encoding="utf-8"))
            chapters = extract_chapters(raw_chat, duration)
            replay, chat_stats = process_chat(raw_chat, duration, third_party)

            replay_path = workdir / "chat.json"
            replay_path.write_text(json.dumps(replay, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
            raw_gz = workdir / "chat-raw.json.gz"
            with raw_chat_path.open("rb") as src, gzip.open(raw_gz, "wb") as dst:
                shutil.copyfileobj(src, dst)
            self.storage.upload(raw_gz, f"{prefix}/chat-raw.json.gz", "application/gzip")
            self.storage.upload(replay_path, f"{prefix}/chat.json", "application/json")
            chat_key = f"{prefix}/chat.json"
        except Exception:
            log.exception("Chat download failed for %s; archiving video without chat", vod_id)

        video_path = download_video(vod_id, workdir, self.config.max_height)
        info = probe(video_path)
        thumb_path = make_thumbnail(video_path, info["duration"], workdir)
        size = video_path.stat().st_size

        self.storage.upload(thumb_path, f"{prefix}/thumbnail.jpg", "image/jpeg")
        self.storage.upload(video_path, f"{prefix}/video.mp4", "video/mp4")

        self.site.post_vod({
            "vod": {
                "id": vod_id,
                "stream_id": video.get("stream_id"),
                "title": video["title"],
                "created_at": video["created_at"],
                "duration_seconds": int(info["duration"]) or duration,
                "twitch_view_count": video.get("view_count"),
                "width": info["width"],
                "height": info["height"],
                "size_bytes": size,
                "chapters": chapters,
                "video_key": f"{prefix}/video.mp4",
                "thumbnail_key": f"{prefix}/thumbnail.jpg",
                "thumbnail_url": twitch_thumbnail(video),
                "chat_key": chat_key,
            },
            "chat": chat_stats,
        })
        log.info("Archived VOD %s (%.2f GB)", vod_id, size / 1024**3)
        if self.config.delete_local_after_upload:
            shutil.rmtree(workdir, ignore_errors=True)

    # -- long-term resolution ------------------------------------------------

    def downscale_due(self) -> None:
        """Re-encode archived VODs older than DOWNSCALE_AFTER_DAYS down to 720p, one at a time."""
        candidates = self.site.downscale_candidates()
        target = candidates.get("height") or self.config.downscale_height
        for vod in candidates.get("vods") or []:
            vod_id = vod["id"]
            key = f"downscale:{vod_id}"
            if self.state.attempts(key) >= self.config.max_attempts:
                continue
            try:
                self.downscale(vod_id, vod["video_key"], target)
                self.state.clear(key)
            except Exception as err:
                log.exception("Failed to downscale VOD %s", vod_id)
                self.state.record_failure(key, repr(err))

    def downscale(self, vod_id: str, video_key: str, height: int) -> None:
        workdir = self.config.data_dir / "work" / f"downscale-{vod_id}"
        if workdir.exists():
            shutil.rmtree(workdir)
        workdir.mkdir(parents=True)
        log.info("Downscaling VOD %s to %sp", vod_id, height)
        try:
            source = workdir / "source.mp4"
            self.storage.download(video_key, source)
            before = source.stat().st_size
            dest = workdir / "video.mp4"
            downscale_video(source, dest, height)
            info = probe(dest)
            if not info["height"] or info["height"] > height:
                raise RuntimeError(f"downscale produced height {info['height']}, expected <= {height}")
            size = dest.stat().st_size
            if size >= before:
                raise RuntimeError(f"downscaled file ({size} bytes) is not smaller than the original ({before} bytes)")
            self.storage.upload(dest, video_key, "video/mp4")
            self.site.mark_downscaled(vod_id, {"width": info["width"], "height": info["height"], "size_bytes": size})
            log.info("Downscaled VOD %s to %sp (%.2f GB -> %.2f GB)", vod_id, info["height"], before / 1024**3, size / 1024**3)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    def run(self):
        threading.Thread(target=self.sample_forever, name="sampler", daemon=True).start()
        while True:
            try:
                pending = self.pending_vods()
                if pending:
                    log.info("%d VOD(s) to archive", len(pending))
                    third_party = fetch_third_party_emotes(self.user["id"])
                for video in pending:
                    try:
                        self.archive(video, third_party)
                        self.state.clear(video["id"])
                    except Exception as err:
                        log.exception("Failed to archive VOD %s", video["id"])
                        self.state.record_failure(video["id"], repr(err))
                self.downscale_due()
            except Exception:
                log.exception("VOD check failed")
            time.sleep(self.config.vod_check_seconds)


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    Archiver(Config.from_env()).run()


if __name__ == "__main__":
    main()
