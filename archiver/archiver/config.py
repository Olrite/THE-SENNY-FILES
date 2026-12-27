import os
from dataclasses import dataclass
from pathlib import Path


def _required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"Missing required environment variable: {name}")
    return value


def _bool(name: str, default: bool) -> bool:
    return os.environ.get(name, str(default)).strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Config:
    channel: str
    twitch_client_id: str
    twitch_client_secret: str
    site_url: str
    ingest_token: str
    b2_endpoint: str
    b2_bucket: str
    b2_key_id: str
    b2_application_key: str
    data_dir: Path
    max_height: int
    poll_seconds: int
    live_poll_seconds: int
    vod_check_seconds: int
    backfill: bool
    max_attempts: int
    delete_local_after_upload: bool
    downscale_after_days: int
    downscale_height: int

    @classmethod
    def from_env(cls) -> "Config":
        return cls(
            channel=os.environ.get("CHANNEL", "sennyk4").strip().lower(),
            twitch_client_id=_required("TWITCH_CLIENT_ID"),
            twitch_client_secret=_required("TWITCH_CLIENT_SECRET"),
            site_url=_required("SITE_URL").rstrip("/"),
            ingest_token=_required("INGEST_TOKEN"),
            b2_endpoint=_required("B2_ENDPOINT").rstrip("/"),
            b2_bucket=_required("B2_BUCKET"),
            b2_key_id=_required("B2_KEY_ID"),
            b2_application_key=_required("B2_APPLICATION_KEY"),
            data_dir=Path(os.environ.get("DATA_DIR", "/data")),
            max_height=int(os.environ.get("MAX_HEIGHT", "1080")),
            poll_seconds=int(os.environ.get("POLL_SECONDS", "120")),
            live_poll_seconds=int(os.environ.get("LIVE_POLL_SECONDS", "15")),
            vod_check_seconds=int(os.environ.get("VOD_CHECK_SECONDS", "600")),
            backfill=_bool("BACKFILL", True),
            max_attempts=int(os.environ.get("MAX_ATTEMPTS", "5")),
            delete_local_after_upload=_bool("DELETE_LOCAL_AFTER_UPLOAD", True),
            downscale_after_days=int(os.environ.get("DOWNSCALE_AFTER_DAYS", "90")),
            downscale_height=int(os.environ.get("DOWNSCALE_HEIGHT", "720")),
        )
