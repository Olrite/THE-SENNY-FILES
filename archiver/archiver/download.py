import json
import logging
import subprocess
from pathlib import Path

log = logging.getLogger(__name__)


def run(cmd: list, **kwargs) -> subprocess.CompletedProcess:
    log.info("Running: %s", " ".join(str(c) for c in cmd))
    return subprocess.run(cmd, check=True, **kwargs)


def download_video(vod_id: str, workdir: Path, max_height: int) -> Path:
    """Download the full VOD with yt-dlp at up to `max_height`, then remux to a web-friendly MP4."""
    run([
        "yt-dlp",
        f"https://www.twitch.tv/videos/{vod_id}",
        "-f", f"b[height<={max_height}]/b",
        "--concurrent-fragments", "8",
        "--retries", "20",
        "--fragment-retries", "50",
        "--remux-video", "mp4",
        "--no-part",
        "--no-progress",
        "-o", str(workdir / "raw.%(ext)s"),
    ])
    raw = next(p for p in workdir.glob("raw.*") if p.suffix == ".mp4")
    final = workdir / "video.mp4"
    # Move the index to the front so browsers can start playback and seek immediately.
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(raw), "-c", "copy", "-movflags", "+faststart", str(final)])
    raw.unlink()
    return final


def probe(path: Path) -> dict:
    out = run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", str(path)],
        capture_output=True,
        text=True,
    ).stdout
    data = json.loads(out)
    stream = (data.get("streams") or [{}])[0]
    return {
        "width": stream.get("width"),
        "height": stream.get("height"),
        "duration": float((data.get("format") or {}).get("duration") or 0),
    }


def make_thumbnail(video: Path, duration: float, workdir: Path) -> Path:
    thumb = workdir / "thumbnail.jpg"
    at = min(600.0, duration * 0.1)
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{at:.1f}", "-i", str(video),
        "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "4", str(thumb),
    ])
    return thumb


def downscale_video(source: Path, dest: Path, height: int) -> None:
    """Re-encode to `height` while keeping the frame rate. Audio is copied unchanged."""
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(source),
        "-vf", f"scale=-2:{height}",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p",
        "-c:a", "copy",
        "-movflags", "+faststart",
        str(dest),
    ])


def download_chat(vod_id: str, workdir: Path) -> Path:
    out = workdir / "chat-raw.json"
    run([
        "TwitchDownloaderCLI", "chatdownload",
        "--id", vod_id,
        "-o", str(out),
        "--collision", "Overwrite",
        "--temp-path", str(workdir / "tmp"),
    ])
    return out
