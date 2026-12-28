import json
import logging
import subprocess
from pathlib import Path

log = logging.getLogger(__name__)


def run(cmd: list, **kwargs) -> subprocess.CompletedProcess:
    log.info("Running: %s", " ".join(str(c) for c in cmd))
    return subprocess.run(cmd, check=True, **kwargs)


def live_quality(max_height: int) -> str:
    """Prefer the highest Twitch rendition at or below max_height, then fall back to whatever is available."""
    names = []
    for height in (1080, 720, 480, 360, 160):
        if height <= max_height:
            names.extend((f"{height}p60", f"{height}p"))
    names.append("worst")
    return ",".join(names)


def live_record_command(channel: str, workdir: Path, part: int, max_height: int) -> list:
    """Record the live edge. Streamlink drops Twitch ad segments, which otherwise break the recording."""
    return [
        "streamlink",
        "--force",
        "--progress", "no",
        "--retry-open", "5",
        "--stream-segment-threads", "4",
        "--stream-segment-attempts", "10",
        "-o", str(workdir / f"part-{part:03d}.ts"),
        f"https://www.twitch.tv/{channel}",
        live_quality(max_height),
    ]


def splice_vod_prefix(vod: Path, live: Path, dest: Path) -> None:
    """Fill a late recording start with the Twitch VOD, then keep the live copy and its audio."""
    gap = probe(vod)["duration"] - probe(live)["duration"]
    if gap <= 5:
        remux_faststart(live, dest)
        return
    prefix = dest.with_name("prefix.ts")
    live_ts = dest.with_name("live-part.ts")
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(vod), "-t", f"{gap:.3f}",
        "-c", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "mpegts", str(prefix),
    ])
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(live),
        "-c", "copy", "-bsf:v", "h264_mp4toannexb", "-f", "mpegts", str(live_ts),
    ])
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", f"concat:{prefix.resolve().as_posix()}|{live_ts.resolve().as_posix()}",
        "-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart", str(dest),
    ])
    prefix.unlink(missing_ok=True)
    live_ts.unlink(missing_ok=True)


def remux_faststart(source: Path, dest: Path) -> None:
    # Live Twitch captures keep the stream clock, so timestamps start where recording began.
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(source), "-c", "copy",
        "-reset_timestamps", "1", "-avoid_negative_ts", "make_zero",
        "-movflags", "+faststart", str(dest),
    ])


def concat_faststart(parts: list, dest: Path) -> None:
    """Join recording pieces through MPEG-TS. The MP4 concat demuxer can stop after the first piece."""
    ts_parts = []
    try:
        for index, part in enumerate(parts, start=1):
            ts = dest.with_name(f"concat-{index:03d}.ts")
            run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-i", str(part), "-c", "copy",
                "-bsf:v", "h264_mp4toannexb", "-f", "mpegts", str(ts),
            ])
            ts_parts.append(ts)
        joined = "|".join(path.resolve().as_posix() for path in ts_parts)
        run([
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-i", f"concat:{joined}",
            "-c", "copy", "-bsf:a", "aac_adtstoasc",
            "-reset_timestamps", "1", "-avoid_negative_ts", "make_zero",
            "-movflags", "+faststart", str(dest),
        ])
    finally:
        for path in ts_parts:
            path.unlink(missing_ok=True)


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
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=start_time,duration", "-of", "json", str(path)],
        capture_output=True,
        text=True,
    ).stdout
    data = json.loads(out)
    stream = (data.get("streams") or [{}])[0]
    fmt = data.get("format") or {}
    start = float(fmt.get("start_time") or 0)
    duration = float(fmt.get("duration") or 0)
    # A live MPEG-TS capture can report the stream-clock end time as its duration.
    if start > 1 and duration > start:
        duration -= start
    return {
        "width": stream.get("width"),
        "height": stream.get("height"),
        "duration": duration,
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
