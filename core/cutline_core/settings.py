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

    public_base_url: str = "http://localhost:5173"
    session_cookie_name: str = "cutline_session"

    max_upload_bytes: int = 500 * 1024 * 1024
    max_duration_ms: int = 60 * 60 * 1000

    whisper_model: str = "small.en"
    whisper_compute_type: str = "int8"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
