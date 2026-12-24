import logging
import re
import threading
import time

import requests

log = logging.getLogger(__name__)

HELIX = "https://api.twitch.tv/helix"


def parse_twitch_duration(value: str) -> int:
    """Convert Helix durations like '3h2m15s' to seconds."""
    total = 0
    for amount, unit in re.findall(r"(\d+)([hms])", value or ""):
        total += int(amount) * {"h": 3600, "m": 60, "s": 1}[unit]
    return total


class TwitchClient:
    """Helix API client using an app access token (client credentials flow)."""

    def __init__(self, client_id: str, client_secret: str):
        self.client_id = client_id
        self.client_secret = client_secret
        self._token = None
        self._token_expires = 0.0
        self._lock = threading.Lock()
        self.session = requests.Session()

    def _get_token(self, force: bool = False) -> str:
        with self._lock:
            if force or not self._token or time.time() > self._token_expires - 300:
                res = self.session.post(
                    "https://id.twitch.tv/oauth2/token",
                    data={
                        "client_id": self.client_id,
                        "client_secret": self.client_secret,
                        "grant_type": "client_credentials",
                    },
                    timeout=30,
                )
                res.raise_for_status()
                body = res.json()
                self._token = body["access_token"]
                self._token_expires = time.time() + body["expires_in"]
            return self._token

    def get(self, path: str, params=None) -> dict:
        for attempt in range(2):
            res = self.session.get(
                f"{HELIX}{path}",
                params=params,
                headers={"Client-Id": self.client_id, "Authorization": f"Bearer {self._get_token(force=attempt > 0)}"},
                timeout=30,
            )
            if res.status_code == 401 and attempt == 0:
                continue
            if res.status_code == 429:
                reset = float(res.headers.get("Ratelimit-Reset", time.time() + 5))
                time.sleep(max(1.0, reset - time.time()))
                continue
            res.raise_for_status()
            return res.json()
        res.raise_for_status()
        return res.json()

    def get_user(self, login: str) -> dict:
        data = self.get("/users", {"login": login})["data"]
        if not data:
            raise RuntimeError(f"Twitch user {login!r} not found")
        return data[0]

    def get_live_stream(self, user_id: str):
        data = self.get("/streams", {"user_id": user_id, "type": "live"})["data"]
        return data[0] if data else None

    def get_archives(self, user_id: str) -> list:
        """Every past broadcast still on Twitch, newest first."""
        videos, cursor = [], None
        while True:
            params = {"user_id": user_id, "type": "archive", "first": 100}
            if cursor:
                params["after"] = cursor
            body = self.get("/videos", params)
            videos.extend(body["data"])
            cursor = body.get("pagination", {}).get("cursor")
            if not cursor or not body["data"]:
                return videos
