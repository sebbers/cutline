"""The export job against real ffmpeg and real Postgres (Track H: C2, C4, C5, C10).

Sources are generated at test time so every sample and frame says where it came from:

- audio: a tone whose frequency steps every 100 ms (block k plays `block_freq(k)`), so
  a decoded window of the export names the source block it came from;
- video: 25 fps, the frame number written into three flat grey blocks (base 16).

The export is decoded and every piece is checked against the kept ranges of the
timeline: nothing from a cut range is heard or seen, joins land where the timeline
says, and the duration matches (C4). The speech clip is the committed `say` fixture.

queue.publish_event is replaced by a recorder; set_progress and assert_held are real
(the job rows are real, held by worker "test"). Storage is InMemoryStorage.
"""

from __future__ import annotations

import asyncio
import bisect
import itertools
import json
import random
import re
import subprocess
import tempfile
import uuid
import wave
from collections.abc import AsyncIterator, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from fractions import Fraction
from pathlib import Path
from typing import Any

import asyncpg
import numpy as np
import numpy.typing as npt
import pytest

from cutline_core import queue
from cutline_core.captions import cut_word_indices
from cutline_core.media import measure_audio_ms
from cutline_core.models.events import ServerEvent
from cutline_core.models.jobs import Job
from cutline_core.queries import exports_worker
from cutline_core.queue import ClaimedJob, JobContext, PermanentJobError
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_core.storage_keys import export_captions_key, export_media_key, export_vtt_key
from cutline_core.timeline import Cut, PauseCut, Timeline, Word, WordCut, compute_timeline
from cutline_worker import export as export_mod
from cutline_worker.export import (
    EMPTY_MESSAGE,
    FADE_MS,
    FAILED_MESSAGE,
    MISMATCH_MESSAGE,
    NO_VIDEO_MESSAGE,
    Frame,
    export_handler,
    frame_for,
    parse_source,
)
from cutline_worker.handlers import HANDLERS, on_dead

pytestmark = pytest.mark.db

FIXTURES = Path(__file__).parent / "fixtures"
SR = 48000
BLOCK_MS = 100
N_FREQS = 95  # block k plays block_freq(k % N_FREQS): 500 Hz .. 9900 Hz
FPS = 25
FRAME_MS = 40
VIDEO_W, VIDEO_H = 320, 240
SOURCE_MS = 12_000


def block_freq(k: int) -> float:
    return 500.0 + 100.0 * (k % N_FREQS)


# --- generated sources ----------------------------------------------------------------


def stepped_tone(duration_ms: int) -> npt.NDArray[np.float32]:
    """Phase-continuous tone whose frequency steps every BLOCK_MS (no clicks of its own)."""
    n = duration_ms * SR // 1000
    idx = np.arange(n) // (SR * BLOCK_MS // 1000)
    freqs = 500.0 + 100.0 * (idx % N_FREQS)
    phase = np.cumsum(2 * np.pi * freqs / SR)
    return (0.5 * np.sin(phase)).astype(np.float32)


def write_wav(path: Path, samples: npt.NDArray[np.float32]) -> None:
    pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


# Frame number in three flat blocks (left, middle, right third), base 16, 13 levels apart.
_GEQ = "if(lt(X,W/3),16+mod(N,16)*13,if(lt(X,2*W/3),16+mod(floor(N/16),16)*13,16+mod(floor(N/256),16)*13))"


@pytest.fixture(scope="module")
def sources(tmp_path_factory: pytest.TempPathFactory) -> dict[str, bytes]:
    d = tmp_path_factory.mktemp("h-sources")
    tone = d / "tone.wav"
    write_wav(tone, stepped_tone(SOURCE_MS))
    video = d / "video.mov"
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y",
         "-f", "lavfi", "-i", f"nullsrc=s={VIDEO_W}x{VIDEO_H}:r={FPS}:d={SOURCE_MS / 1000},"
                              f"geq=lum='{_GEQ}':cb=128:cr=128",
         "-i", str(tone),
         "-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-g", str(FPS), "-pix_fmt", "yuv420p",
         "-c:a", "pcm_s16le", "-shortest", str(video)],
        check=True, timeout=60,
    )  # fmt: skip
    return {
        "tone": tone.read_bytes(),
        "video": video.read_bytes(),
        "speech": (FIXTURES / "speech_9s.m4a").read_bytes(),
    }


@pytest.fixture(scope="module")
def tone_pcm(sources: dict[str, bytes], tmp_path_factory: pytest.TempPathFactory) -> npt.NDArray[np.float32]:
    """The tone source decoded the way the exports are (mono float at SR)."""
    path = tmp_path_factory.mktemp("h-tone") / "tone.wav"
    path.write_bytes(sources["tone"])
    return decode_audio(path)


# --- recording fake for queue.publish_event -------------------------------------------


@dataclass
class Recorder:
    events: list[tuple[uuid.UUID, ServerEvent, bool]] = field(default_factory=list)

    def export_states(self) -> list[str]:
        return [ev.root.export.state for _, ev, _ in self.events if ev.root.type == "export"]


@pytest.fixture
def rec(monkeypatch: pytest.MonkeyPatch) -> Recorder:
    r = Recorder()

    async def fake_publish(conn: asyncpg.Connection, user_id: uuid.UUID, event: ServerEvent) -> None:
        payload = json.dumps({"user_id": str(user_id), "event": event.model_dump(mode="json")})
        assert len(payload.encode()) < 8000
        r.events.append((user_id, event, conn.is_in_transaction()))

    monkeypatch.setattr(queue, "publish_event", fake_publish)
    return r


# --- database world -------------------------------------------------------------------


@pytest.fixture
async def pool() -> AsyncIterator[asyncpg.Pool]:
    p = await asyncpg.create_pool(get_settings().database_url, min_size=1, max_size=4)
    assert p is not None
    try:
        yield p
    finally:
        await p.close()


@dataclass(frozen=True)
class W:
    index: int
    text: str
    start_ms: int
    end_ms: int


def make_words(duration_ms: int, *, pitch_ms: int = 400, length_ms: int = 250, lead_ms: int = 80) -> list[W]:
    """Evenly spaced words with unique texts; every 7th ends a sentence."""
    out: list[W] = []
    i = 0
    while lead_ms + i * pitch_ms + length_ms <= duration_ms:
        s = lead_ms + i * pitch_ms
        out.append(W(i, f"w{i}." if i % 7 == 6 else f"w{i}", s, s + length_ms))
        i += 1
    return out


@dataclass
class World:
    pool: asyncpg.Pool
    storage: InMemoryStorage
    user_id: uuid.UUID
    project_id: uuid.UUID
    media_id: uuid.UUID
    transcript_id: uuid.UUID
    words: list[W]
    duration_ms: int
    revision: int = 0

    async def export(
        self,
        cuts: Sequence[Cut],
        fmt: str = "m4a",
        *,
        captions: str = "none",
        aspect: str = "source",
    ) -> uuid.UUID:
        self.revision += 1
        await self.pool.execute(
            """INSERT INTO edits (project_id, revision, base_transcript_version, transcript_id, cuts)
               VALUES ($1, $2, 1, $3, $4::jsonb)""",
            self.project_id,
            self.revision,
            self.transcript_id,
            json.dumps([cut_json(c) for c in cuts]),
        )
        export_id: uuid.UUID = await self.pool.fetchval(
            """INSERT INTO exports (project_id, revision, format, captions, aspect)
               VALUES ($1, $2, $3, $4, $5) RETURNING id""",
            self.project_id,
            self.revision,
            fmt,
            captions,
            aspect,
        )
        return export_id

    async def job(self, export_id: uuid.UUID, *, attempts: int = 1) -> JobContext:
        """A running `export` jobs row held by worker "test", and the context for it."""
        payload = {"export_id": str(export_id)}
        job_id: uuid.UUID = await self.pool.fetchval(
            """INSERT INTO jobs (kind, project_id, payload, state, attempts, max_attempts, locked_by,
                                 lease_until, dedupe_key)
               VALUES ('export', $1, $2::jsonb, 'running', $3, 3, 'test', now() + interval '1 hour', $4)
               ON CONFLICT DO NOTHING
               RETURNING id""",
            self.project_id,
            json.dumps(payload),
            attempts,
            f"export:{export_id}" if attempts == 1 else None,
        )
        claimed = ClaimedJob(
            id=job_id, kind="export", payload=payload, attempts=attempts, max_attempts=3,
            project_id=self.project_id,
        )  # fmt: skip
        return JobContext(
            job=claimed, pool=self.pool, storage=self.storage, settings=Settings(), worker_id="test"
        )

    async def row(self, export_id: uuid.UUID) -> exports_worker.ExportRow:
        async with self.pool.acquire() as conn:
            row = await exports_worker.get_export(conn, export_id)
        assert row is not None
        return row

    def timeline(self, cuts: Sequence[Cut]) -> Timeline:
        return compute_timeline(
            [Word(w.index, w.start_ms, w.end_ms) for w in self.words], self.duration_ms, list(cuts)
        )


def cut_json(c: Cut) -> dict[str, Any]:
    if isinstance(c, WordCut):
        return {"kind": "words", "start_word": c.start_word, "end_word": c.end_word}
    return {"kind": "pause", "gap": c.gap, "start_ms": c.start_ms, "end_ms": c.end_ms}


async def make_world(
    pool: asyncpg.Pool,
    data: bytes,
    *,
    mime: str,
    has_video: bool,
    words: list[W] | None = None,
) -> World:
    """A ready media row with a transcript. The media's duration is on the container clock
    (docs/timeline.md, "Clock"): where the audio ends, a late start included."""
    storage = InMemoryStorage()
    key = f"media/{uuid.uuid4()}"
    await storage.put_bytes(key, data, content_type=mime)
    with tempfile.TemporaryDirectory(prefix="cutline-h-test-") as tmp:
        src = Path(tmp) / "src"
        src.write_bytes(data)
        # What probe stores: the end of the audio on the container clock (the lead included).
        duration_ms = await measure_audio_ms(src, cap_ms=10 * 60_000)
    words = words if words is not None else make_words(duration_ms)
    user_id = await pool.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"h-{uuid.uuid4().hex}@example.com"
    )
    project_id = await pool.fetchval(
        "INSERT INTO projects (owner_id, title) VALUES ($1, 'Track H test') RETURNING id", user_id
    )
    media_id = await pool.fetchval(
        """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes,
                              duration_ms, sample_rate, has_video, width, height)
           VALUES ($1, 'ready', $2, 'clip', $3, $4, $5, 48000, $6, $7, $8) RETURNING id""",
        project_id,
        key,
        mime,
        len(data),
        duration_ms,
        has_video,
        VIDEO_W if has_video else None,
        VIDEO_H if has_video else None,
    )
    transcript_id = await pool.fetchval(
        "INSERT INTO transcripts (media_id, version, model) VALUES ($1, 1, 'test') RETURNING id", media_id
    )
    await pool.executemany(
        "INSERT INTO words (transcript_id, idx, text, start_ms, end_ms) VALUES ($1, $2, $3, $4, $5)",
        [(transcript_id, w.index, w.text, w.start_ms, w.end_ms) for w in words],
    )
    return World(pool, storage, user_id, project_id, media_id, transcript_id, words, duration_ms)


@pytest.fixture
async def tone(pool: asyncpg.Pool, sources: dict[str, bytes]) -> AsyncIterator[World]:
    w = await make_world(pool, sources["tone"], mime="audio/wav", has_video=False)
    yield w
    await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


@pytest.fixture
async def video(pool: asyncpg.Pool, sources: dict[str, bytes]) -> AsyncIterator[World]:
    w = await make_world(pool, sources["video"], mime="video/quicktime", has_video=True)
    yield w
    await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


@pytest.fixture
async def speech(pool: asyncpg.Pool, sources: dict[str, bytes]) -> AsyncIterator[World]:
    w = await make_world(pool, sources["speech"], mime="audio/mp4", has_video=False)
    yield w
    await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


def random_cuts(rng: random.Random, words: Sequence[W], duration_ms: int) -> list[Cut]:
    """A few word cuts (1-4 words) and pause cuts, never everything."""
    n = len(words)
    cuts: list[Cut] = []
    for _ in range(rng.randint(1, 5)):
        s = rng.randrange(0, n)
        cuts.append(WordCut(s, min(n, s + rng.randint(1, 4))))
    for _ in range(rng.randint(0, 4)):
        g = rng.randint(1, n - 1)
        lo, hi = words[g - 1].end_ms, words[g].start_ms
        a = rng.randint(lo, hi - 1)
        cuts.append(PauseCut(g, a, rng.randint(a + 1, hi)))
    if rng.random() < 0.3:
        cuts.append(WordCut(0, rng.randint(1, 3)))  # cut the start
    if rng.random() < 0.3:
        cuts.append(WordCut(n - rng.randint(1, 3), n))  # and the end
    return cuts


# --- decoding the export -------------------------------------------------------------


def ffprobe(path: Path) -> dict[str, Any]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)],
        check=True, capture_output=True, timeout=30,
    ).stdout  # fmt: skip
    data: dict[str, Any] = json.loads(out)
    return data


def audio_track_ms(path: Path) -> float:
    """The audio track's duration from the container (its edit list): what players play."""
    a = next(s for s in ffprobe(path)["streams"] if s["codec_type"] == "audio")
    return float(a["duration"]) * 1000


def check_audio_length(path: Path, decoded: npt.NDArray[np.float32], total_ms: int) -> None:
    """C4 for audio: the track is within 10 ms of the edit; decoding adds at most one AAC frame."""
    assert abs(audio_track_ms(path) - total_ms) <= 10, (audio_track_ms(path), total_ms)
    a = next(s for s in ffprobe(path)["streams"] if s["codec_type"] == "audio")
    padding_ms = 1024 * 1000 / int(a["sample_rate"])
    decoded_ms = len(decoded) * 1000 / SR
    assert total_ms - 10 <= decoded_ms <= total_ms + padding_ms + 10, (decoded_ms, total_ms)


def decode_audio(path: Path) -> npt.NDArray[np.float32]:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:a:0", "-ac", "1", "-ar", str(SR),
         "-f", "f32le", "pipe:1"],
        check=True, capture_output=True, timeout=60,
    ).stdout  # fmt: skip
    return np.frombuffer(raw, dtype="<f4").astype(np.float32)


def decode_frames(path: Path, w: int, h: int) -> npt.NDArray[np.uint8]:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-map", "0:v:0", "-f", "rawvideo", "-pix_fmt", "gray",
         "pipe:1"],
        check=True, capture_output=True, timeout=60,
    ).stdout  # fmt: skip
    return np.frombuffer(raw, dtype=np.uint8).reshape(-1, h, w)


def frame_number(frame: npt.NDArray[np.uint8]) -> int:
    """Read the frame number back (gray is full range: 13 limited-range steps = 15.14)."""
    h, w = frame.shape
    step = 13 * 255 / 219
    digits = [
        round(float(frame[h // 3 : h // 2, x0 + w // 12 : x0 + w // 4].mean()) / step)
        for x0 in (0, w // 3, 2 * w // 3)
    ]
    return digits[0] + 16 * digits[1] + 256 * digits[2]


WIN_MS = 20
STEP_MS = 2
FFT_N = 4096
FREQ_TOL = 35.0


def detect_blocks(audio: npt.NDArray[np.float32], starts_ms: Sequence[int]) -> list[int | None]:
    """The tone class (block % N_FREQS) heard in each [start, start + WIN_MS) window."""
    n = SR * WIN_MS // 1000
    win = np.hanning(n).astype(np.float32)
    out: list[int | None] = []
    for chunk in range(0, len(starts_ms), 400):
        idx = [s * SR // 1000 for s in starts_ms[chunk : chunk + 400]]
        segs = np.stack([audio[i : i + n] for i in idx]) * win
        spec = np.abs(np.fft.rfft(segs, FFT_N, axis=1))
        for row in spec:
            b = int(np.argmax(row))
            if row[b] < 1.0 or b in (0, len(row) - 1):  # silence (or a fade's very edge)
                out.append(None)
                continue
            a, c = np.log(row[b - 1] + 1e-12), np.log(row[b + 1] + 1e-12)
            m = np.log(row[b] + 1e-12)
            peak = b + 0.5 * (a - c) / (a - 2 * m + c)
            f = peak * SR / FFT_N
            k = round((f - 500) / 100)
            out.append(k if 0 <= k < N_FREQS and abs(f - block_freq(k)) <= FREQ_TOL else None)
    return out


@dataclass
class LeakReport:
    strict: int = 0  # windows inside one block, away from joins: must hear exactly that block
    loose: int = 0  # windows over a join or a block edge: must hear one of their blocks
    failures: list[str] = field(default_factory=list)


def check_no_cut_audio(audio: npt.NDArray[np.float32], tl: Timeline, *, offset_ms: int = 0) -> LeakReport:
    """Every window of the export must sound like the source it maps to, and nothing else.

    A window inside one source block, away from joins and block edges, must hear exactly
    that block (so the audio is aligned to within ~STEP_MS). Any other window must hear
    one of the blocks its kept source touches: a block from a cut range is a leak.

    With `offset_ms`, the tone starts that late on the container clock; before it the
    source is silent (block None), and a window there must hear nothing.
    """
    total = tl.total_ms
    joins = list(tl.offsets[1:])
    starts = list(range(0, total - WIN_MS, STEP_MS))
    heard = detect_blocks(audio, starts)
    rep = LeakReport()
    for a, got in zip(starts, heard, strict=True):
        srcs = [tl.edited_to_source(x) - offset_ms for x in range(a, a + WIN_MS)]
        blocks: set[int | None] = {s // BLOCK_MS % N_FREQS if s >= 0 else None for s in srcs}
        near_join = any(a - FADE_MS - 1 < j < a + WIN_MS + FADE_MS + 1 for j in joins)
        one_block = len({s // BLOCK_MS if s >= 0 else None for s in srcs}) == 1
        if srcs[0] < 0:  # silence: keep clear of the tone's start
            margin = max(srcs) <= -3
        else:
            margin = min(s % BLOCK_MS for s in srcs) >= 2 and max(s % BLOCK_MS for s in srcs) <= BLOCK_MS - 3
        contiguous = all(q - p == 1 for p, q in itertools.pairwise(srcs))
        if contiguous and not near_join and one_block and margin:
            rep.strict += 1
            if got not in blocks:
                rep.failures.append(f"window @{a} ms: heard {got}, expected {blocks}")
        else:
            rep.loose += 1
            if got is not None and got not in blocks:
                rep.failures.append(f"window @{a} ms (join/edge): heard {got}, kept source has {blocks}")
    return rep


def check_matches_source(
    audio: npt.NDArray[np.float32], source: npt.NDArray[np.float32], tl: Timeline
) -> list[str]:
    """Sample-level check: inside every kept range the export IS that range of the source.

    The expected audio is the source's samples of the kept range, placed at the range's
    edited offset. Away from the fades (FADE_MS + 1 ms at each end) the export must match
    it to within AAC's error. On these tones a shift of a single millisecond, or any cut
    audio before the range, gives a residual of the order of the signal itself.
    """
    problems: list[str] = []
    edge = FADE_MS + 1
    for (s, e), off in zip(tl.kept, tl.offsets, strict=True):
        if e - s < 2 * edge + 2:
            continue
        a, b = (off + edge) * SR // 1000, (off + e - s - edge) * SR // 1000
        src0 = (s + edge) * SR // 1000
        want = source[src0 : src0 + (b - a)]
        got = audio[a:b]
        level = float(np.sqrt(np.mean(want**2)))
        err = float(np.sqrt(np.mean((got - want) ** 2)))
        rel = err / level if level > 0.01 else err / 0.01  # silence: any sound is an error
        if rel > MAX_RESIDUAL:
            problems.append(f"kept range [{s}, {e}) at edited {off} ms: residual {rel:.3f}")
    return problems


# A correct render measures about 0.001; a 1 ms misalignment measures above 1.
MAX_RESIDUAL = 0.05


def check_frames(
    frames: npt.NDArray[np.uint8], tl: Timeline, frame_times: Sequence[int] | None = None
) -> list[str]:
    """Every frame comes from a kept range, shows what the source shows, and joins are clean.

    `frame_times[n]` is source frame n's time (default n * FRAME_MS: constant rate).
    At output slot i the source shows frame m, the last with a time <= the slot's source
    time. Where m's time is in a kept range and the slot is clear of that range's edges,
    the export shows m (or a neighbour). The first slot one frame past each join shows a
    frame of the new range (when the source has one there).
    """
    nums = [frame_number(f) for f in frames]
    times = list(frame_times) if frame_times is not None else [n * FRAME_MS for n in range(max(nums) + 2)]
    problems: list[str] = []
    expected_frames = -(-tl.total_ms // FRAME_MS)
    if abs(len(nums) - expected_frames) > 1:
        problems.append(f"{len(nums)} frames, expected about {expected_frames}")

    def kept_range(t: int) -> int | None:
        return next((k for k, (s, e) in enumerate(tl.kept) if s <= t < e), None)

    for i, n in enumerate(nums):
        t = times[n]
        if kept_range(t) is None:
            problems.append(f"frame {i} is source frame {n} ({t} ms), which was cut")
        x = i * FRAME_MS
        if x >= tl.total_ms:
            continue
        src = tl.edited_to_source(x)
        m = bisect.bisect_right(times, src) - 1
        k = kept_range(src)
        assert k is not None
        s, e = tl.kept[k]
        if (
            m >= 0
            and s <= times[m]
            and src - s >= 1.5 * FRAME_MS
            and e - src >= 1.5 * FRAME_MS
            and abs(n - m) > 1
        ):
            problems.append(f"frame {i} shows source frame {n}, expected {m}")
    for k in range(1, len(tl.kept)):
        s, e = tl.kept[k]
        if e - s < 3 * FRAME_MS or not any(s <= t < s + FRAME_MS for t in times):
            continue
        slot = -(-(tl.offsets[k] + FRAME_MS) // FRAME_MS)
        if slot < len(nums) and not s <= times[nums[slot]] < e:
            problems.append(f"after join {k}, frame {slot} is source frame {nums[slot]}, not in [{s}, {e})")
    return problems


async def run_export(world: World, export_id: uuid.UUID, *, attempts: int = 1) -> exports_worker.ExportRow:
    await export_handler(await world.job(export_id, attempts=attempts))
    row = await world.row(export_id)
    assert row.state == "ready", row.error
    return row


def media_file(world: World, row: exports_worker.ExportRow, tmp: Path) -> Path:
    assert row.storage_key is not None
    path = tmp / f"{row.id}.{row.format}"
    path.write_bytes(world.storage.objects[row.storage_key][0])
    return path


# --- C4: duration, property loop ---------------------------------------------------------


@pytest.mark.parametrize("seed", range(4))
async def test_c4_speech_m4a_duration_matches_timeline(
    speech: World, rec: Recorder, tmp_path: Path, seed: int
) -> None:
    rng = random.Random(seed)
    cuts = random_cuts(rng, speech.words, speech.duration_ms)
    tl = speech.timeline(cuts)
    row = await run_export(speech, await speech.export(cuts, "m4a"))
    path = media_file(speech, row, tmp_path)
    check_audio_length(path, decode_audio(path), tl.total_ms)
    assert row.duration_ms is not None and abs(row.duration_ms - tl.total_ms) <= 10
    info = ffprobe(path)
    assert [s["codec_type"] for s in info["streams"]] == ["audio"]  # m4a: no video
    assert row.width is None and row.height is None
    assert row.size_bytes == path.stat().st_size
    assert rec.export_states() == ["rendering", "ready"]
    assert all(uid == speech.user_id and in_tx for uid, _, in_tx in rec.events)


@pytest.mark.parametrize("seed", range(3))
async def test_c4_video_duration_frames_and_audio(
    video: World, rec: Recorder, tmp_path: Path, tone_pcm: npt.NDArray[np.float32], seed: int
) -> None:
    rng = random.Random(100 + seed)
    cuts = random_cuts(rng, video.words, video.duration_ms)
    tl = video.timeline(cuts)
    row = await run_export(video, await video.export(cuts, "mp4"))
    path = media_file(video, row, tmp_path)
    info = ffprobe(path)
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    a = next(s for s in info["streams"] if s["codec_type"] == "audio")
    assert (v["codec_name"], a["codec_name"]) == ("h264", "aac")
    assert abs(float(v["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
    audio = decode_audio(path)
    check_audio_length(path, audio, tl.total_ms)
    assert (row.width, row.height) == (VIDEO_W, VIDEO_H)
    assert check_frames(decode_frames(path, VIDEO_W, VIDEO_H), tl) == []
    rep = check_no_cut_audio(audio, tl)
    assert rep.failures == [] and rep.strict > 500
    assert check_matches_source(audio, tone_pcm, tl) == []


# --- No cut content: the export twin of the player's leak check --------------------------


@pytest.mark.parametrize("seed", range(3))
async def test_no_cut_audio_in_export(
    tone: World, rec: Recorder, tmp_path: Path, tone_pcm: npt.NDArray[np.float32], seed: int
) -> None:
    rng = random.Random(200 + seed)
    cuts = random_cuts(rng, tone.words, tone.duration_ms)
    # and fixed interior cuts: a pause cut that splits a block between kept and cut audio,
    # and word cuts, so there are always several joins
    cuts += [
        PauseCut(5, tone.words[4].end_ms + 41, tone.words[5].start_ms - 41),
        WordCut(14, 15),
        WordCut(22, 24),
    ]
    tl = tone.timeline(cuts)
    assert len(tl.kept) >= 3
    row = await run_export(tone, await tone.export(cuts, "m4a"))
    path = media_file(tone, row, tmp_path)
    audio = decode_audio(path)
    check_audio_length(path, audio, tl.total_ms)
    rep = check_no_cut_audio(audio, tl)
    assert rep.failures == []
    assert rep.strict > 1000 and rep.loose > 50
    assert check_matches_source(audio, tone_pcm, tl) == []


@pytest.mark.parametrize("leak_ms", [1, 3, 60])
def test_leak_checks_catch_a_leak(leak_ms: int) -> None:
    """The checkers themselves: audio that keeps `leak_ms` of a cut range fails them.

    The sample-level check catches a 1 ms leak; the frequency windows (which also look
    at the joins themselves) catch tens of milliseconds.
    """
    full = stepped_tone(3000)
    tl = compute_timeline([], 3000, [PauseCut(0, 1000, 1400)])
    ms = SR // 1000
    leaked = np.concatenate([full[: (1000 + leak_ms) * ms], full[1400 * ms : (3000 - leak_ms) * ms]])
    assert check_matches_source(leaked, full, tl) != []
    if leak_ms >= 20:
        assert check_no_cut_audio(leaked, tl).failures != []
    exact = np.concatenate([full[: 1000 * ms], full[1400 * ms :]])
    assert check_matches_source(exact, full, tl) == []
    assert check_no_cut_audio(exact, tl).failures == []


# --- 300+ ranges --------------------------------------------------------------------------


async def test_three_hundred_ranges(
    pool: asyncpg.Pool,
    sources: dict[str, bytes],
    rec: Recorder,
    tmp_path: Path,
    tone_pcm: npt.NDArray[np.float32],
) -> None:
    # 18 ms per word slot: 666 words in 12 s; cutting every other word leaves 300+ ranges.
    words = make_words(SOURCE_MS, pitch_ms=18, length_ms=9, lead_ms=4)
    w = await make_world(pool, sources["video"], mime="video/quicktime", has_video=True, words=words)
    try:
        cuts: list[Cut] = [WordCut(i, i + 1) for i in range(1, len(words) - 1, 2)]
        tl = w.timeline(cuts)
        assert len(tl.kept) >= 300
        row = await run_export(w, await w.export(cuts, "mp4"))
        path = media_file(w, row, tmp_path)
        audio = decode_audio(path)
        check_audio_length(path, audio, tl.total_ms)
        v = next(s for s in ffprobe(path)["streams"] if s["codec_type"] == "video")
        assert abs(float(v["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
        # Every frame is from a kept range (most ranges are shorter than a frame).
        nums = [frame_number(f) for f in decode_frames(path, VIDEO_W, VIDEO_H)]
        assert all(any(s <= n * FRAME_MS < e for s, e in tl.kept) for n in nums)
        rep = check_no_cut_audio(audio, tl)
        assert rep.failures == []
        assert check_matches_source(audio, tone_pcm, tl) == []
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


# --- Captions (C5) --------------------------------------------------------------------------

_TS = r"(\d+):(\d\d):(\d\d)[.,](\d\d\d)"


def parse_cues(text: str, *, srt: bool) -> list[tuple[int, int, str]]:
    blocks = [b for b in text.strip().split("\n\n") if b.strip()]
    if not srt:
        assert blocks[0].strip() == "WEBVTT"
        blocks = blocks[1:]
    out = []
    for n, block in enumerate(blocks, start=1):
        lines = block.split("\n")
        if srt:
            assert lines[0] == str(n)
            lines = lines[1:]
        m = re.fullmatch(f"{_TS} --> {_TS}", lines[0])
        assert m, lines[0]
        g = [int(x) for x in m.groups()]
        start = ((g[0] * 60 + g[1]) * 60 + g[2]) * 1000 + g[3]
        end = ((g[4] * 60 + g[5]) * 60 + g[6]) * 1000 + g[7]
        out.append((start, end, " ".join(lines[1:])))
    return out


def check_c5(cues: list[tuple[int, int, str]], total_ms: int, kept_texts: set[str]) -> None:
    assert cues
    prev_end = 0
    for start, end, text in cues:
        assert text.strip(), "empty cue"
        assert 0 <= start < end <= total_ms
        assert start >= prev_end, "cues overlap"
        prev_end = end
        assert set(text.split()) <= kept_texts, f"a cut word in {text!r}"


@pytest.mark.parametrize("captions", ["vtt", "srt", "none"])
async def test_captions_sidecars_and_edit_vtt(tone: World, rec: Recorder, captions: str) -> None:
    cuts: list[Cut] = [
        WordCut(2, 5),
        WordCut(9, 10),
        PauseCut(12, tone.words[11].end_ms + 45, tone.words[12].start_ms - 45),
    ]
    tl = tone.timeline(cuts)
    cut = cut_word_indices(cuts, len(tone.words))
    kept_texts = {w.text for w in tone.words if w.index not in cut}
    export_id = await tone.export(cuts, "m4a", captions=captions)
    row = await run_export(tone, export_id)
    p = tone.project_id
    assert row.vtt_key == export_vtt_key(p, export_id)
    edit_vtt = tone.storage.objects[row.vtt_key]
    assert edit_vtt[1].startswith("text/vtt")
    check_c5(parse_cues(edit_vtt[0].decode(), srt=False), tl.total_ms, kept_texts)
    if captions == "none":
        assert row.captions_key is None
        assert not any("/captions." in k for k in tone.storage.objects)
        return
    assert row.captions_key == export_captions_key(p, export_id, captions)  # type: ignore[arg-type]
    body, content_type = tone.storage.objects[row.captions_key]
    assert content_type.startswith("text/vtt" if captions == "vtt" else "application/x-subrip")
    sidecar = parse_cues(body.decode(), srt=captions == "srt")
    check_c5(sidecar, tl.total_ms, kept_texts)
    assert all(f"w{i}" not in body.decode().split() for i in cut)


# --- Aspect and burn-in ----------------------------------------------------------------------


def test_frame_sizes() -> None:
    assert frame_for(1920, 1080, "source") == Frame(1920, 1080, 1920, 1080)
    assert frame_for(1281, 721, "source") == Frame(1280, 720, 1280, 720)
    assert frame_for(3840, 2160, "16:9") == Frame(3840, 2160, 1920, 1080)
    assert frame_for(3840, 2160, "9:16") == Frame(1215, 2160, 1080, 1920)
    assert frame_for(1920, 1080, "9:16") == Frame(607, 1080, 606, 1076)  # never upscaled
    assert frame_for(1080, 1920, "16:9") == Frame(1080, 607, 1080, 606)
    assert frame_for(320, 240, "16:9") == Frame(320, 180, 320, 180)
    for w, h in [(320, 240), (1921, 1081), (640, 480), (1080, 1350), (99, 77)]:
        for aspect in ("source", "16:9", "9:16"):
            f = frame_for(w, h, aspect)
            assert f.out_w % 2 == 0 and f.out_h % 2 == 0
            assert f.crop_w <= w and f.crop_h <= h and f.out_w <= max(f.crop_w, 1920)


def test_parse_source_applies_rotation_and_pixel_aspect() -> None:
    data = {
        "format": {"duration": "2.5"},
        "streams": [
            {"codec_type": "video", "width": 1920, "height": 1080, "avg_frame_rate": "30000/1001",
             "side_data_list": [{"rotation": -90}]},
            {"codec_type": "audio", "sample_rate": "44100", "channels": 2},
            {"codec_type": "video", "width": 600, "height": 600, "disposition": {"attached_pic": 1}},
        ],
    }  # fmt: skip
    info = parse_source(data)
    assert (info.width, info.height, info.fps, info.duration_ms) == (1080, 1920, Fraction(30000, 1001), 2500)
    anamorphic = parse_source(
        {"streams": [{"codec_type": "video", "width": 720, "height": 576, "sample_aspect_ratio": "16:15",
                      "avg_frame_rate": "0/0", "r_frame_rate": "25/1"}]}
    )  # fmt: skip
    assert (anamorphic.width, anamorphic.height, anamorphic.fps) == (768, 576, Fraction(25))
    cover_art_only = parse_source({"streams": [data["streams"][2]]})  # type: ignore[index]
    assert not cover_art_only.has_video


@pytest.mark.parametrize(("aspect", "size"), [("9:16", (134, 238)), ("16:9", (320, 180))])
async def test_aspect_crops_to_even_sizes(
    video: World, rec: Recorder, tmp_path: Path, aspect: str, size: tuple[int, int]
) -> None:
    cuts: list[Cut] = [WordCut(3, 6)]
    row = await run_export(video, await video.export(cuts, "mp4", aspect=aspect))
    assert (row.width, row.height) == size
    v = next(s for s in ffprobe(media_file(video, row, tmp_path))["streams"] if s["codec_type"] == "video")
    assert (v["width"], v["height"]) == size


def _changed_pixels(a: npt.NDArray[np.uint8], b: npt.NDArray[np.uint8]) -> tuple[int, int]:
    """Pixels that differ by more than 40 levels: in the bottom fifth (captions), and above it."""
    h = a.shape[0]
    changed = np.abs(a.astype(int) - b.astype(int)) > 40
    return int(changed[h * 4 // 5 :].sum()), int(changed[: h * 4 // 5].sum())


@pytest.mark.parametrize("renderer", ["ass", "drawtext"])
async def test_burn_in_draws_captions(
    video: World, rec: Recorder, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, renderer: str
) -> None:
    if renderer == "drawtext":  # the fallback for an ffmpeg without libass
        real = await export_mod.ffmpeg_filters()
        monkeypatch.setattr(export_mod, "ffmpeg_filters", _const(real - {"ass", "subtitles"}))
    cuts: list[Cut] = [WordCut(1, 3)]
    plain = await run_export(video, await video.export(cuts, "mp4", aspect="9:16"))
    burned = await run_export(video, await video.export(cuts, "mp4", aspect="9:16", captions="burn_in"))
    assert burned.captions_key is None and burned.vtt_key is not None
    w, h = burned.width, burned.height
    assert w is not None and h is not None and (w, h) == (plain.width, plain.height)
    a = decode_frames(media_file(video, plain, tmp_path), w, h)
    b = decode_frames(media_file(video, burned, tmp_path), w, h)
    # Frame 25 (1 s in) is inside the first cue: words run from 80 ms with no long gap.
    bottom, above = _changed_pixels(a[25], b[25])
    assert bottom > 100, "no caption drawn"  # white glyphs (the box is dark on a dark frame)
    assert above < 20, "the picture changed outside the caption area"


def _const(value: frozenset[str]) -> Any:
    async def f() -> frozenset[str]:
        return value

    return f


# --- C2, C10, failures -----------------------------------------------------------------------


async def test_rerun_of_a_ready_export_is_a_noop(tone: World, rec: Recorder) -> None:
    export_id = await tone.export([WordCut(1, 2)], "m4a", captions="srt")
    await run_export(tone, export_id)
    before = dict(tone.storage.objects)
    rec.events.clear()
    await export_handler(await tone.job(export_id, attempts=2))
    assert tone.storage.objects == before
    assert rec.events == []
    n = await tone.pool.fetchval("SELECT count(*) FROM exports WHERE project_id = $1", tone.project_id)
    assert n == 1 and (await tone.row(export_id)).state == "ready"
    keys = sorted(k for k in tone.storage.objects if k.startswith("exports/"))
    p = tone.project_id
    assert keys == sorted(
        [
            export_captions_key(p, export_id, "srt"),
            export_media_key(p, export_id, "m4a"),
            export_vtt_key(p, export_id),
        ]
    )


async def test_crash_after_upload_then_rerun_completes(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    export_id = await tone.export([WordCut(3, 4)], "m4a", captions="vtt")
    real = exports_worker.mark_ready

    async def crash(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("worker killed before ready")

    monkeypatch.setattr(exports_worker, "mark_ready", crash)
    with pytest.raises(RuntimeError, match="killed"):
        await export_handler(await tone.job(export_id))
    row = await tone.row(export_id)
    assert row.state == "rendering" and row.storage_key is None and row.vtt_key is None
    uploaded = sorted(k for k in tone.storage.objects if k.startswith("exports/"))
    assert len(uploaded) == 3  # media, edit.vtt, captions.vtt: uploaded but not ready (C10)

    monkeypatch.setattr(exports_worker, "mark_ready", real)
    await export_handler(await tone.job(export_id, attempts=2))
    row = await tone.row(export_id)
    assert row.state == "ready"
    assert sorted(k for k in tone.storage.objects if k.startswith("exports/")) == uploaded  # same keys
    assert rec.export_states() == ["rendering", "ready"]


async def test_crash_mid_render_leaves_nothing_ready(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    export_id = await tone.export([WordCut(3, 4)], "m4a")
    real = export_mod.run_ffmpeg
    procs: list[asyncio.subprocess.Process] = []
    original_exec = asyncio.create_subprocess_exec

    async def recording_exec(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        proc = await original_exec(*args, **kwargs)
        if "-progress" in args:
            procs.append(proc)
        return proc

    async def dies_on_progress(args: Sequence[str], **kwargs: Any) -> None:
        async def boom(_: float) -> None:
            raise RuntimeError("worker killed mid-render")

        await real(args, **{**kwargs, "on_progress": boom})

    monkeypatch.setattr(asyncio, "create_subprocess_exec", recording_exec)
    monkeypatch.setattr(export_mod, "run_ffmpeg", dies_on_progress)
    with pytest.raises(RuntimeError, match="mid-render"):
        await export_handler(await tone.job(export_id))
    assert procs and all(p.returncode is not None for p in procs)
    row = await tone.row(export_id)
    assert row.state == "rendering" and row.storage_key is None
    assert not any(k.startswith("exports/") for k in tone.storage.objects)

    monkeypatch.setattr(export_mod, "run_ffmpeg", real)
    await run_export(tone, export_id, attempts=2)


async def test_cancel_kills_ffmpeg_and_cleans_up(
    video: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    export_id = await video.export([WordCut(3, 4)], "mp4")
    started = asyncio.Event()
    procs: list[tuple[asyncio.subprocess.Process, tuple[Any, ...]]] = []
    original_exec = asyncio.create_subprocess_exec
    real_args = export_mod.render_args

    async def recording_exec(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        proc = await original_exec(*args, **kwargs)
        if "-progress" in args:
            procs.append((proc, args))
            started.set()
        return proc

    async def realtime(src: Path, out: Path, graph: Path, plan: Any) -> list[str]:
        args = await real_args(src, out, graph, plan)
        i = args.index("-protocol_whitelist")
        return [*args[:i], "-re", *args[i:]]  # read at native speed: still running when cancelled

    monkeypatch.setattr(asyncio, "create_subprocess_exec", recording_exec)
    monkeypatch.setattr(export_mod, "render_args", realtime)
    task = asyncio.create_task(export_handler(await video.job(export_id)))
    async with asyncio.timeout(20):
        await started.wait()
    await asyncio.sleep(0.5)
    proc, args = procs[0]
    assert proc.returncode is None, "ffmpeg finished before the test could cancel it"
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert proc.returncode is not None and proc.returncode < 0  # killed by a signal
    out = Path(str(args[-1]).removeprefix("file:"))
    assert not out.parent.exists()  # the temp dir is gone
    row = await video.row(export_id)
    assert row.state == "rendering" and row.storage_key is None
    assert not any(k.startswith("exports/") for k in video.storage.objects)


async def test_progress_is_reported_and_capped(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(export_mod, "PROGRESS_INTERVAL_S", 0.0)
    seen: list[float] = []
    real = queue.set_progress

    async def spy(conn: Any, job_id: uuid.UUID, *, worker_id: str, progress: float) -> bool:
        seen.append(progress)
        return await real(conn, job_id, worker_id=worker_id, progress=progress)

    monkeypatch.setattr(queue, "set_progress", spy)
    export_id = await tone.export([WordCut(3, 4)], "m4a")
    ctx = await tone.job(export_id)
    await export_handler(ctx)
    assert seen[-1] == 1.0
    assert seen[:-1] and all(0 <= p <= 0.95 for p in seen[:-1])
    assert await tone.pool.fetchval("SELECT progress FROM jobs WHERE id = $1", ctx.job.id) == 1.0


async def test_empty_edit_fails_permanently(tone: World, rec: Recorder) -> None:
    export_id = await tone.export([WordCut(0, len(tone.words))], "m4a")
    with pytest.raises(PermanentJobError):
        await export_handler(await tone.job(export_id))
    row = await tone.row(export_id)
    assert (row.state, row.error) == ("failed", EMPTY_MESSAGE)
    assert rec.export_states() == ["failed"]


async def test_mp4_of_audio_only_media_fails_permanently(tone: World, rec: Recorder) -> None:
    export_id = await tone.export([], "mp4")
    with pytest.raises(PermanentJobError):
        await export_handler(await tone.job(export_id))
    assert (await tone.row(export_id)).error == NO_VIDEO_MESSAGE


async def test_c4_mismatch_fails_permanently_and_uploads_nothing(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def off_by_50(path: Path, *, cap_ms: int, timeout_s: float = 60) -> int:
        return await measure_audio_ms(path, cap_ms=cap_ms) + 50

    monkeypatch.setattr(export_mod, "measure_audio_ms", off_by_50)
    export_id = await tone.export([WordCut(3, 4)], "m4a")
    with pytest.raises(PermanentJobError):
        await export_handler(await tone.job(export_id))
    row = await tone.row(export_id)
    assert (row.state, row.error) == ("failed", MISMATCH_MESSAGE)
    assert not any(k.startswith("exports/") for k in tone.storage.objects)
    assert rec.export_states() == ["rendering", "failed"]


async def test_failed_export_is_left_alone(tone: World, rec: Recorder) -> None:
    export_id = await tone.export([], "m4a")
    await tone.pool.execute("UPDATE exports SET state = 'failed', error = 'x' WHERE id = $1", export_id)
    await export_handler(await tone.job(export_id))
    assert (await tone.row(export_id)).state == "failed" and rec.events == []


async def test_on_dead_hook_fails_the_export(tone: World, rec: Recorder) -> None:
    assert "export" in HANDLERS
    export_id = await tone.export([], "m4a")
    ctx = await tone.job(export_id)
    now = datetime.now(UTC)
    job = Job(
        id=ctx.job.id, kind="export", state="dead", attempts=3, max_attempts=3, created_at=now, updated_at=now
    )
    async with tone.pool.acquire() as conn, conn.transaction():
        await on_dead(conn, job)
    row = await tone.row(export_id)
    assert (row.state, row.error) == ("failed", FAILED_MESSAGE)
    assert rec.export_states() == ["failed"] and rec.events[0][2]  # published in the transaction


async def test_on_dead_hook_leaves_a_ready_export(tone: World, rec: Recorder) -> None:
    export_id = await tone.export([], "m4a")
    ctx = await tone.job(export_id)
    await export_handler(ctx)
    now = datetime.now(UTC)
    job = Job(
        id=ctx.job.id, kind="export", state="dead", attempts=3, max_attempts=3, created_at=now, updated_at=now
    )
    async with tone.pool.acquire() as conn, conn.transaction():
        await on_dead(conn, job)
    assert (await tone.row(export_id)).state == "ready"


# --- Review fixtures: offset audio, short video, VFR, anamorphic, HDR -----------------------

LEAD_MS = 278


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=120)


def _numbered_video(seconds: float) -> list[str]:
    return [
        "-f",
        "lavfi",
        "-i",
        f"nullsrc=s={VIDEO_W}x{VIDEO_H}:r={FPS}:d={seconds},geq=lum='{_GEQ}':cb=128:cr=128",
    ]


_X264 = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-g", str(FPS), "-pix_fmt", "yuv420p"]


@pytest.fixture(scope="module")
def review_sources(tmp_path_factory: pytest.TempPathFactory) -> dict[str, bytes]:
    d = tmp_path_factory.mktemp("h-review")
    for name, ms in (("tone11", 11_000), ("tone3", 3_000), ("tone7", 7_000), ("tone2", 2_000)):
        write_wav(d / f"{name}.wav", stepped_tone(ms))
    # Audio starting 278 ms after the container (and the video) starts.
    _ffmpeg(
        *_numbered_video(12),
        "-itsoffset",
        str(LEAD_MS / 1000),
        "-i",
        str(d / "tone11.wav"),
        "-map",
        "0:v",
        "-map",
        "1:a",
        *_X264,
        "-c:a",
        "pcm_s16le",
        str(d / "offset.mov"),
    )
    # 2.5 s of video, 3.0 s of audio.
    _ffmpeg(
        *_numbered_video(2.5), "-i", str(d / "tone3.wav"), *_X264, "-c:a", "pcm_s16le", str(d / "short.mov")
    )
    # Variable frame rate: frames 0-24 every 40 ms, then a 1 s gap (frame 25 at 2.0 s).
    _ffmpeg(
        *_numbered_video(6),
        "-i",
        str(d / "tone7.wav"),
        "-vf",
        "setpts='PTS+gte(N,25)/TB'",
        "-fps_mode",
        "passthrough",
        *_X264,
        "-c:a",
        "pcm_s16le",
        str(d / "vfr.mov"),
    )
    # Anamorphic 1440x1080 with 4:3 pixels: a stored ellipse that displays as a circle.
    _ffmpeg(
        "-f",
        "lavfi",
        "-i",
        "nullsrc=s=1440x1080:d=0.04,geq=lum='if(lt(pow((X-720)*4/3,2)+pow(Y-540,2),90000),235,16)'"
        ":cb=128:cr=128",
        "-frames:v",
        "1",
        str(d / "circle.png"),
    )
    _ffmpeg(
        "-loop",
        "1",
        "-framerate",
        str(FPS),
        "-t",
        "1.2",
        "-i",
        str(d / "circle.png"),
        "-i",
        str(d / "tone2.wav"),
        "-vf",
        "setsar=4/3",
        *_X264,
        "-c:a",
        "pcm_s16le",
        "-shortest",
        str(d / "anamorphic.mov"),
    )
    # 10-bit HLG (BT.2020), as phones record.
    _ffmpeg(
        *_numbered_video(2),
        "-i",
        str(d / "tone2.wav"),
        "-pix_fmt",
        "yuv420p10le",
        "-c:v",
        "libx265",
        "-preset",
        "ultrafast",
        "-x265-params",
        "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
        "-color_primaries",
        "bt2020",
        "-color_trc",
        "arib-std-b67",
        "-colorspace",
        "bt2020nc",
        "-tag:v",
        "hvc1",
        "-c:a",
        "pcm_s16le",
        str(d / "hlg.mov"),
    )
    names = ("offset", "short", "vfr", "anamorphic", "hlg")
    return {n: (d / f"{n}.mov").read_bytes() for n in names}


async def _review_world(pool: asyncpg.Pool, data: bytes, *, lead_ms: int = 0, pitch_ms: int = 400) -> World:
    with tempfile.TemporaryDirectory(prefix="cutline-h-test-") as tmp:
        src = Path(tmp) / "src"
        src.write_bytes(data)
        duration = await measure_audio_ms(src, cap_ms=60_000)  # the lead included
    words = make_words(duration, pitch_ms=pitch_ms, lead_ms=max(80, lead_ms + 60))
    return await make_world(pool, data, mime="video/quicktime", has_video=True, words=words)


def _probe_streams(path: Path) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    info = ffprobe(path)
    v = next(s for s in info["streams"] if s["codec_type"] == "video")
    a = next(s for s in info["streams"] if s["codec_type"] == "audio")
    return info["format"], v, a


@pytest.mark.parametrize(("fmt", "seed"), [("m4a", 0), ("mp4", 1), ("m4a", 2)])
async def test_audio_starting_after_the_container_leaks_nothing(
    pool: asyncpg.Pool, review_sources: dict[str, bytes], rec: Recorder, tmp_path: Path, fmt: str, seed: int
) -> None:
    """The transcript and timeline are on the container clock; the audio starts 278 ms in."""
    w = await _review_world(pool, review_sources["offset"], lead_ms=LEAD_MS)
    try:
        cuts = random_cuts(random.Random(300 + seed), w.words, w.duration_ms)
        # keep the silent lead-in and a join right after the tone starts
        cuts = [c for c in cuts if not (isinstance(c, WordCut) and c.start_word == 0)]
        cuts.append(PauseCut(0, LEAD_MS - 100, LEAD_MS + 37))
        tl = w.timeline(cuts)
        row = await run_export(w, await w.export(cuts, fmt))
        path = media_file(w, row, tmp_path)
        audio = decode_audio(path)
        check_audio_length(path, audio, tl.total_ms)
        expected = np.concatenate([np.zeros(LEAD_MS * SR // 1000, np.float32), stepped_tone(11_000)])
        assert check_matches_source(audio, expected, tl) == []
        rep = check_no_cut_audio(audio, tl, offset_ms=LEAD_MS)
        assert rep.failures == [] and rep.strict > 1000
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


async def test_audio_offset_beyond_the_sanity_bound_fails_permanently(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = export_mod.parse_source
    monkeypatch.setattr(export_mod, "parse_source", lambda data: replace(real(data), audio_offset_s=10.5))
    export_id = await tone.export([], "m4a")
    with pytest.raises(PermanentJobError):
        await export_handler(await tone.job(export_id))
    assert (await tone.row(export_id)).error == export_mod.AUDIO_OFFSET_MESSAGE


async def test_video_shorter_than_audio_keeps_the_tail(
    pool: asyncpg.Pool, review_sources: dict[str, bytes], rec: Recorder, tmp_path: Path
) -> None:
    w = await _review_world(pool, review_sources["short"])
    try:
        cuts: list[Cut] = [WordCut(2, 4)]  # the tail past 2.5 s (where the video ends) is kept
        tl = w.timeline(cuts)
        assert tl.kept[-1][1] == w.duration_ms >= 2950
        row = await run_export(w, await w.export(cuts, "mp4"))
        path = media_file(w, row, tmp_path)
        fmt, v, _ = _probe_streams(path)
        assert abs(float(v["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
        assert abs(float(fmt["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
        check_audio_length(path, decode_audio(path), tl.total_ms)
        nums = [frame_number(f) for f in decode_frames(path, VIDEO_W, VIDEO_H)]
        assert all(any(s <= n * FRAME_MS < e for s, e in tl.kept) for n in nums)
        assert nums[-1] == 62  # the last source frame, held to the end
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


def _vfr_times(n_frames: int) -> list[int]:
    return [n * FRAME_MS + (1000 if n >= 25 else 0) for n in range(n_frames)]


@pytest.mark.parametrize("seed", range(2))
async def test_variable_frame_rate_source(
    pool: asyncpg.Pool, review_sources: dict[str, bytes], rec: Recorder, tmp_path: Path, seed: int
) -> None:
    """Frames 0-24 every 40 ms, then nothing for a second: output 25 fps from 0, frames from kept ranges."""
    w = await _review_world(pool, review_sources["vfr"])
    try:
        cuts = random_cuts(random.Random(400 + seed), w.words, w.duration_ms)
        cuts.append(WordCut(0, 1))  # the first kept range starts after the first frame
        tl = w.timeline(cuts)
        row = await run_export(w, await w.export(cuts, "mp4"))
        path = media_file(w, row, tmp_path)
        _, v, _ = _probe_streams(path)
        assert v["r_frame_rate"] == "25/1" and float(v.get("start_time", 0)) == 0
        assert abs(float(v["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
        check_audio_length(path, decode_audio(path), tl.total_ms)
        assert check_frames(decode_frames(path, VIDEO_W, VIDEO_H), tl, _vfr_times(150)) == []
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


async def test_first_range_between_frames_still_starts_at_zero(
    video: World, rec: Recorder, tmp_path: Path
) -> None:
    cuts: list[Cut] = [PauseCut(0, 0, 10), WordCut(4, 6)]  # kept starts at 10 ms; frame 1 is at 40 ms
    tl = video.timeline(cuts)
    assert tl.kept[0][0] == 10
    row = await run_export(video, await video.export(cuts, "mp4"))
    path = media_file(video, row, tmp_path)
    _, v, _ = _probe_streams(path)
    assert float(v.get("start_time", 0)) == 0
    assert abs(float(v["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
    frames = decode_frames(path, VIDEO_W, VIDEO_H)
    assert frame_number(frames[0]) == 1  # not frame 0, which was cut
    assert check_frames(frames, tl) == []


def test_output_fps_rule() -> None:
    assert export_mod.output_fps("25/1", "15/1") == 25  # VFR: the low average doesn't win
    assert export_mod.output_fps("90000/1", "30000/1001") == Fraction(30000, 1001)
    assert export_mod.output_fps("15/1", "15/1") == 24  # floored
    assert export_mod.output_fps("120/1", "120/1") == 60  # capped
    assert export_mod.output_fps("0/0", "0/0") == 30


@pytest.mark.parametrize(
    ("aspect", "size"), [("source", (1920, 1080)), ("16:9", (1920, 1080)), ("9:16", (606, 1076))]
)
async def test_anamorphic_source_is_cropped_in_display_pixels(
    pool: asyncpg.Pool,
    review_sources: dict[str, bytes],
    rec: Recorder,
    tmp_path: Path,
    aspect: str,
    size: tuple[int, int],
) -> None:
    """1440x1080 with 4:3 pixels displays as 1920x1080; its ellipse displays as a circle."""
    w = await _review_world(pool, review_sources["anamorphic"], pitch_ms=300)
    try:
        row = await run_export(w, await w.export([WordCut(1, 2)], "mp4", aspect=aspect))
        assert (row.width, row.height) == size
        frame = decode_frames(media_file(w, row, tmp_path), *size)[5]
        ys, xs = np.nonzero(frame > 128)
        width, height = xs.max() - xs.min() + 1, ys.max() - ys.min() + 1
        scale = size[1] / 1080
        assert abs(height - 600 * scale) <= 6 and abs(width - height) <= 6, (width, height)  # round
        assert v_sar(media_file(w, row, tmp_path)) in ("1:1", None)
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


def v_sar(path: Path) -> str | None:
    _, v, _ = _probe_streams(path)
    sar: str | None = v.get("sample_aspect_ratio")
    return sar


@pytest.mark.parametrize("zscale", [True, False])
async def test_hdr_hlg_source(
    pool: asyncpg.Pool,
    review_sources: dict[str, bytes],
    rec: Recorder,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    zscale: bool,
) -> None:
    """10-bit HLG is tone-mapped to 8-bit SDR BT.709; without zscale it stays tagged HLG."""
    if not zscale:
        real = await export_mod.ffmpeg_filters()
        monkeypatch.setattr(export_mod, "ffmpeg_filters", _const(real - {"zscale"}))
    w = await _review_world(pool, review_sources["hlg"])
    try:
        cuts: list[Cut] = [WordCut(1, 2)]
        tl = w.timeline(cuts)
        row = await run_export(w, await w.export(cuts, "mp4"))
        path = media_file(w, row, tmp_path)
        _, v, _ = _probe_streams(path)
        assert v["pix_fmt"] == "yuv420p"
        if zscale:
            assert (v.get("color_transfer"), v.get("color_primaries")) == ("bt709", "bt709")
        else:
            assert (v.get("color_transfer"), v.get("color_primaries")) == ("arib-std-b67", "bt2020")
        assert abs(float(v["duration"]) * 1000 - tl.total_ms) <= FRAME_MS
        picture = decode_frames(path, VIDEO_W, VIDEO_H)[10]
        assert 30 < float(picture.mean()) < 220 and float(picture.std()) > 20  # a picture, not a wash
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)


# --- Fencing and permanent errors ------------------------------------------------------------


async def test_upload_is_skipped_if_the_export_changed_meanwhile(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    export_id = await tone.export([WordCut(3, 4)], "m4a")
    real = export_mod.verify_output

    async def then_someone_fails_it(path: Path, plan: Any) -> Any:
        facts = await real(path, plan)
        await tone.pool.execute("UPDATE exports SET state = 'failed', error = 'x' WHERE id = $1", export_id)
        return facts

    monkeypatch.setattr(export_mod, "verify_output", then_someone_fails_it)
    await export_handler(await tone.job(export_id))
    assert not any(k.startswith("exports/") for k in tone.storage.objects)
    assert (await tone.row(export_id)).state == "failed"


async def test_upload_is_fenced_on_the_job(
    tone: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    export_id = await tone.export([WordCut(3, 4)], "m4a")
    ctx = await tone.job(export_id)
    real = export_mod.verify_output

    async def then_the_lease_moves(path: Path, plan: Any) -> Any:
        facts = await real(path, plan)
        await tone.pool.execute("UPDATE jobs SET locked_by = 'someone-else' WHERE id = $1", ctx.job.id)
        return facts

    monkeypatch.setattr(export_mod, "verify_output", then_the_lease_moves)
    with pytest.raises(queue.LeaseLostError):
        await export_handler(ctx)
    assert not any(k.startswith("exports/") for k in tone.storage.objects)


async def test_a_filter_graph_ffmpeg_refuses_fails_permanently(
    video: World, rec: Recorder, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = export_mod.build_filtergraph
    monkeypatch.setattr(
        export_mod, "build_filtergraph", lambda plan: re.sub(r"crop=\d+:\d+", "crop=99999:99999", real(plan))
    )
    export_id = await video.export([WordCut(3, 4)], "mp4")
    with pytest.raises(PermanentJobError):
        await export_handler(await video.job(export_id))
    assert (await video.row(export_id)).state == "failed"


async def test_thousand_ranges_render(
    pool: asyncpg.Pool,
    sources: dict[str, bytes],
    rec: Recorder,
    tmp_path: Path,
    tone_pcm: npt.NDArray[np.float32],
) -> None:
    """1000+ ranges (33 batched audio gates, a 10-level binary search for the video)."""
    words = make_words(SOURCE_MS, pitch_ms=6, length_ms=3, lead_ms=2)
    w = await make_world(pool, sources["video"], mime="video/quicktime", has_video=True, words=words)
    try:
        cuts: list[Cut] = [WordCut(i, i + 1) for i in range(1, len(words) - 1, 2)]
        tl = w.timeline(cuts)
        assert len(tl.kept) >= 1000
        row = await run_export(w, await w.export(cuts, "mp4"))
        path = media_file(w, row, tmp_path)
        audio = decode_audio(path)
        check_audio_length(path, audio, tl.total_ms)
        assert check_matches_source(audio, tone_pcm, tl) == []
        nums = [frame_number(f) for f in decode_frames(path, VIDEO_W, VIDEO_H)]
        assert all(any(s <= n * FRAME_MS < e for s, e in tl.kept) for n in nums)
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", w.user_id)
