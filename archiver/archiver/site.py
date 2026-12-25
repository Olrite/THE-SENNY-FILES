import requests


class SiteClient:
    """Talks to the Cloudflare Worker's bearer-token protected ingest API."""

    def __init__(self, base_url: str, token: str):
        self.base_url = base_url
        self.session = requests.Session()
        self.session.headers["Authorization"] = f"Bearer {token}"

    def archived_ids(self) -> set:
        res = self.session.get(f"{self.base_url}/api/ingest/vod-ids", timeout=30)
        res.raise_for_status()
        return set(res.json()["ids"])

    def post_sample(self, sample: dict) -> None:
        res = self.session.post(f"{self.base_url}/api/ingest/sample", json=sample, timeout=30)
        res.raise_for_status()

    def sync_twitch_vods(self, videos: list, complete: bool) -> None:
        res = self.session.post(
            f"{self.base_url}/api/ingest/twitch-vods", json={"videos": videos, "complete": complete}, timeout=60
        )
        res.raise_for_status()

    def post_vod(self, payload: dict) -> None:
        res = self.session.post(f"{self.base_url}/api/ingest/vod", json=payload, timeout=120)
        res.raise_for_status()

    def chat_backfill(self) -> list:
        res = self.session.get(f"{self.base_url}/api/ingest/chat-backfill", timeout=30)
        res.raise_for_status()
        return res.json().get("vods") or []

    def post_chat_stats(self, vod_id: str, chat: dict, chat_key: str | None) -> None:
        res = self.session.post(
            f"{self.base_url}/api/ingest/vod/{vod_id}/chat",
            json={"chat": chat, "chat_key": chat_key},
            timeout=120,
        )
        res.raise_for_status()

    def downscale_candidates(self) -> dict:
        res = self.session.get(f"{self.base_url}/api/ingest/downscale-candidates", timeout=30)
        res.raise_for_status()
        return res.json()

    def mark_downscaled(self, vod_id: str, info: dict) -> None:
        res = self.session.post(f"{self.base_url}/api/ingest/vod/{vod_id}/downscaled", json=info, timeout=30)
        res.raise_for_status()

    def post_status(self, payload: dict) -> None:
        res = self.session.post(f"{self.base_url}/api/ingest/status", json=payload, timeout=30)
        res.raise_for_status()
