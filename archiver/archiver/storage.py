import logging
from pathlib import Path

import boto3
from boto3.s3.transfer import TransferConfig
from botocore.config import Config as BotoConfig

log = logging.getLogger(__name__)

# B2 allows up to 10,000 parts; 100 MB parts covers files up to ~1 TB.
TRANSFER = TransferConfig(multipart_threshold=100 * 1024**2, multipart_chunksize=100 * 1024**2, max_concurrency=8)


class B2Storage:
    def __init__(self, endpoint: str, bucket: str, key_id: str, application_key: str):
        self.bucket = bucket
        self.s3 = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=key_id,
            aws_secret_access_key=application_key,
            config=BotoConfig(
                retries={"max_attempts": 10, "mode": "adaptive"},
                # B2 closes the connection when boto3 sends the default AWS checksum headers.
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                s3={"addressing_style": "path"},
            ),
        )

    def upload(self, path: Path, key: str, content_type: str, content_encoding: str = None) -> None:
        extra = {"ContentType": content_type}
        if content_encoding:
            extra["ContentEncoding"] = content_encoding
        size_mb = path.stat().st_size / 1024**2
        log.info("Uploading %s (%.1f MB) to b2://%s/%s", path.name, size_mb, self.bucket, key)
        self.s3.upload_file(str(path), self.bucket, key, ExtraArgs=extra, Config=TRANSFER)

    def download(self, key: str, path: Path) -> None:
        log.info("Downloading b2://%s/%s", self.bucket, key)
        self.s3.download_file(self.bucket, key, str(path), Config=TRANSFER)
