"""Watches a Twitch channel, records each live stream, and archives the finished broadcast to B2.

The live recording keeps the audio that Twitch mutes on the saved VOD. Chat is downloaded
after the stream ends, then the metadata is handed to the website.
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
from .download import align_live_recording, download_chat, download_video, downscale_video, make_thumbnail, probe, run
from .live import LiveCapture
from .site import SiteClient
from .state import State
from .status import StatusLogHandler, StatusReporter
from .storage import B2Storage
from .twitch import TwitchClient, parse_twitch_duration

log = logging.getLogger("archiver")


def live_recording_usable(path, expected_seconds: int) -> bool:
    """Keep a live recording when it covers the broadcast, allowing a short delay before recording started."""
    try:
        actual = probe(path)["duration"]
    except Exception:
        return False
    if actual <= 0:
        return False
    if not expected_seconds:
        return actual >= 60
    missing = expected_seconds - actual
    return missing <= 180 or actual + 15 >= expected_seconds * 0.9


def covers_expected_duration(path, expected_seconds: int) -> bool:
    """A restarted download can leave a playable file that only contains the start of the VOD."""
    try:
        actual = probe(path)["duration"]
    except Exception:
        return False
    if actual <= 0:
        return False
    if not expected_seconds:
        return True
    return actual + 15 >= expected_seconds * 0.98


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
        self.status = StatusReporter(self.site, self.state, self.config.data_dir, self.config.channel)
        self.capture = LiveCapture(self.config, self.status)
        logging.getLogger().addHandler(StatusLogHandler(self.status))
        log.info("Watching %s (user id %s)", self.user["display_name"], self.user["id"])

    # -- live sampling -------------------------------------------------------

    def sample_forever(self):
        last_sample = 0.0
        recovered = False
        while True:
            try:
                stream = self.twitch.get_live_stream(self.user["id"])
                with self.live_lock:
                    self.live_stream = stream
                self.status.set_live(stream)
                if not recovered:
                    self.capture.recover(stream)
                    recovered = True
                self.capture.sync(stream)
                if stream and time.time() - last_sample >= self.config.poll_seconds:
                    self.site.post_sample({
                        "stream_id": stream["id"],
                        "sampled_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                        "viewer_count": stream["viewer_count"],
                        "game": stream.get("game_name") or None,
                        "title": stream.get("title"),
                        "started_at": stream["started_at"],
                    })
                    log.info("Live: %s viewers, %s", stream["viewer_count"], stream.get("game_name"))
                    last_sample = time.time()
            except Exception:
                log.exception("Live sample failed")
                self.status.note_error("Live sample failed")
            time.sleep(self.config.live_poll_seconds)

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
            if self.capture.pending(video.get("stream_id")):
                log.info("Waiting for the live recording of VOD %s", video["id"])
                continue
            if self.state.attempts(video["id"]) >= self.config.max_attempts:
                continue
            pending.append(video)
        # Oldest first: Twitch expires the oldest VODs first.
        pending = sorted(pending, key=lambda v: v["created_at"])
        self.status.set_queue(pending)
        return pending

    def archive(self, video: dict, third_party: dict) -> None:
        vod_id = video["id"]
        workdir = self.config.data_dir / "work" / vod_id
        workdir.mkdir(parents=True, exist_ok=True)
        prefix = f"vods/{vod_id}"
        title = video["title"]
        log.info("Archiving VOD %s: %s", vod_id, title)
        self.status.set_task("archive", "Starting archive", vod_id, title, workdir)

        # Chat first: it's small, and if the VOD gets deleted mid-download we at least keep chat locally.
        chat_stats = None
        chapters = []
        chat_key = None
        duration = parse_twitch_duration(video["duration"])
        try:
            raw_chat_path = workdir / "chat-raw.json"
            replay_path = workdir / "chat.json"
            raw_gz = workdir / "chat-raw.json.gz"
            if raw_chat_path.exists() and replay_path.exists() and raw_gz.exists():
                log.info("Reusing chat already downloaded for %s", vod_id)
            else:
                self.status.set_task("download", "Downloading chat", vod_id, title, workdir)
                raw_chat_path = download_chat(vod_id, workdir)
            raw_chat = json.loads(raw_chat_path.read_text(encoding="utf-8"))
            chapters = extract_chapters(raw_chat, duration)
            replay, chat_stats = process_chat(raw_chat, duration, third_party, self.config.channel)

            replay_path.write_text(json.dumps(replay, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
            with raw_chat_path.open("rb") as src, gzip.open(raw_gz, "wb") as dst:
                shutil.copyfileobj(src, dst)
            self.status.set_task("upload", "Uploading chat", vod_id, title, workdir)
            self.storage.upload(raw_gz, f"{prefix}/chat-raw.json.gz", "application/gzip")
            self.storage.upload(replay_path, f"{prefix}/chat.json", "application/json")
            self.status.add_transfer("upload", vod_id, "Chat files", raw_gz.stat().st_size + replay_path.stat().st_size)
            chat_key = f"{prefix}/chat.json"
        except Exception:
            log.exception("Chat download failed for %s; archiving video without chat", vod_id)
            self.status.note_error(f"Chat download failed for {vod_id}")

        video_path = workdir / "video.mp4"
        live_path = self.capture.ready_video(video.get("stream_id"))
        live_parts = self.capture.ready_parts(video.get("stream_id"))
        used_live = False
        spliced = False
        reused = False
        if live_path:
            live_duration = probe(live_path)["duration"]
            missing = duration - live_duration if duration else 0
            close_enough = abs(missing) <= 0.4
            if live_recording_usable(live_path, duration) and close_enough and len(live_parts) <= 1:
                log.info("Using the live recording for VOD %s so the original audio is kept", vod_id)
                self.status.set_task("record", "Using live recording", vod_id, title, live_path.parent)
                if video_path.exists():
                    video_path.unlink()
                shutil.copy2(live_path, video_path)
                used_live = True
                reused = True
            elif live_recording_usable(live_path, duration):
                log.info("Live recording for VOD %s is missing %.0fs; filling those gaps on the Twitch timeline", vod_id, missing)
                self.status.set_task("download", "Downloading video", vod_id, title, workdir)
                vod_copy = workdir / "twitch-vod.mp4"
                download_video(vod_id, workdir, self.config.max_height).replace(vod_copy)
                self.status.set_task("record", "Aligning live recording", vod_id, title, workdir)
                try:
                    align_live_recording(vod_copy, live_parts or [live_path], video_path)
                    used_live = True
                    spliced = True
                    reused = True
                except Exception:
                    # Falling back to the Twitch VOD would archive the copyright-muted audio.
                    log.exception("Could not align the live recording for %s; keeping the archive pending", vod_id)
                    self.status.note_error(f"Live recording for {vod_id} could not be aligned")
                    video_path.unlink(missing_ok=True)
                    vod_copy.unlink(missing_ok=True)
                    raise
                vod_copy.unlink(missing_ok=True)
            else:
                log.warning("Live recording for VOD %s is too short; downloading the Twitch VOD instead", vod_id)
                self.status.note_error(f"Live recording for {vod_id} was too short; archived the Twitch VOD")
        if video_path.exists() and video_path.stat().st_size > 0:
            if used_live or covers_expected_duration(video_path, duration):
                reused = True
                log.info("Reusing video already downloaded for %s", vod_id)
            else:
                log.warning("Discarding incomplete video for %s", vod_id)
                video_path.unlink(missing_ok=True)
                reused = False
        if not reused:
            raw = next((path for path in workdir.glob("raw.*") if path.is_file() and path.suffix == ".mp4" and path.stat().st_size > 0), None)
            if raw and not covers_expected_duration(raw, duration):
                log.warning("Discarding short download for %s", vod_id)
                raw.unlink(missing_ok=True)
                raw = None
            if raw:
                self.status.set_task("remux", "Finishing video remux", vod_id, title, workdir)
                run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(raw), "-c", "copy", "-movflags", "+faststart", str(video_path)])
                raw.unlink()
            else:
                for partial in workdir.glob("raw.*"):
                    partial.unlink()
                self.status.set_task("download", "Downloading video", vod_id, title, workdir)
                video_path = download_video(vod_id, workdir, self.config.max_height)
                self.status.add_transfer("download", vod_id, "Video", video_path.stat().st_size)
        info = probe(video_path)
        if spliced:
            if not covers_expected_duration(video_path, duration):
                video_path.unlink(missing_ok=True)
                raise RuntimeError(
                    f"Joined recording for {vod_id} is {info['duration']:.0f}s, but Twitch lists {duration}s"
                )
        elif used_live:
            if not live_recording_usable(video_path, duration):
                video_path.unlink(missing_ok=True)
                raise RuntimeError(
                    f"Live recording for {vod_id} is {info['duration']:.0f}s, but Twitch lists {duration}s"
                )
        elif not covers_expected_duration(video_path, duration):
            video_path.unlink(missing_ok=True)
            raise RuntimeError(
                f"Downloaded video for {vod_id} is {info['duration']:.0f}s, but Twitch lists {duration}s"
            )
        thumb_path = workdir / "thumbnail.jpg"
        if not thumb_path.exists():
            thumb_path = make_thumbnail(video_path, info["duration"], workdir)
        size = video_path.stat().st_size

        self.status.set_task("upload", "Uploading video", vod_id, title, workdir, size, size)
        self.storage.upload(thumb_path, f"{prefix}/thumbnail.jpg", "image/jpeg")
        self.storage.upload(video_path, f"{prefix}/video.mp4", "video/mp4")
        self.status.add_transfer("upload", vod_id, "Video and thumbnail", size)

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
        self.status.add_transfer("archive", vod_id, title, size)
        self.status.clear_errors_for(vod_id)
        if video.get("stream_id"):
            self.capture.discard(video["stream_id"])
        if self.config.delete_local_after_upload:
            shutil.rmtree(workdir, ignore_errors=True)

    def backfill_chat_stats(self) -> None:
        """Recompute link, mention, and emote counts for archives saved before those stats existed."""
        stale = self.site.chat_backfill()
        if not stale:
            return
        log.info("Refreshing chat stats for %d archived VOD(s)", len(stale))
        third_party = fetch_third_party_emotes(self.user["id"])
        for vod in stale:
            vod_id = str(vod["id"])
            self.status.set_task("chat-stats", "Refreshing chat stats", vod_id)
            try:
                self.refresh_chat_stats(vod, third_party)
                self.status.add_transfer("chat-stats", vod_id, "Refreshed chat stats")
            except Exception:
                log.exception("Chat stats refresh failed for %s", vod_id)
                self.status.note_error(f"Chat stats refresh failed for {vod_id}")

    def refresh_chat_stats(self, vod: dict, third_party: dict) -> None:
        vod_id = str(vod["id"])
        workdir = self.config.data_dir / "work" / f"stats-{vod_id}"
        if workdir.exists():
            shutil.rmtree(workdir)
        workdir.mkdir(parents=True)
        prefix = f"vods/{vod_id}"
        raw_gz = workdir / "chat-raw.json.gz"
        raw_chat_path = workdir / "chat-raw.json"
        replay_path = workdir / "chat.json"
        chat_key = vod.get("chat_key")
        try:
            try:
                self.storage.download(f"{prefix}/chat-raw.json.gz", raw_gz)
                with gzip.open(raw_gz, "rb") as src:
                    raw_chat_path.write_bytes(src.read())
            except Exception:
                log.info("No stored raw chat for %s; downloading it from Twitch", vod_id)
                raw_chat_path = download_chat(vod_id, workdir)
                with raw_chat_path.open("rb") as src, gzip.open(raw_gz, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                self.storage.upload(raw_gz, f"{prefix}/chat-raw.json.gz", "application/gzip")

            raw_chat = json.loads(raw_chat_path.read_text(encoding="utf-8"))
            duration = int(vod.get("duration_seconds") or 0)
            replay, chat_stats = process_chat(raw_chat, duration, third_party, self.config.channel)
            replay_path.write_text(json.dumps(replay, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
            if not chat_key:
                self.storage.upload(replay_path, f"{prefix}/chat.json", "application/json")
                chat_key = f"{prefix}/chat.json"
            self.site.post_chat_stats(vod_id, chat_stats, chat_key)
            log.info("Refreshed chat stats for %s", vod_id)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    # -- long-term resolution ------------------------------------------------

    def downscale_due(self) -> None:
        """Re-encode archived VODs whose stream date is older than DOWNSCALE_AFTER_DAYS down to 720p."""
        candidates = self.site.downscale_candidates()
        target = candidates.get("height") or self.config.downscale_height
        for vod in candidates.get("vods") or []:
            vod_id = vod["id"]
            key = f"downscale:{vod_id}"
            if self.state.attempts(key) >= self.config.max_attempts:
                continue
            try:
                self.status.set_task("downscale", f"Downscaling to {target}p", vod_id)
                self.downscale(vod_id, vod["video_key"], target)
                self.state.clear(key)
            except Exception as err:
                log.exception("Failed to downscale VOD %s", vod_id)
                self.state.record_failure(key, repr(err))
                self.status.note_error(f"Failed to downscale VOD {vod_id}")

    def downscale(self, vod_id: str, video_key: str, height: int) -> None:
        workdir = self.config.data_dir / "work" / f"downscale-{vod_id}"
        if workdir.exists():
            shutil.rmtree(workdir)
        workdir.mkdir(parents=True)
        log.info("Downscaling VOD %s to %sp", vod_id, height)
        try:
            source = workdir / "source.mp4"
            self.status.set_task("download", "Downloading archived video for downscale", vod_id, workdir=workdir)
            self.storage.download(video_key, source)
            self.status.add_transfer("download", vod_id, "Archived video for downscale", source.stat().st_size)
            before = source.stat().st_size
            dest = workdir / "video.mp4"
            self.status.set_task("downscale", f"Encoding {height}p", vod_id, workdir=workdir)
            downscale_video(source, dest, height)
            info = probe(dest)
            if not info["height"] or info["height"] > height:
                raise RuntimeError(f"downscale produced height {info['height']}, expected <= {height}")
            size = dest.stat().st_size
            if size >= before:
                raise RuntimeError(f"downscaled file ({size} bytes) is not smaller than the original ({before} bytes)")
            self.status.set_task("upload", "Uploading downscaled video", vod_id, workdir=workdir, bytes_done=size, bytes_total=size)
            self.storage.upload(dest, video_key, "video/mp4")
            self.site.mark_downscaled(vod_id, {"width": info["width"], "height": info["height"], "size_bytes": size})
            self.status.add_transfer("upload", vod_id, f"Downscaled to {info['height']}p", size)
            self.status.clear_errors_for(vod_id)
            log.info("Downscaled VOD %s to %sp (%.2f GB -> %.2f GB)", vod_id, info["height"], before / 1024**3, size / 1024**3)
        finally:
            shutil.rmtree(workdir, ignore_errors=True)

    def run(self):
        threading.Thread(target=self.sample_forever, name="sampler", daemon=True).start()
        threading.Thread(target=self.status.loop, name="status", daemon=True).start()
        while True:
            try:
                self.status.set_task("check", "Checking Twitch for new broadcasts")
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
                        self.status.note_error(f"Failed to archive VOD {video['id']}")
                self.backfill_chat_stats()
                self.downscale_due()
                if self.capture.stream:
                    self.status.set_task(
                        "record",
                        "Recording live stream",
                        title=self.capture.stream.get("title") or "",
                        workdir=self.capture.workdir,
                    )
                else:
                    self.status.set_task("idle", "Waiting for the next Twitch check")
                self.status.set_queue([])
            except Exception:
                log.exception("VOD check failed")
                self.status.note_error("VOD check failed")
                self.status.set_task("error", "VOD check failed")
            self.status.publish()
            time.sleep(self.config.vod_check_seconds)


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    Archiver(Config.from_env()).run()


if __name__ == "__main__":
    main()
