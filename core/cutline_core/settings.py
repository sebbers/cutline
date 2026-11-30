from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Configuration from CUTLINE_* environment variables (or a .env file)."""

    model_config = SettingsConfigDict(env_prefix="CUTLINE_", env_file=".env", extra="ignore")

    # "prod" on Fly. The api refuses to start with a dev-only email backend in prod.
    env: Literal["dev", "test", "prod"] = "dev"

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
    s3_connect_timeout_s: float = 5.0
    s3_read_timeout_s: float = 60.0
    s3_max_attempts: int = 3
    # >= the default asyncio.to_thread pool (min(32, cpu + 4)), so threads never wait on a socket.
    s3_max_pool_connections: int = 32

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
    # How long a request may hold the "completing" claim on an upload before another
    # request may take it over (covers every S3 retry and timeout of one completion).
    upload_complete_claim_ttl_s: int = 10 * 60
    # Largest request body the api accepts (see cutline_api.deps.BodySizeLimit).
    max_request_body_bytes: int = 2 * 1024 * 1024

    magic_link_ttl_s: int = 15 * 60
    # At most this many links per address per window; extra requests still answer 202.
    magic_link_rate_limit: int = 5
    magic_link_rate_window_s: int = 15 * 60
    # Per client IP (per api process), answered with 429.
    magic_link_ip_rate_limit: int = 20
    # Across all addresses (all processes, counted in Postgres). Extra requests answer 202.
    magic_link_global_rate_limit: int = 1000
    # Read the client IP from Fly-Client-IP / X-Forwarded-For. Only behind a proxy that sets them.
    trust_proxy: bool = False
    # Path of the web page that receives ?token=... and calls POST /v1/auth/verify.
    magic_link_path: str = "/auth/verify"
    session_ttl_s: int = 30 * 24 * 60 * 60
    # Browsers accept Secure cookies on http://localhost, so this stays true in local dev too.
    # Set false only for a plain-http host that is not localhost.
    session_cookie_secure: bool = True
    # "log" writes sign-in links to the log (dev only); "outbox" writes each one as a JSON file
    # into `email_outbox_dir` (the browser end-to-end tests read them; dev and test only);
    # "none" means no provider is configured yet (sign-in answers 503). A real provider
    # arrives in Phase 5.
    email_backend: Literal["log", "outbox", "none"] = "log"
    email_outbox_dir: str | None = None

    whisper_model: str = "small.en"
    whisper_compute_type: str = "int8"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
