"""Create the end-to-end tests' database and bucket if they are missing. `make e2e` runs it.

    uv run python scripts/e2e_prepare.py

Idempotent. The database (default `cutline_e2e`, from E2E_DATABASE_URL) is created next
to the dev database on the same Postgres; Playwright migrates it when it starts the api.
The bucket (default `cutline-e2e`, from E2E_BUCKET) is created on the same MinIO. Browser
CORS for the E2E web origin is MinIO server config (`mc admin config set ... api
cors_allow_origin=...`), which the S3 API can't set: see the README, "End-to-end tests".
"""

from __future__ import annotations

import asyncio
import os
import sys
from urllib.parse import urlsplit, urlunsplit

import asyncpg
import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

DATABASE_URL = os.environ.get("E2E_DATABASE_URL", "postgresql://cutline:cutline@localhost:5435/cutline_e2e")
S3_ENDPOINT = os.environ.get("E2E_S3_ENDPOINT", "http://localhost:9010")
BUCKET = os.environ.get("E2E_BUCKET", "cutline-e2e")
S3_ACCESS_KEY = os.environ.get("CUTLINE_S3_ACCESS_KEY", "cutline")
S3_SECRET_KEY = os.environ.get("CUTLINE_S3_SECRET_KEY", "cutline-secret")


async def ensure_database(url: str) -> None:
    parts = urlsplit(url)
    name = parts.path.lstrip("/")
    if not name.replace("_", "").isalnum():
        raise SystemExit(f"refusing an unusual database name: {name!r}")
    admin = await asyncpg.connect(urlunsplit(parts._replace(path="/postgres")), timeout=10)
    try:
        if await admin.fetchval("SELECT 1 FROM pg_database WHERE datname = $1", name):
            print(f"database {name} exists")
            return
        await admin.execute(f'CREATE DATABASE "{name}"')
        print(f"database {name} created")
    finally:
        await admin.close()


def ensure_bucket() -> None:
    s3 = boto3.client(
        "s3",
        endpoint_url=S3_ENDPOINT,
        aws_access_key_id=S3_ACCESS_KEY,
        aws_secret_access_key=S3_SECRET_KEY,
        region_name="us-east-1",
        config=Config(
            s3={"addressing_style": "path"}, connect_timeout=5, read_timeout=10, retries={"max_attempts": 2}
        ),
    )
    try:
        s3.head_bucket(Bucket=BUCKET)
        print(f"bucket {BUCKET} exists")
    except ClientError:
        s3.create_bucket(Bucket=BUCKET)
        print(f"bucket {BUCKET} created")


def main() -> int:
    asyncio.run(ensure_database(DATABASE_URL))
    ensure_bucket()
    return 0


if __name__ == "__main__":
    sys.exit(main())
