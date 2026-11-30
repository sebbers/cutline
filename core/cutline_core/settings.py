from __future__ import annotations

from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Configuration from CUTLINE_* environment variables (or a .env file)."""

    model_config = SettingsConfigDict(env_prefix="CUTLINE_", env_file=".env", extra="ignore")

    database_url: str = "postgresql://cutline:cutline@localhost:5435/cutline"
    db_pool_min_size: int = 1
    db_pool_max_size: int = 10

    s3_endpoint_url: str = "http://localhost:9010"
    s3_region: str = "us-east-1"
    s3_bucket: str = "cutline-media"
    s3_access_key: str = "cutline"
    s3_secret_key: str = "cutline-secret"
    # Host used in presigned URLs the browser fetches, when it differs from the endpoint the
    # api reaches (e.g. api in a container talks to http://minio:9000, the browser to localhost).
    s3_public_endpoint_url: str | None = None
    # MinIO needs path-style addressing; Tigris and AWS work with either.
    s3_force_path_style: bool = True

    public_base_url: str = "http://localhost:5173"

    max_upload_bytes: int = 500 * 1024 * 1024
    max_duration_ms: int = 60 * 60 * 1000
    allowed_upload_mimes: list[str] = [
        "video/mp4",
        "video/quicktime",
        "audio/mp4",
        "audio/x-m4a",
        "audio/mpeg",
        "audio/wav",
        "audio/x-wav",
        "audio/wave",
    ]
    # S3 needs >= 5 MiB for every part except the last, and allows at most 10000 parts.
    upload_part_size_bytes: int = 16 * 1024 * 1024
    upload_url_expires_s: int = 3600
    playback_url_expires_s: int = 6 * 60 * 60
    # An upload must be completed within this long of starting it.
    upload_expires_s: int = 24 * 60 * 60

    magic_link_ttl_s: int = 15 * 60
    # At most this many links per address per window; extra requests still answer 202.
    magic_link_rate_limit: int = 5
    magic_link_rate_window_s: int = 15 * 60
    # Path of the web page that receives ?token=... and calls POST /v1/auth/verify.
    magic_link_path: str = "/auth/verify"
    session_ttl_s: int = 30 * 24 * 60 * 60
    # Set true anywhere served over https (Fly). False only so local http dev works.
    session_cookie_secure: bool = False

    whisper_model: str = "small.en"
    whisper_compute_type: str = "int8"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
