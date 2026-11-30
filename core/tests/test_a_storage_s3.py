"""S3Storage against moto (in-process), plus one round trip against a real MinIO.

The MinIO test is skipped when nothing listens on localhost:9010 (`make up` starts it).
"""

from __future__ import annotations

import socket
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import boto3
import httpx
import pytest
from botocore.exceptions import ClientError
from moto import mock_aws

from cutline_core.settings import Settings
from cutline_core.storage import CompletedPart, Storage
from cutline_core.storage_s3 import S3Storage

BUCKET = "cutline-test"
MiB = 1024 * 1024


@pytest.fixture
def moto_storage() -> Iterator[S3Storage]:
    with mock_aws():
        boto3.client("s3", region_name="us-east-1").create_bucket(Bucket=BUCKET)
        yield S3Storage(
            bucket=BUCKET,
            endpoint_url=None,
            region="us-east-1",
            access_key="test",
            secret_key="test",
            public_endpoint_url="https://media.example.com",
        )


def test_it_satisfies_the_protocol(moto_storage: S3Storage) -> None:
    storage: Storage = moto_storage
    assert storage is moto_storage


async def test_multipart_upload_round_trip(moto_storage: S3Storage, tmp_path: Path) -> None:
    s = moto_storage
    key = f"media/{uuid4()}/{uuid4()}"
    upload_id = await s.create_multipart_upload(key, content_type="audio/mpeg")
    url = await s.presign_upload_part(key, upload_id=upload_id, part_number=2, expires_s=600)
    q = parse_qs(urlsplit(url).query)
    assert q["uploadId"] == [upload_id] and q["partNumber"] == ["2"] and q["X-Amz-Expires"] == ["600"]

    # Upload the parts as a browser would (moto intercepts boto3, not raw HTTP, so use the client).
    first, second = b"a" * (5 * MiB), b"tail"
    parts = []
    for n, data in ((1, first), (2, second)):
        resp = s._client.upload_part(Bucket=BUCKET, Key=key, UploadId=upload_id, PartNumber=n, Body=data)
        parts.append(CompletedPart(part_number=n, etag=resp["ETag"]))
    await s.complete_multipart_upload(key, upload_id=upload_id, parts=list(reversed(parts)))

    info = await s.head(key)
    assert info is not None
    assert info.size_bytes == len(first) + len(second) and info.content_type == "audio/mpeg"
    assert await s.get_bytes(key) == first + second
    out = tmp_path / "out.bin"
    await s.download_to_file(key, out)
    assert out.read_bytes() == first + second


async def test_small_objects_head_delete(moto_storage: S3Storage, tmp_path: Path) -> None:
    s = moto_storage
    assert await s.head("missing") is None
    await s.put_bytes("peaks/1", b"\x00\x01", content_type="application/octet-stream")
    assert await s.get_bytes("peaks/1") == b"\x00\x01"
    src = tmp_path / "in.vtt"
    src.write_text("WEBVTT\n")
    await s.upload_file(src, "exports/1.vtt", content_type="text/vtt")
    info = await s.head("exports/1.vtt")
    assert info is not None and info.content_type == "text/vtt"
    await s.delete("exports/1.vtt")
    await s.delete("exports/1.vtt")  # missing is not an error
    assert await s.head("exports/1.vtt") is None


async def test_abort_is_idempotent(moto_storage: S3Storage) -> None:
    s = moto_storage
    upload_id = await s.create_multipart_upload("media/x", content_type="video/mp4")
    await s.abort_multipart_upload("media/x", upload_id=upload_id)
    await s.abort_multipart_upload("media/x", upload_id=upload_id)
    assert s._client.list_multipart_uploads(Bucket=BUCKET).get("Uploads", []) == []


async def test_complete_with_a_bad_etag_raises(moto_storage: S3Storage) -> None:
    s = moto_storage
    upload_id = await s.create_multipart_upload("media/y", content_type="video/mp4")
    s._client.upload_part(Bucket=BUCKET, Key="media/y", UploadId=upload_id, PartNumber=1, Body=b"z")
    with pytest.raises(ClientError):
        await s.complete_multipart_upload(
            "media/y", upload_id=upload_id, parts=[CompletedPart(part_number=1, etag='"wrong"')]
        )


async def test_presigned_urls_use_the_public_endpoint_and_path_style(moto_storage: S3Storage) -> None:
    url = await moto_storage.presign_get("media/a b", expires_s=60, download_filename='Épisode 1 "cut".mp4')
    parts = urlsplit(url)
    assert f"{parts.scheme}://{parts.netloc}" == "https://media.example.com"
    assert parts.path == f"/{BUCKET}/media/a%20b"  # path style: bucket in the path
    disposition = parse_qs(parts.query)["response-content-disposition"][0]
    assert disposition.startswith('attachment; filename="')
    assert "filename*=UTF-8''%C3%89pisode%201%20%22cut%22.mp4" in disposition
    assert '"cut"' not in disposition.split(";")[1]  # no raw quote in the ASCII fallback


def test_from_settings() -> None:
    s = S3Storage.from_settings(
        Settings(s3_endpoint_url="http://minio:9000", s3_public_endpoint_url="http://localhost:9010")
    )
    assert s._client.meta.endpoint_url == "http://minio:9000"
    assert s._presigner.meta.endpoint_url == "http://localhost:9010"
    cfg: Any = s._client.meta.config
    assert (cfg.connect_timeout, cfg.read_timeout, cfg.max_pool_connections) == (5.0, 60.0, 32)
    assert cfg.retries == {"total_max_attempts": 3, "mode": "standard"}
    same = S3Storage.from_settings(Settings(s3_endpoint_url="http://localhost:9010"))
    assert same._presigner is same._client


def _minio_up() -> bool:
    try:
        with socket.create_connection(("localhost", 9010), timeout=0.5):
            return True
    except OSError:
        return False


@pytest.mark.skipif(not _minio_up(), reason="MinIO is not running on localhost:9010 (`make up`)")
async def test_minio_presigned_multipart_upload() -> None:
    """The real path: the 'browser' PUTs to presigned part URLs, then the api completes."""
    s = S3Storage.from_settings(Settings())
    key = f"test/{uuid4()}"
    upload_id = await s.create_multipart_upload(key, content_type="audio/wav")
    data = [b"x" * (5 * MiB), b"end"]
    parts = []
    async with httpx.AsyncClient(timeout=30) as http:
        for n, chunk in enumerate(data, start=1):
            url = await s.presign_upload_part(key, upload_id=upload_id, part_number=n)
            r = await http.put(url, content=chunk)
            assert r.status_code == 200, r.text
            parts.append(CompletedPart(part_number=n, etag=r.headers["etag"]))
        await s.complete_multipart_upload(key, upload_id=upload_id, parts=parts)
        info = await s.head(key)
        assert info is not None and info.size_bytes == len(data[0]) + len(data[1])
        r = await http.get(await s.presign_get(key))
        assert r.status_code == 200 and r.content == b"".join(data)
    await s.delete(key)
    assert await s.head(key) is None
