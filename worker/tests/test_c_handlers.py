"""The probe, peaks and transcribe handlers against real Postgres (Track C).

queue.enqueue and queue.publish_event belong to Track B, so they are replaced by
recording fakes. Storage is InMemoryStorage. Handlers are called directly with a
hand-built JobContext (the runner is Track B's).
"""

from __future__ import annotations

import asyncio
import json
import os
import struct
import subprocess
import threading
import uuid
from collections.abc import AsyncIterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import asyncpg
import numpy as np
import numpy.typing as npt
import pytest

from cutline_core import queue
from cutline_core.media import MediaCheckError
from cutline_core.models.events import ServerEvent
from cutline_core.models.jobs import JobKind
from cutline_core.queries import media_worker, transcripts
from cutline_core.queue import ClaimedJob, JobContext, PermanentJobError
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_worker.handlers import HANDLERS, on_dead
from cutline_worker.peaks import compute_peaks, parse_peaks, peaks_handler, peaks_key
from cutline_worker.probe import probe_handler
from cutline_worker.transcribe import (
    ChunkTranscript,
    RawWord,
    decode_pcm,
    make_transcribe_handler,
    validate_words,
)

pytestmark = pytest.mark.db

FIXTURES = Path(__file__).parent / "fixtures"
NOTIFY_LIMIT = 8000


# --- recording fakes for Track B's queue functions ---------------------------------


@dataclass
class Recorder:
    enqueued: list[dict[str, Any]] = field(default_factory=list)
    events: list[tuple[uuid.UUID, ServerEvent, bool]] = field(default_factory=list)

    def media_events(self) -> list[ServerEvent]:
        """Media events only: transcription also publishes progress JobEvents."""
        return [ev for _, ev, _ in self.events if ev.root.type == "media"]

    def states(self) -> list[str]:
        out: list[str] = []
        for _, ev, _ in self.events:
            payload = ev.root
            if payload.type == "media":  # the real queue.fail also publishes job events
                out.append(payload.media.state)
        return out


@pytest.fixture
def rec(monkeypatch: pytest.MonkeyPatch) -> Recorder:
    r = Recorder()

    async def fake_enqueue(conn: asyncpg.Connection, **kw: Any) -> uuid.UUID:
        r.enqueued.append({**kw, "in_tx": conn.is_in_transaction()})
        return uuid.uuid4()

    async def fake_publish(conn: asyncpg.Connection, user_id: uuid.UUID, event: ServerEvent) -> None:
        # The real one NOTIFYs; the payload must stay under Postgres' 8000-byte limit.
        payload = json.dumps({"user_id": str(user_id), "event": event.model_dump(mode="json")})
        assert len(payload.encode()) < NOTIFY_LIMIT
        r.events.append((user_id, event, conn.is_in_transaction()))

    monkeypatch.setattr(queue, "enqueue", fake_enqueue)
    monkeypatch.setattr(queue, "publish_event", fake_publish)
    return r


# --- database rows -----------------------------------------------------------------


@pytest.fixture
async def pool() -> AsyncIterator[asyncpg.Pool]:
    p = await asyncpg.create_pool(get_settings().database_url, min_size=1, max_size=4)
    assert p is not None
    try:
        yield p
    finally:
        await p.close()


@dataclass
class World:
    pool: asyncpg.Pool
    storage: InMemoryStorage
    user_id: uuid.UUID
    project_id: uuid.UUID
    media_id: uuid.UUID
    storage_key: str

    def ctx(
        self, kind: JobKind, job_id: uuid.UUID, *, attempts: int = 1, settings: Settings | None = None
    ) -> JobContext:
        job = ClaimedJob(
            id=job_id,
            kind=kind,
            payload={"media_id": str(self.media_id)},
            attempts=attempts,
            max_attempts=3,
            project_id=self.project_id,
        )
        return JobContext(
            job=job, pool=self.pool, storage=self.storage, settings=settings or Settings(), worker_id="test"
        )

    async def job(self, kind: JobKind) -> uuid.UUID:
        """A running jobs row held by worker "test" (handlers fence on it with assert_held)."""
        job_id: uuid.UUID = await self.pool.fetchval(
            """INSERT INTO jobs (kind, project_id, payload, state, attempts, max_attempts, locked_by,
                                 lease_until)
               VALUES ($1, $2, $3::jsonb, 'running', 1, 3, 'test', now() + interval '1 hour')
               RETURNING id""",
            kind,
            self.project_id,
            json.dumps({"media_id": str(self.media_id)}),
        )
        return job_id

    async def media(self) -> media_worker.MediaRow:
        async with self.pool.acquire() as conn:
            row = await media_worker.get_media(conn, self.media_id)
        assert row is not None
        return row

    async def set_state(self, state: str, **fields: Any) -> None:
        sets = ", ".join(f"{k} = ${i + 3}" for i, k in enumerate(fields))
        await self.pool.execute(
            f"UPDATE media SET state = $2{', ' + sets if sets else ''} WHERE id = $1",
            self.media_id,
            state,
            *fields.values(),
        )

    async def transcript_count(self) -> int:
        n: int = await self.pool.fetchval(
            "SELECT count(*) FROM transcripts WHERE media_id = $1", self.media_id
        )
        return n

    async def word_count(self) -> int:
        n: int = await self.pool.fetchval(
            "SELECT count(*) FROM words w JOIN transcripts t ON t.id = w.transcript_id WHERE t.media_id = $1",
            self.media_id,
        )
        return n


async def make_world(pool: asyncpg.Pool, data: bytes, *, mime: str = "audio/mp4") -> World:
    user_id = await pool.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"c-{uuid.uuid4().hex}@example.com"
    )
    project_id = await pool.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'Track C test') RETURNING id", user_id
    )
    key = f"media/{uuid.uuid4()}"
    media_id = await pool.fetchval(
        """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes)
           VALUES ($1, 'uploaded', $2, 'clip.m4a', $3, $4) RETURNING id""",
        project_id,
        key,
        mime,
        len(data),
    )
    storage = InMemoryStorage()
    await storage.put_bytes(key, data, content_type=mime)
    return World(pool, storage, user_id, project_id, media_id, key)


@pytest.fixture
async def speech(pool: asyncpg.Pool) -> AsyncIterator[World]:
    w = await make_world(pool, (FIXTURES / "speech_9s.m4a").read_bytes())
    yield w
    await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


# --- probe -------------------------------------------------------------------------


def test_handlers_are_registered() -> None:
    assert set(HANDLERS) == {"probe", "peaks", "transcribe", "export"}


async def test_probe_writes_fields_and_queues_followups(speech: World, rec: Recorder) -> None:
    await probe_handler(speech.ctx("probe", await speech.job("probe")))
    m = await speech.media()
    assert m.state == "transcribing"
    assert m.duration_ms is not None and abs(m.duration_ms - 9276) <= 30
    assert m.sample_rate == 16000 and m.has_video is False and m.width is None
    assert [(j["kind"], j["dedupe_key"]) for j in rec.enqueued] == [
        ("transcribe", f"transcribe:{speech.media_id}"),
        ("peaks", f"peaks:{speech.media_id}"),
    ]
    assert all(j["in_tx"] for j in rec.enqueued)
    assert all(j["payload"] == {"media_id": str(speech.media_id)} for j in rec.enqueued)
    assert all(j["project_id"] == speech.project_id for j in rec.enqueued)
    assert rec.states() == ["probing", "transcribing"]
    assert all(uid == speech.user_id and in_tx for uid, _, in_tx in rec.events)


async def test_probe_rerun_after_success_only_requeues(speech: World, rec: Recorder) -> None:
    await probe_handler(speech.ctx("probe", await speech.job("probe")))
    rec.enqueued.clear()
    rec.events.clear()
    await probe_handler(speech.ctx("probe", await speech.job("probe")))
    assert (await speech.media()).state == "transcribing"
    assert [j["dedupe_key"] for j in rec.enqueued] == [
        f"transcribe:{speech.media_id}",
        f"peaks:{speech.media_id}",
    ]
    assert rec.media_events() == []


async def test_probe_rerun_after_crash_while_probing(speech: World, rec: Recorder) -> None:
    await speech.set_state("probing")
    await probe_handler(speech.ctx("probe", await speech.job("probe"), attempts=2))
    assert (await speech.media()).state == "transcribing"
    assert rec.states() == ["transcribing"]


async def test_probe_rejects_non_media_whatever_the_client_said(pool: asyncpg.Pool, rec: Recorder) -> None:
    w = await make_world(pool, b"<html>not a video</html>" * 50, mime="video/mp4")
    try:
        with pytest.raises(PermanentJobError, match="isn't a media file"):
            await probe_handler(w.ctx("probe", await w.job("probe")))
        m = await w.media()
        assert m.state == "failed" and m.error == "This file isn't a media file we can read."
        assert m.duration_ms is None
        assert rec.enqueued == []
        assert rec.states() == ["probing", "failed"]
        failed_event = rec.events[-1][1].root
        assert failed_event.type == "media" and failed_event.media.error == m.error
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


async def test_probe_rejects_too_long(speech: World, rec: Recorder) -> None:
    with pytest.raises(PermanentJobError):
        await probe_handler(
            speech.ctx("probe", await speech.job("probe"), settings=Settings(max_duration_ms=5000))
        )
    m = await speech.media()
    assert m.state == "failed" and m.error is not None and "longer than" in m.error
    assert rec.enqueued == []


async def test_probe_checks_size_before_downloading(
    speech: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def no_download(key: str, path: Path) -> None:
        raise AssertionError("downloaded a file that was already known to be too large")

    monkeypatch.setattr(speech.storage, "download_to_file", no_download)
    with pytest.raises(PermanentJobError, match="larger than"):
        await probe_handler(
            speech.ctx("probe", await speech.job("probe"), settings=Settings(max_upload_bytes=1000))
        )
    assert (await speech.media()).state == "failed"


async def test_probe_does_nothing_for_failed_media(speech: World, rec: Recorder) -> None:
    await speech.set_state("failed", error="earlier")
    await probe_handler(speech.ctx("probe", await speech.job("probe")))
    assert (await speech.media()).error == "earlier"
    assert rec.media_events() == [] and rec.enqueued == []


async def test_probe_bad_payload_is_permanent(speech: World) -> None:
    ctx = speech.ctx("probe", await speech.job("probe"))
    bad = JobContext(
        job=ClaimedJob(ctx.job.id, "probe", {"media_id": "nope"}, 1, 3, None),
        pool=ctx.pool,
        storage=ctx.storage,
        settings=ctx.settings,
        worker_id="t",
    )
    with pytest.raises(PermanentJobError):
        await probe_handler(bad)


# --- peaks -------------------------------------------------------------------------


async def test_peaks_uploads_file_and_sets_key_idempotently(speech: World, rec: Recorder) -> None:
    await probe_handler(speech.ctx("probe", await speech.job("probe")))
    rec.events.clear()
    for _ in range(2):
        await peaks_handler(speech.ctx("peaks", await speech.job("peaks")))
    key = peaks_key(speech.media_id)
    m = await speech.media()
    assert m.peaks_key == key and m.state == "transcribing"
    assert [k for k in speech.storage.objects if k.startswith("peaks/")] == [key]
    data, content_type = speech.storage.objects[key]
    assert content_type == "application/octet-stream"
    bucket_ms, count, decoded_ms, pairs = parse_peaks(data)
    assert bucket_ms == 10 and abs(count - 928) <= 2 and abs(decoded_ms - 9276) <= 30
    assert int(pairs[:, 1].max()) > 1000  # there is speech in there
    assert len(rec.events) == 2
    last = rec.events[-1][1].root
    assert last.type == "media" and last.media.peaks_url == f"memory://peaks/{speech.media_id}/v1.bin"


async def test_peaks_skips_failed_media(speech: World, rec: Recorder) -> None:
    await speech.set_state("failed", error="x")
    await peaks_handler(speech.ctx("peaks", await speech.job("peaks")))
    assert (await speech.media()).peaks_key is None
    assert not any(k.startswith("peaks/") for k in speech.storage.objects)


# --- transcribe ----------------------------------------------------------------------


class ScriptedFake:
    """Returns the same words for every chunk; can be told to fail on a given call."""

    model_name = "fake-model"

    def __init__(self, words: list[RawWord], *, fail_on_call: int | None = None) -> None:
        self.words = words
        self.calls = 0
        self.fail_on_call = fail_on_call

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        self.calls += 1
        if self.fail_on_call == self.calls:
            raise RuntimeError("worker killed mid-transcription")
        return ChunkTranscript(words=list(self.words), language="en")


MESSY = [
    RawWord(" The", 0.10, 0.31, 0.95),
    RawWord(" quick", 0.30, 0.62, 0.9),  # overlaps "The"
    RawWord(" brown", 0.62, 0.90, 0.88),
    RawWord(" fox", 1.0, 0.95, 0.7),  # reversed
    RawWord(" ", 1.2, 1.3, 0.5),  # empty
    RawWord(" end", 9.1, 12.0, 0.6),  # runs past the media end
]


async def ready_for_transcribe(w: World) -> None:
    await w.set_state("transcribing", duration_ms=9276, sample_rate=16000, has_video=False)


async def test_transcribe_writes_transcript_then_marks_ready(speech: World, rec: Recorder) -> None:
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    handler = make_transcribe_handler(lambda s: ScriptedFake(MESSY))
    await handler(speech.ctx("transcribe", job_id))

    m = await speech.media()
    assert m.state == "ready"
    async with speech.pool.acquire() as conn:
        rows = await transcripts.list_for_media(conn, speech.media_id)
        assert len(rows) == 1
        t = rows[0]
        assert (t.version, t.model, t.language, t.job_id) == (1, "fake-model", "en", job_id)
        words = await transcripts.get_words(conn, t.id)
    assert [w.text for w in words] == ["The", "quick", "brown", "fox", "end"]
    assert [w.index for w in words] == list(range(5))
    assert words[-1].end_ms == 9276
    validate_words(words, 9276)
    assert rec.states() == ["ready"]


async def test_transcribe_twice_gives_one_transcript(speech: World, rec: Recorder) -> None:
    """C2: the same job running again (after a lost lease, say) adds nothing."""
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    fake = ScriptedFake(MESSY)
    handler = make_transcribe_handler(lambda s: fake)
    await handler(speech.ctx("transcribe", job_id))
    await speech.set_state("transcribing")  # as if the rerun raced in before "ready" landed
    await handler(speech.ctx("transcribe", job_id, attempts=2))
    assert await speech.transcript_count() == 1
    assert await speech.word_count() == 5
    assert fake.calls == 1  # the rerun saw the transcript and didn't transcribe again
    assert (await speech.media()).state == "ready"


@pytest.fixture(scope="module")
def long_mp3() -> bytes:
    """200 s of tone as mp3: long enough for two chunks."""
    return subprocess.run(
        [
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=16000:duration=200",
            "-c:a", "libmp3lame", "-b:a", "16k", "-f", "mp3", "pipe:1",
        ],
        check=True, capture_output=True, timeout=60,
    ).stdout  # fmt: skip


async def test_crash_mid_transcription_leaves_nothing(
    pool: asyncpg.Pool, rec: Recorder, long_mp3: bytes
) -> None:
    """C10: the model dies on the second chunk of a long file. No transcript, not ready."""
    data = long_mp3
    w = await make_world(pool, data)
    try:
        await w.set_state("transcribing", duration_ms=200_000, sample_rate=16000, has_video=False)
        job_id = await w.job("transcribe")
        fake = ScriptedFake(MESSY, fail_on_call=2)
        handler = make_transcribe_handler(lambda s: fake)
        with pytest.raises(RuntimeError, match="killed"):
            await handler(w.ctx("transcribe", job_id))
        assert fake.calls == 2
        assert await w.transcript_count() == 0
        assert (await w.media()).state == "transcribing"
        assert rec.media_events() == []

        # The retry succeeds and produces exactly one transcript.
        fake.fail_on_call = None
        await handler(w.ctx("transcribe", job_id, attempts=2))
        assert await w.transcript_count() == 1
        assert (await w.media()).state == "ready"
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


async def test_crash_while_writing_words_rolls_back_the_transcript(
    speech: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    """C10: the transcript row is inserted, then the word insert dies. Nothing is left."""
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")

    async def broken_copy(self: asyncpg.Connection, *args: Any, **kwargs: Any) -> str:
        raise ConnectionResetError("connection lost while copying words")

    monkeypatch.setattr(asyncpg.Connection, "copy_records_to_table", broken_copy)
    handler = make_transcribe_handler(lambda s: ScriptedFake(MESSY))
    with pytest.raises(ConnectionResetError):
        await handler(speech.ctx("transcribe", job_id))
    assert await speech.transcript_count() == 0
    assert (await speech.media()).state == "transcribing"
    assert rec.media_events() == []


async def test_failure_after_insert_leaves_neither_transcript_nor_ready(
    speech: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    """C10: transcript, words and "ready" commit together. A crash between them leaves nothing."""
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    fake = ScriptedFake(MESSY)
    handler = make_transcribe_handler(lambda s: fake)
    original = media_worker.mark_ready

    async def die(conn: asyncpg.Connection, media_id: uuid.UUID) -> None:
        assert await speech.transcript_count() == 0  # the insert isn't visible outside the tx
        raise RuntimeError("killed after inserting the words")

    monkeypatch.setattr(media_worker, "mark_ready", die)
    with pytest.raises(RuntimeError, match="killed"):
        await handler(speech.ctx("transcribe", job_id))
    assert await speech.transcript_count() == 0 and await speech.word_count() == 0
    assert (await speech.media()).state == "transcribing"
    assert rec.media_events() == []

    monkeypatch.setattr(media_worker, "mark_ready", original)
    await handler(speech.ctx("transcribe", job_id, attempts=2))
    assert await speech.transcript_count() == 1
    assert (await speech.media()).state == "ready"


async def test_rerun_with_existing_transcript_only_marks_ready(speech: World, rec: Recorder) -> None:
    """The fallback path: this job's transcript exists but the media isn't ready."""
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    async with speech.pool.acquire() as conn, conn.transaction():
        await transcripts.insert_with_words(
            conn, media_id=speech.media_id, job_id=job_id, model="m", language=None, words=[]
        )
    fake = ScriptedFake(MESSY)
    await make_transcribe_handler(lambda s: fake)(speech.ctx("transcribe", job_id, attempts=2))
    assert fake.calls == 0 and await speech.transcript_count() == 1
    assert (await speech.media()).state == "ready" and rec.states() == ["ready"]


async def test_last_attempt_failure_marks_media_failed(speech: World, rec: Recorder) -> None:
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    await speech.pool.execute("UPDATE jobs SET attempts = max_attempts WHERE id = $1", job_id)
    handler = make_transcribe_handler(lambda s: ScriptedFake(MESSY, fail_on_call=1))
    with pytest.raises(RuntimeError):
        await handler(speech.ctx("transcribe", job_id, attempts=3))
    # The handler only raises; the runner's fail() dead-letters the job and its on_dead
    # hook fails the media in the same transaction.
    assert (await speech.media()).state == "transcribing"
    async with speech.pool.acquire() as conn:
        await queue.fail(conn, job_id, worker_id="test", error="RuntimeError", on_dead=on_dead)
    m = await speech.media()
    assert m.state == "failed" and m.error == "We couldn't transcribe this file."
    assert await speech.transcript_count() == 0
    assert rec.states() == ["failed"]


async def test_transcribe_skips_failed_media(speech: World, rec: Recorder) -> None:
    await speech.set_state("failed", error="x")
    fake = ScriptedFake(MESSY)
    await make_transcribe_handler(lambda s: fake)(speech.ctx("transcribe", await speech.job("transcribe")))
    assert fake.calls == 0 and await speech.transcript_count() == 0


async def test_second_job_for_same_media_gets_next_version(speech: World, rec: Recorder) -> None:
    """Not a v1 flow, but versions must stay unique if a re-transcribe job is ever added."""
    await ready_for_transcribe(speech)
    handler = make_transcribe_handler(lambda s: ScriptedFake(MESSY))
    await handler(speech.ctx("transcribe", await speech.job("transcribe")))
    await speech.set_state("transcribing")
    await handler(speech.ctx("transcribe", await speech.job("transcribe")))
    async with speech.pool.acquire() as conn:
        rows = await transcripts.list_for_media(conn, speech.media_id)
    assert [r.version for r in rows] == [1, 2]


def _media_event_fields(ev: Mapping[str, Any]) -> set[str]:
    return set(ev["media"])


async def test_events_are_media_events_with_ids_not_transcripts(speech: World, rec: Recorder) -> None:
    await probe_handler(speech.ctx("probe", await speech.job("probe")))
    handler = make_transcribe_handler(lambda s: ScriptedFake(MESSY * 200))
    await handler(speech.ctx("transcribe", await speech.job("transcribe")))
    for _, ev, _ in rec.events:
        dumped = ev.model_dump(mode="json")
        assert dumped["type"] in ("media", "job")  # job: the transcribe progress events
        assert "words" not in json.dumps(dumped)
        if dumped["type"] == "media":
            assert "id" in _media_event_fields(dumped)
    assert rec.media_events()


async def test_probe_storage_error_retries_then_fails_on_last_attempt(
    speech: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def flaky(key: str, path: Path) -> None:
        raise ConnectionError("storage unreachable")

    monkeypatch.setattr(speech.storage, "download_to_file", flaky)
    with pytest.raises(ConnectionError):
        await probe_handler(speech.ctx("probe", await speech.job("probe"), attempts=1))
    assert (await speech.media()).state == "probing"  # retryable: left for the next attempt
    job_id = await speech.job("probe")
    await speech.pool.execute("UPDATE jobs SET attempts = max_attempts WHERE id = $1", job_id)
    with pytest.raises(ConnectionError):
        await probe_handler(speech.ctx("probe", job_id, attempts=3))
    assert (await speech.media()).state == "probing"  # the handler leaves it to on_dead
    async with speech.pool.acquire() as conn:
        await queue.fail(conn, job_id, worker_id="test", error="ConnectionError", on_dead=on_dead)
    m = await speech.media()
    assert m.state == "failed" and m.error == "We couldn't process this upload. Please try again."
    assert rec.enqueued == []


# --- C7: a container that lies about its duration ------------------------------------


def shrink_mp4_durations(data: bytes, factor: int) -> bytes:
    """Divide the mvhd, tkhd and mdhd durations of a (version 0) mp4 by `factor`."""
    out = bytearray(data)

    def walk(start: int, end: int) -> None:
        pos = start
        while pos + 8 <= end:
            size, kind = struct.unpack(">I4s", out[pos : pos + 8])
            if size < 8:
                return
            body = pos + 8
            if kind in (b"moov", b"trak", b"mdia"):
                walk(body, pos + size)
            elif kind in (b"mvhd", b"mdhd", b"tkhd"):
                assert out[body] == 0, "version 1 boxes not handled"
                off = body + 4 + (16 if kind == b"tkhd" else 12)
                (duration,) = struct.unpack(">I", out[off : off + 4])
                struct.pack_into(">I", out, off, duration // factor)
            pos += size

    walk(0, len(out))
    return bytes(out)


@pytest.fixture(scope="module")
def lying_m4a(tmp_path_factory: pytest.TempPathFactory) -> bytes:
    """120 s of 16 kbps AAC whose header claims 10 s."""
    path = tmp_path_factory.mktemp("lie") / "real.m4a"
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=300:sample_rate=16000:duration=120",
            "-c:a", "aac", "-b:a", "16k", str(path),
        ],
        check=True, timeout=60,
    )  # fmt: skip
    return shrink_mp4_durations(path.read_bytes(), 12)


@pytest.fixture
async def liar(pool: asyncpg.Pool, lying_m4a: bytes) -> AsyncIterator[World]:
    w = await make_world(pool, lying_m4a)
    yield w
    await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


async def test_lying_container_passes_probe_but_decodes_are_capped(liar: World, tmp_path: Path) -> None:
    src = tmp_path / "liar.m4a"
    src.write_bytes(liar.storage.objects[liar.storage_key][0])
    # The decodes stop 1 s after the claimed duration instead of running for 120 s.
    decoded_ms = await decode_pcm(src, tmp_path / "pcm", duration_ms=10_000)
    assert 10_500 < decoded_ms <= 11_000
    assert (tmp_path / "pcm").stat().st_size <= 11 * 16000 * 2
    with pytest.raises(MediaCheckError) as e:
        await compute_peaks(src, duration_ms=10_000)
    assert e.value.code == "duration_mismatch"


async def test_lying_container_is_stored_with_its_measured_duration(liar: World, rec: Recorder) -> None:
    await probe_handler(
        liar.ctx("probe", await liar.job("probe"), settings=Settings(max_duration_ms=300_000))
    )
    m = await liar.media()
    assert m.state == "transcribing"
    assert m.duration_ms is not None and abs(m.duration_ms - 120_000) <= 50  # not the claimed 10 s


async def test_lying_container_over_the_limit_is_rejected_too_long(liar: World, rec: Recorder) -> None:
    # The header claims 10 s, well under the 60 s limit; the audio is 120 s.
    with pytest.raises(PermanentJobError, match="longer than the 1 minute limit"):
        await probe_handler(
            liar.ctx("probe", await liar.job("probe"), settings=Settings(max_duration_ms=60_000))
        )
    m = await liar.media()
    assert m.state == "failed" and m.duration_ms is None
    assert rec.enqueued == []


async def test_decode_disagreeing_with_the_stored_duration_fails_permanently(
    liar: World, rec: Recorder
) -> None:
    """The backstop: if a later decode runs well past the stored duration, the media fails."""
    await liar.set_state("transcribing", duration_ms=10_000, sample_rate=16000, has_video=False)
    fake = ScriptedFake(MESSY)
    with pytest.raises(PermanentJobError, match="longer than its header"):
        await make_transcribe_handler(lambda s: fake)(liar.ctx("transcribe", await liar.job("transcribe")))
    assert fake.calls == 0 and await liar.transcript_count() == 0
    m = await liar.media()
    assert m.state == "failed" and m.error is not None and "longer than its header" in m.error

    await liar.set_state("transcribing", error=None)  # peaks may run before transcribe fails it
    with pytest.raises(PermanentJobError):
        await peaks_handler(liar.ctx("peaks", await liar.job("peaks")))
    assert (await liar.media()).state == "failed"
    assert not any(k.startswith("peaks/") for k in liar.storage.objects)


# --- Concurrency: the same job running twice at once -----------------------------------


async def test_same_transcribe_job_twice_at_once_gives_one_transcript(speech: World, rec: Recorder) -> None:
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    handler = make_transcribe_handler(lambda s: ScriptedFake(MESSY))
    await asyncio.gather(*(handler(speech.ctx("transcribe", job_id)) for _ in range(2)))
    assert await speech.transcript_count() == 1 and await speech.word_count() == 5
    assert (await speech.media()).state == "ready"
    assert rec.states() == ["ready"]


async def test_probe_twice_at_once_advances_once(speech: World, rec: Recorder) -> None:
    await asyncio.gather(*[probe_handler(speech.ctx("probe", await speech.job("probe"))) for _ in range(2)])
    m = await speech.media()
    assert m.state == "transcribing" and m.duration_ms is not None
    assert rec.states().count("transcribing") == 1
    assert rec.states().count("probing") == 1
    assert {j["dedupe_key"] for j in rec.enqueued} == {
        f"transcribe:{speech.media_id}",
        f"peaks:{speech.media_id}",
    }


# --- Cancellation mid-ffmpeg -------------------------------------------------------------


@dataclass
class StalledInput:
    """Makes download_to_file create a FIFO that delivers half a wav file, then stalls.

    ffmpeg opens it and blocks reading, so it is reliably still running when the
    test cancels the handler.
    """

    head: bytes
    release: threading.Event = field(default_factory=threading.Event)
    paths: list[Path] = field(default_factory=list)

    async def download_to_file(self, key: str, path: Path) -> None:
        os.mkfifo(path)
        self.paths.append(path)
        threading.Thread(target=self._feed, args=(path,), daemon=True).start()

    def _feed(self, path: Path) -> None:
        try:
            fd = os.open(path, os.O_WRONLY)
            try:
                os.write(fd, self.head)
                self.release.wait(30)
            finally:
                os.close(fd)
        except OSError:
            pass


@pytest.fixture(scope="module")
def wav() -> bytes:
    return subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=duration=5", "-f", "wav", "pipe:1"],
        check=True, capture_output=True, timeout=30,
    ).stdout  # fmt: skip


@dataclass
class Spawned:
    procs: list[asyncio.subprocess.Process] = field(default_factory=list)
    started: asyncio.Event = field(default_factory=asyncio.Event)


@pytest.fixture
def spawned(monkeypatch: pytest.MonkeyPatch) -> Spawned:
    out = Spawned()
    original = asyncio.create_subprocess_exec

    async def recording(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        proc = await original(*args, **kwargs)
        out.procs.append(proc)
        out.started.set()
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", recording)
    return out


@pytest.mark.parametrize("kind", ["transcribe", "peaks"])
async def test_cancel_mid_ffmpeg_kills_it_and_leaves_no_state(
    speech: World,
    rec: Recorder,
    monkeypatch: pytest.MonkeyPatch,
    spawned: Spawned,
    wav: bytes,
    kind: JobKind,
) -> None:
    await ready_for_transcribe(speech)
    stalled = StalledInput(head=wav[: len(wav) // 2])
    monkeypatch.setattr(speech.storage, "download_to_file", stalled.download_to_file)
    fake = ScriptedFake(MESSY)
    handler = make_transcribe_handler(lambda s: fake) if kind == "transcribe" else peaks_handler
    ctx = speech.ctx(kind, await speech.job(kind))

    async def run() -> None:
        await handler(ctx)

    task = asyncio.create_task(run())
    try:
        async with asyncio.timeout(10):
            await spawned.started.wait()
        await asyncio.sleep(0.3)  # ffmpeg has read the head and is waiting for more
        proc = spawned.procs[0]
        assert proc.returncode is None, "ffmpeg finished before the test could cancel it"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        stalled.release.set()
    assert proc.returncode is not None and proc.returncode < 0  # killed by a signal
    assert not stalled.paths[0].parent.exists()  # the temp dir is gone
    m = await speech.media()
    assert m.state == "transcribing" and m.peaks_key is None
    assert await speech.transcript_count() == 0 and fake.calls == 0
    assert rec.media_events() == []
    assert not any(k.startswith("peaks/") for k in speech.storage.objects)


# --- fencing: a handler whose lease was taken over writes nothing ------------------------


class StealingFake(ScriptedFake):
    """Hands the job to another worker while 'transcribing', as an expired lease would."""

    def __init__(self, pool_dsn: str, job_id: uuid.UUID) -> None:
        super().__init__(MESSY)
        self.dsn, self.job_id = pool_dsn, job_id

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        async def steal() -> None:
            conn = await asyncpg.connect(self.dsn)
            try:
                await conn.execute("UPDATE jobs SET locked_by = 'other' WHERE id = $1", self.job_id)
            finally:
                await conn.close()

        asyncio.run(steal())  # runs in the worker thread, which has no event loop
        return super().transcribe(audio)


async def test_transcribe_after_losing_the_lease_writes_nothing(speech: World, rec: Recorder) -> None:
    await ready_for_transcribe(speech)
    job_id = await speech.job("transcribe")
    handler = make_transcribe_handler(lambda s: StealingFake(get_settings().database_url, job_id))
    with pytest.raises(queue.LeaseLostError):
        await handler(speech.ctx("transcribe", job_id))
    assert await speech.transcript_count() == 0
    assert (await speech.media()).state == "transcribing"
    assert rec.media_events() == []


async def test_probe_and_peaks_after_losing_the_lease_write_nothing(speech: World, rec: Recorder) -> None:
    # probe: the first transaction (uploaded -> probing) is fenced too.
    job_id = await speech.job("probe")
    await speech.pool.execute("UPDATE jobs SET locked_by = 'other' WHERE id = $1", job_id)
    with pytest.raises(queue.LeaseLostError):
        await probe_handler(speech.ctx("probe", job_id))
    assert (await speech.media()).state == "uploaded"

    await speech.set_state("transcribing", duration_ms=9276, sample_rate=16000, has_video=False)
    job_id = await speech.job("peaks")
    await speech.pool.execute("UPDATE jobs SET state = 'dead', finished_at = now() WHERE id = $1", job_id)
    with pytest.raises(queue.LeaseLostError):
        await peaks_handler(speech.ctx("peaks", job_id))
    assert (await speech.media()).peaks_key is None
    assert rec.media_events() == []
