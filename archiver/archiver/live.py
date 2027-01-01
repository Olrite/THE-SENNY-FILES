"""Record a live Twitch stream so the archive keeps the audio Twitch later mutes on the VOD."""

import logging
import subprocess
import threading
from pathlib import Path

from .download import concat_faststart, live_record_command, probe, remux_faststart

log = logging.getLogger("archiver")

MEDIA_SUFFIXES = {".ts", ".mp4", ".mkv", ".m4v"}


class LiveCapture:
    def __init__(self, config, status):
        self.config = config
        self.status = status
        self.lock = threading.Lock()
        self.process = None
        self.stream = None
        self.workdir = None
        self.log_handle = None
        self.finalizing = set()

    def root(self) -> Path:
        return self.config.data_dir / "live"

    def directory(self, stream_id: str) -> Path:
        return self.root() / str(stream_id)

    def is_recording(self, stream_id: str) -> bool:
        with self.lock:
            return bool(self.stream and str(self.stream["id"]) == str(stream_id) and self.process and self.process.poll() is None)

    def pending(self, stream_id) -> bool:
        if not stream_id:
            return False
        directory = self.directory(stream_id)
        if (directory / "ready").exists() or (directory / "failed").exists():
            return False
        if self.is_recording(stream_id) or (directory / "recording").exists():
            return True
        return directory.exists() and any(self._parts(directory))

    def ready_video(self, stream_id) -> Path | None:
        if not stream_id:
            return None
        path = self.directory(stream_id) / "video.mp4"
        if path.exists() and path.stat().st_size > 0 and (path.parent / "ready").exists():
            return path
        return None

    def ready_parts(self, stream_id) -> list:
        """Original recording pieces. Joining them first would hide a gap in the middle of the stream."""
        if not self.ready_video(stream_id):
            return []
        return self._parts(self.directory(stream_id))

    def discard(self, stream_id) -> None:
        directory = self.directory(stream_id)
        if not directory.exists():
            return
        for path in directory.iterdir():
            if path.is_file():
                path.unlink(missing_ok=True)
        directory.rmdir()

    def recover(self, live_stream) -> None:
        live_id = str(live_stream["id"]) if live_stream else None
        root = self.root()
        if not root.exists():
            return
        for directory in root.iterdir():
            if not directory.is_dir() or (directory / "ready").exists() or (directory / "failed").exists():
                continue
            if directory.name == live_id:
                continue
            log.info("Finishing leftover live recording for stream %s", directory.name)
            self._finalize_dir(directory)

    def sync(self, stream) -> None:
        with self.lock:
            live_id = str(stream["id"]) if stream else None
            recording_id = str(self.stream["id"]) if self.stream else None
            process_done = self.process is not None and self.process.poll() is not None
            if live_id:
                if recording_id and recording_id != live_id:
                    self._finalize_async_locked()
                if recording_id != live_id or process_done or self.process is None:
                    self._spawn_locked(stream)
                return
            if recording_id:
                self._finalize_async_locked()

    def _spawn_locked(self, stream) -> None:
        stream_id = str(stream["id"])
        workdir = self.directory(stream_id)
        workdir.mkdir(parents=True, exist_ok=True)
        (workdir / "failed").unlink(missing_ok=True)
        (workdir / "recording").write_text(stream_id, encoding="utf-8")
        if self.log_handle:
            self.log_handle.close()
            self.log_handle = None
        part = 1 + len(self._parts(workdir))
        command = live_record_command(self.config.channel, workdir, part, self.config.max_height)
        log_handle = (workdir / "record.log").open("ab")
        log.info("Recording live stream %s to %s", stream_id, workdir)
        self.process = subprocess.Popen(command, stdout=log_handle, stderr=subprocess.STDOUT)
        self.log_handle = log_handle
        self.stream = stream
        self.workdir = workdir
        self.status.set_task("record", "Recording live stream", title=stream.get("title") or "", workdir=workdir)

    def _finalize_async_locked(self) -> None:
        process = self.process
        stream = self.stream
        workdir = self.workdir
        log_handle = self.log_handle
        self.process = None
        self.stream = None
        self.workdir = None
        self.log_handle = None
        if not stream or not workdir:
            return
        stream_id = str(stream["id"])
        self.finalizing.add(stream_id)
        threading.Thread(
            target=self._finalize_process,
            args=(stream_id, workdir, process, log_handle),
            name=f"finalize-{stream_id}",
            daemon=True,
        ).start()

    def _finalize_process(self, stream_id: str, workdir: Path, process, log_handle) -> None:
        try:
            if process and process.poll() is None:
                try:
                    process.wait(timeout=180)
                except subprocess.TimeoutExpired:
                    log.warning("Live recorder for stream %s did not stop; ending it", stream_id)
                    process.terminate()
                    try:
                        process.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=10)
            if log_handle:
                log_handle.close()
            self._finalize_dir(workdir)
        finally:
            with self.lock:
                self.finalizing.discard(stream_id)

    def _finalize_dir(self, workdir: Path) -> None:
        dest = workdir / "video.mp4"
        try:
            parts = self._parts(workdir)
            if not parts:
                raise RuntimeError("live recording produced no media")
            if dest.exists():
                dest.unlink()
            expected = sum(probe(part)["duration"] for part in parts)
            if len(parts) == 1:
                remux_faststart(parts[0], dest)
            else:
                remuxed = []
                for index, part in enumerate(parts, start=1):
                    mp4 = workdir / f"remux-{index:03d}.mp4"
                    remux_faststart(part, mp4)
                    remuxed.append(mp4)
                concat_faststart(remuxed, dest)
            info = probe(dest)
            if info["duration"] <= 0 or not info["height"]:
                raise RuntimeError("live recording is not a playable video")
            if expected and info["duration"] + 15 < expected * 0.98:
                raise RuntimeError(
                    f"joined live recording is {info['duration']:.0f}s, but the pieces add up to {expected:.0f}s"
                )
            (workdir / "failed").unlink(missing_ok=True)
            (workdir / "ready").write_text(workdir.name, encoding="utf-8")
            (workdir / "recording").unlink(missing_ok=True)
            log.info("Live recording for stream %s is %.0fs at %sp", workdir.name, info["duration"], info["height"])
        except Exception:
            log.exception("Could not finish live recording for stream %s", workdir.name)
            (workdir / "failed").write_text("failed", encoding="utf-8")
            (workdir / "recording").unlink(missing_ok=True)

    def _parts(self, workdir: Path) -> list:
        return sorted(
            path for path in workdir.glob("part-*")
            if path.is_file() and path.suffix.lower() in MEDIA_SUFFIXES and path.stat().st_size > 0
        )
