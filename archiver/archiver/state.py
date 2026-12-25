import sqlite3
import threading
from pathlib import Path


class State:
    """Local record of archive attempts so failing VODs are retried a limited number of times."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.lock = threading.Lock()
        self.db.execute(
            """CREATE TABLE IF NOT EXISTS attempts (
                 vod_id TEXT PRIMARY KEY,
                 attempts INTEGER NOT NULL DEFAULT 0,
                 last_error TEXT,
                 updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
               )"""
        )
        self.db.commit()

    def attempts(self, vod_id: str) -> int:
        with self.lock:
            row = self.db.execute("SELECT attempts FROM attempts WHERE vod_id = ?", (vod_id,)).fetchone()
        return row[0] if row else 0

    def record_failure(self, vod_id: str, error: str) -> None:
        with self.lock:
            self.db.execute(
                """INSERT INTO attempts (vod_id, attempts, last_error) VALUES (?, 1, ?)
                   ON CONFLICT(vod_id) DO UPDATE SET attempts = attempts + 1, last_error = excluded.last_error,
                   updated_at = CURRENT_TIMESTAMP""",
                (vod_id, error[:2000]),
            )
            self.db.commit()

    def clear(self, vod_id: str) -> None:
        with self.lock:
            self.db.execute("DELETE FROM attempts WHERE vod_id = ?", (vod_id,))
            self.db.commit()

    def failures(self) -> list:
        with self.lock:
            rows = self.db.execute(
                "SELECT vod_id, attempts, last_error, updated_at FROM attempts ORDER BY updated_at DESC LIMIT 30"
            ).fetchall()
        return [
            {"id": row[0], "attempts": row[1], "error": row[2] or "", "updated_at": row[3]}
            for row in rows
        ]
