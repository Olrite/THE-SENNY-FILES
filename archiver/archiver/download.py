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


def frame_packets(path: Path) -> list:
    """Video packet times and sizes. The same frames keep the same sizes on Twitch and in the live copy."""
    out = run(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "packet=pts_time,size", "-of", "csv=p=0", str(path),
        ],
        capture_output=True,
        text=True,
    ).stdout
    packets = []
    for line in out.splitlines():
        bits = [bit.strip() for bit in line.strip().strip(",").split(",")]
        if len(bits) < 2 or bits[0] in {"", "N/A"} or not bits[1].isdigit():
            continue
        packets.append((float(bits[0]), int(bits[1])))
    return packets


def locate_part(vod_packets: list, part_packets: list) -> float | None:
    """Return the Twitch timestamp where this recording piece starts, or None if it cannot be placed."""
    if len(part_packets) < 40 or len(vod_packets) < 40:
        return None
    vod_sizes = [size for _, size in vod_packets]
    part_sizes = [size for _, size in part_packets]
    index = {}
    for i in range(len(vod_sizes) - 2):
        key = (vod_sizes[i + 1] - vod_sizes[i], vod_sizes[i + 2] - vod_sizes[i + 1])
        index.setdefault(key, []).append(i)

    def vote(samples: list, origin: int) -> int | None:
        votes = {}
        for j in range(len(samples) - 2):
            key = (samples[j + 1] - samples[j], samples[j + 2] - samples[j + 1])
            hits = index.get(key) or []
            if not hits or len(hits) > 4:
                continue
            for hit in hits:
                start = hit - (origin + j)
                votes[start] = votes.get(start, 0) + 1
        if not votes:
            return None
        ranked = sorted(votes.items(), key=lambda item: item[1], reverse=True)
        best, score = ranked[0]
        runner = ranked[1][1] if len(ranked) > 1 else 0
        if best < 0 or score < 25 or score < runner * 2:
            return None
        return best

    def first_vote(origins: list) -> int | None:
        for origin in origins:
            found = vote(part_sizes[origin:origin + window], origin)
            if found is not None and 0 <= found < len(vod_packets):
                return found
        return None

    window = min(180, len(part_sizes))
    step = max(1, window // 6)
    # Static intros or endings are not unique, so slide until a window can be placed.
    start_origins = list(range(0, max(1, len(part_sizes) - window + 1), step))
    end_origins = list(range(max(0, len(part_sizes) - window), -1, -step))
    mid_origin = max(0, (len(part_sizes) - window) // 2)
    start_frame = first_vote(start_origins)
    end_frame = first_vote(end_origins)
    mid_frame = vote(part_sizes[mid_origin:mid_origin + window], mid_origin)
    votes = [frame for frame in (start_frame, mid_frame, end_frame) if frame is not None]
    if len(votes) < 2:
        return None
    votes.sort()
    if votes[-1] - votes[0] > 2:
        return None
    start_frame = votes[0]
    # Place the piece on the Twitch clock. Live captures keep their own start PTS.
    return vod_packets[start_frame][0] - vod_packets[0][0]


def _cut_vod(vod: Path, start: float, duration: float, dest: Path) -> None:
    # Re-encode the short missing stretch so the cut lands on the Twitch timestamp, not the previous keyframe.
    run([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-ss", f"{start:.3f}", "-i", str(vod), "-t", f"{duration:.3f}",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
        str(dest),
    ])


def align_live_recording(vod: Path, parts: list, dest: Path) -> None:
    """Place each live piece on the Twitch timeline and fill only the stretches that were not recorded."""
    vod_info = probe(vod)
    vod_duration = vod_info["duration"]
    vod_packets = frame_packets(vod)
    placed = []
    for part in parts:
        info = probe(part)
        offset = locate_part(vod_packets, frame_packets(part))
        if offset is None or info["duration"] <= 0:
            raise RuntimeError(f"Could not place {part.name} on the Twitch timeline")
        placed.append({"path": part, "offset": offset, "duration": info["duration"]})
        log.info("Live piece %s starts at %.1fs on the Twitch timeline", part.name, offset)
    placed.sort(key=lambda item: item["offset"])

    pieces = []
    cursor = 0.0
    work = dest.parent
    try:
        for index, part in enumerate(placed):
            start = part["offset"]
            if start < cursor - 1:
                trim = cursor - start
                if trim >= part["duration"] - 1:
                    continue
                start = cursor
                part = {**part, "offset": start, "duration": part["duration"] - trim, "trim": trim}
            gap = start - cursor
            if gap > 1:
                fill = work / f"fill-{index:03d}.mp4"
                log.info("Filling %.1fs of the Twitch VOD from %.1fs", gap, cursor)
                _cut_vod(vod, cursor, gap, fill)
                pieces.append(fill)
                cursor = start
            elif gap > 0:
                cursor = start
            pieces.append(part)
            cursor = max(cursor, part["offset"] + part["duration"])
        tail = vod_duration - cursor
        if tail > 1:
            fill = work / "fill-end.mp4"
            log.info("Filling the last %.1fs from the Twitch VOD", tail)
            _cut_vod(vod, cursor, tail, fill)
            pieces.append(fill)

        ts_parts = []
        try:
            for index, piece in enumerate(pieces, start=1):
                ts = work / f"align-{index:03d}.ts"
                source = piece["path"] if isinstance(piece, dict) else piece
                trim = piece.get("trim", 0) if isinstance(piece, dict) else 0
                cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y"]
                if trim:
                    cmd += ["-ss", f"{trim:.3f}"]
                cmd += [
                    "-i", str(source), "-c", "copy",
                    "-bsf:v", "h264_mp4toannexb", "-f", "mpegts", str(ts),
                ]
                run(cmd)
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
    finally:
        for path in work.glob("fill-*.mp4"):
            path.unlink(missing_ok=True)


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
