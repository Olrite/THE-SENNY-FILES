import logging
import os
import platform
import shutil
import socket
import threading
import time
from collections import deque
from datetime import datetime, timezone

log = logging.getLogger("archiver")


def utcnow():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _read(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return handle.read()
    except OSError:
        return ""


def _meminfo():
    values = {}
    for line in _read("/proc/meminfo").splitlines():
        if ":" not in line:
            continue
        key, raw = line.split(":", 1)
        parts = raw.split()
        if parts:
            values[key] = int(parts[0]) * 1024
    return values


def _cpu_times():
    parts = _read("/proc/stat").splitlines()
    if not parts:
        return None
    nums = [int(value) for value in parts[0].split()[1:] if value.isdigit()]
    if len(nums) < 4:
        return None
    idle = nums[3] + (nums[4] if len(nums) > 4 else 0)
    return idle, sum(nums)


class StatusReporter:
    def __init__(self, site, state, data_dir, channel):
        self.site = site
        self.state = state
        self.data_dir = data_dir
        self.channel = channel
        self.lock = threading.Lock()
        self.started_at = utcnow()
        self.task = {"kind": "starting", "detail": "", "started_at": self.started_at}
        self.queue = []
        self.transfers = deque(maxlen=20)
        self.errors = deque(maxlen=30)
        self.live = False
        self.live_viewers = None
        self.workdir = None
        self._cpu = _cpu_times()

    def set_live(self, stream):
        with self.lock:
            self.live = bool(stream)
            self.live_viewers = stream.get("viewer_count") if stream else None

    def set_queue(self, videos):
        with self.lock:
            self.queue = [
                {"id": video.get("id"), "title": video.get("title"), "created_at": video.get("created_at")}
                for video in videos[:30]
            ]

    def set_task(self, kind, detail="", vod_id="", title="", workdir=None, bytes_done=None, bytes_total=None):
        with self.lock:
            self.task = {
                "kind": kind,
                "detail": detail,
                "vod_id": vod_id,
                "title": title,
                "bytes_done": bytes_done,
                "bytes_total": bytes_total,
                "started_at": utcnow(),
            }
            self.workdir = workdir

    def add_transfer(self, kind, vod_id, detail, size=None):
        with self.lock:
            self.transfers.appendleft({
                "kind": kind,
                "vod_id": vod_id,
                "detail": detail,
                "bytes": size,
                "at": utcnow(),
            })

    def note_error(self, message):
        with self.lock:
            self.errors.appendleft({"at": utcnow(), "message": str(message)[:500]})

    def clear_errors_for(self, vod_id):
        needle = str(vod_id)
        with self.lock:
            kept = [error for error in self.errors if needle not in error.get("message", "")]
            self.errors.clear()
            self.errors.extend(kept)

    def _progress(self):
        task = dict(self.task)
        workdir = self.workdir
        if workdir and workdir.exists() and task.get("bytes_done") is None:
            total = 0
            for path in workdir.rglob("*"):
                if path.is_file():
                    total += path.stat().st_size
            task["bytes_done"] = total
        return task

    def _cpu_percent(self):
        current = _cpu_times()
        previous = self._cpu
        self._cpu = current
        if not current or not previous:
            return None
        idle = current[0] - previous[0]
        total = current[1] - previous[1]
        if total <= 0:
            return None
        return round(max(0, min(100, (1 - idle / total) * 100)), 1)

    def snapshot(self):
        mem = _meminfo()
        load = os.getloadavg() if hasattr(os, "getloadavg") else (None, None, None)
        uptime = None
        uptime_raw = _read("/proc/uptime").split()
        if uptime_raw:
            uptime = float(uptime_raw[0])
        root = shutil.disk_usage("/")
        data = shutil.disk_usage(self.data_dir if self.data_dir.exists() else "/")
        with self.lock:
            task = self._progress()
            return {
                "reported_at": utcnow(),
                "host": {
                    "hostname": socket.gethostname() or platform.node(),
                    "uptime_seconds": uptime,
                    "load_1": load[0],
                    "load_5": load[1],
                    "load_15": load[2],
                    "cpu_count": os.cpu_count(),
                    "cpu_percent": self._cpu_percent(),
                    "memory_total_bytes": mem.get("MemTotal"),
                    "memory_available_bytes": mem.get("MemAvailable"),
                    "disk_total_bytes": root.total,
                    "disk_free_bytes": root.free,
                    "data_total_bytes": data.total,
                    "data_free_bytes": data.free,
                },
                "archiver": {
                    "started_at": self.started_at,
                    "channel": self.channel,
                    "live": self.live,
                    "live_viewers": self.live_viewers,
                },
                "task": task,
                "queue": list(self.queue),
                "transfers": list(self.transfers),
                "failures": self.state.failures(),
                "errors": list(self.errors),
            }

    def publish(self):
        try:
            self.site.post_status(self.snapshot())
        except Exception:
            log.exception("Status report failed")

    def loop(self):
        while True:
            self.publish()
            time.sleep(15)


class StatusLogHandler(logging.Handler):
    def __init__(self, status):
        super().__init__(level=logging.ERROR)
        self.status = status

    def emit(self, record):
        try:
            self.status.note_error(self.format(record))
        except Exception:
            pass
