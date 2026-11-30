"""S3 implementation of cutline_core.storage.Storage (MinIO locally, Tigris on Fly). Owned by Track A.

boto3 run through `asyncio.to_thread`, rather than aioboto3, because:
- moto mocks boto3 in-process, so the tests need no server; aioboto3 needs moto's server mode;
- boto3-stubs gives full types under mypy --strict;
- the api makes a handful of S3 calls per upload (the bytes go browser -> bucket directly),
  so a thread per call costs nothing that matters, and the worker's large transfers use
  boto3's managed multipart transfer either way.

Presigning is local computation (no network), so it runs inline. It uses a second client
configured with the public endpoint, because the host the browser reaches can differ from
the one the api uses (a container network name vs localhost, or an internal Fly address).
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import Sequence
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import quote

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from cutline_core.settings import Settings
from cutline_core.storage import CompletedPart, ObjectInfo

if TYPE_CHECKING:
    from mypy_boto3_s3.client import S3Client

_MISSING = {"404", "NoSuchKey", "NotFound"}
_UNSAFE_FILENAME = re.compile(r"[^A-Za-z0-9._ -]+")


def _content_disposition(filename: str) -> str:
    """attachment; with an ASCII fallback and the exact name in RFC 6266 filename*."""
    fallback = _UNSAFE_FILENAME.sub("_", filename).strip() or "download"
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename, safe='')}"


class S3Storage:
    def __init__(
        self,
        *,
        bucket: str,
        endpoint_url: str | None,
        region: str,
        access_key: str,
        secret_key: str,
        public_endpoint_url: str | None = None,
        force_path_style: bool = True,
        connect_timeout_s: float = 5.0,
        read_timeout_s: float = 60.0,
        max_attempts: int = 3,
        max_pool_connections: int = 32,
    ) -> None:
        self.bucket = bucket
        config = Config(
            signature_version="s3v4",
            s3={"addressing_style": "path" if force_path_style else "auto"},
            connect_timeout=connect_timeout_s,
            read_timeout=read_timeout_s,
            retries={"total_max_attempts": max_attempts, "mode": "standard"},
            max_pool_connections=max_pool_connections,
        )

        def make(endpoint: str | None) -> S3Client:
            return boto3.client(
                "s3",
                endpoint_url=endpoint,
                region_name=region,
                aws_access_key_id=access_key,
                aws_secret_access_key=secret_key,
                config=config,
            )

        self._client = make(endpoint_url)
        self._presigner = make(public_endpoint_url) if public_endpoint_url else self._client

    @classmethod
    def from_settings(cls, settings: Settings) -> S3Storage:
        return cls(
            bucket=settings.s3_bucket,
            endpoint_url=settings.s3_endpoint_url or None,
            region=settings.s3_region,
            access_key=settings.s3_access_key,
            secret_key=settings.s3_secret_key,
            public_endpoint_url=settings.s3_public_endpoint_url,
            force_path_style=settings.s3_force_path_style,
            connect_timeout_s=settings.s3_connect_timeout_s,
            read_timeout_s=settings.s3_read_timeout_s,
            max_attempts=settings.s3_max_attempts,
            max_pool_connections=settings.s3_max_pool_connections,
        )

    async def create_multipart_upload(self, key: str, *, content_type: str) -> str:
        resp = await asyncio.to_thread(
            self._client.create_multipart_upload, Bucket=self.bucket, Key=key, ContentType=content_type
        )
        return resp["UploadId"]

    async def presign_upload_part(
        self, key: str, *, upload_id: str, part_number: int, expires_s: int = 3600
    ) -> str:
        return self._presigner.generate_presigned_url(
            "upload_part",
            Params={"Bucket": self.bucket, "Key": key, "UploadId": upload_id, "PartNumber": part_number},
            ExpiresIn=expires_s,
        )

    async def complete_multipart_upload(
        self, key: str, *, upload_id: str, parts: Sequence[CompletedPart]
    ) -> None:
        ordered = sorted(parts, key=lambda p: p.part_number)
        await asyncio.to_thread(
            self._client.complete_multipart_upload,
            Bucket=self.bucket,
            Key=key,
            UploadId=upload_id,
            MultipartUpload={"Parts": [{"PartNumber": p.part_number, "ETag": p.etag} for p in ordered]},
        )

    async def abort_multipart_upload(self, key: str, *, upload_id: str) -> None:
        try:
            await asyncio.to_thread(
                self._client.abort_multipart_upload, Bucket=self.bucket, Key=key, UploadId=upload_id
            )
        except ClientError as exc:
            if exc.response.get("Error", {}).get("Code") != "NoSuchUpload":
                raise

    async def presign_get(
        self, key: str, *, expires_s: int = 3600, download_filename: str | None = None
    ) -> str:
        params: dict[str, str] = {"Bucket": self.bucket, "Key": key}
        if download_filename is not None:
            params["ResponseContentDisposition"] = _content_disposition(download_filename)
        return self._presigner.generate_presigned_url("get_object", Params=params, ExpiresIn=expires_s)

    async def head(self, key: str) -> ObjectInfo | None:
        try:
            resp = await asyncio.to_thread(self._client.head_object, Bucket=self.bucket, Key=key)
        except ClientError as exc:
            if str(exc.response.get("Error", {}).get("Code")) in _MISSING:
                return None
            raise
        return ObjectInfo(size_bytes=int(resp["ContentLength"]), content_type=resp.get("ContentType"))

    async def download_to_file(self, key: str, path: Path) -> None:
        await asyncio.to_thread(self._client.download_file, self.bucket, key, str(path))

    async def upload_file(self, path: Path, key: str, *, content_type: str) -> None:
        await asyncio.to_thread(
            self._client.upload_file, str(path), self.bucket, key, ExtraArgs={"ContentType": content_type}
        )

    async def put_bytes(self, key: str, data: bytes, *, content_type: str) -> None:
        await asyncio.to_thread(
            self._client.put_object, Bucket=self.bucket, Key=key, Body=data, ContentType=content_type
        )

    async def get_bytes(self, key: str) -> bytes:
        resp = await asyncio.to_thread(self._client.get_object, Bucket=self.bucket, Key=key)
        body = resp["Body"]
        try:
            return await asyncio.to_thread(body.read)
        finally:
            body.close()

    async def delete(self, key: str) -> None:
        await asyncio.to_thread(self._client.delete_object, Bucket=self.bucket, Key=key)
