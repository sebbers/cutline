"""The clock: every stored time counts from the container start (docs/timeline.md, "Clock").

`fixtures/late_audio_burst.mp4` is 3 s of 64x64 video starting at 0 and a mono AAC track
that starts late (ffprobe: audio start_time 0.256 s; it was muxed with `-itsoffset 0.278`
and the AAC encoder's 1024-sample priming sits in front of that). The audio holds a
1 kHz burst from 1.0 s to 1.2 s of its own time, which is container time 1.278-1.478 s.
It was made with:

    ffmpeg -f lavfi -i "color=c=gray:s=64x64:r=25:d=3" -itsoffset 0.278 \\
      -f lavfi -i "aevalsrc='if(between(t,1,1.2),0.5*sin(2*PI*1000*t),0)':s=48000:d=2.722" \\
      -map 0:v -map 1:a -c:v libx264 -preset veryslow -crf 40 -pix_fmt yuv420p \\
      -c:a aac -b:a 48k -ac 1 -map_metadata -1 -fflags +bitexact \\
      -flags:v +bitexact -flags:a +bitexact late_audio_burst.mp4

The export cuts with ffmpeg's filter graph (`atrim` on frame timestamps) and the browser
plays by `currentTime`; both count from the container start. Before the fix the decodes
started at the first audio sample, so the burst showed up 256 ms early in the transcript
and the peaks, and every cut would have landed 256 ms off in the export.
"""

from __future__ import annotations

import json
import subprocess
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

import asyncpg
import numpy as np
import numpy.typing as npt
import pytest

from cutline_core import media as core_media
from cutline_core import queue
from cutline_core.media import MediaCheckError, probe_and_check
from cutline_core.models.jobs import JobKind
from cutline_core.queries import media_worker
from cutline_core.queue import ClaimedJob, JobContext
from cutline_core.settings import Settings, get_settings
from cutline_core.storage import InMemoryStorage
from cutline_core.timeline import Cut, PauseCut, Word, WordCut, compute_timeline
from cutline_worker import peaks as peaks_mod
from cutline_worker import transcribe as transcribe_mod
from cutline_worker.export import export_handler
from cutline_worker.peaks import compute_peaks, parse_peaks, peaks_handler
from cutline_worker.probe import probe_handler
from cutline_worker.transcribe import ChunkTranscript, RawWord, make_transcribe_handler, transcribe_file

FIXTURE = Path(__file__).parent / "fixtures" / "late_audio_burst.mp4"
BURST_MS = (1278, 1478)  # container time
# AAC smears a hard-edged burst by a few ms either way.
TOLERANCE_MS = 12
LOUD = 0.08  # the burst is at 0.5 of full scale; the rest is digital silence


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=60)


def loud_span_ms(samples: npt.NDArray[np.float32], rate: int) -> tuple[float, float] | None:
    """[first, last] loud sample of float audio, in ms from its first sample."""
    idx = np.nonzero(np.abs(samples) > LOUD)[0]
    if idx.size == 0:
        return None
    return idx[0] * 1000 / rate, (idx[-1] + 1) * 1000 / rate


def loud_runs_ms(
    samples: npt.NDArray[np.float32], rate: int, *, min_gap_ms: int = 50
) -> list[tuple[float, float]]:
    """Every loud run (runs closer than `min_gap_ms` merge), in ms from the first sample."""
    idx = np.nonzero(np.abs(samples) > LOUD)[0]
    runs: list[list[int]] = []
    for i in idx.tolist():
        if runs and i - runs[-1][1] < min_gap_ms * rate // 1000:
            runs[-1][1] = i
        else:
            runs.append([i, i])
    return [(a * 1000 / rate, (b + 1) * 1000 / rate) for a, b in runs]


class BurstTranscriber:
    """A fake model that reports one word per burst it hears, in seconds relative to the
    audio it was handed, exactly as a real model would."""

    model_name = "fake-burst"

    def transcribe(self, audio: npt.NDArray[np.float32]) -> ChunkTranscript:
        words = [
            RawWord(f" beep{i}", start / 1000, end / 1000, 0.99)
            for i, (start, end) in enumerate(loud_runs_ms(audio, 16000))
        ]
        return ChunkTranscript(words=words, language="en")


def test_the_fixture_has_video_at_zero_and_audio_starting_late() -> None:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(FIXTURE)],
        check=True,
        capture_output=True,
        timeout=30,
    ).stdout
    data = json.loads(out)
    starts = {s["codec_type"]: float(s["start_time"]) for s in data["streams"]}
    assert float(data["format"]["start_time"]) == 0.0
    assert starts["video"] == 0.0
    assert 0.25 <= starts["audio"] <= 0.28


async def test_the_export_filter_graph_hears_the_burst_at_its_container_time(tmp_path: Path) -> None:
    """Ground truth, independent of our decodes: trim the way the export does."""
    out = tmp_path / "trim.s16"
    lo, hi = BURST_MS[0] - 100, BURST_MS[1] + 100
    ffmpeg(
        "-i", str(FIXTURE),
        "-filter_complex", f"[0:a]atrim=start={lo / 1000}:end={hi / 1000},asetpts=PTS-STARTPTS[a]",
        "-map", "[a]", "-ac", "1", "-ar", "16000", "-f", "s16le", str(out),
    )  # fmt: skip
    samples = (np.frombuffer(out.read_bytes(), dtype="<i2") / 32768).astype(np.float32)
    span = loud_span_ms(samples, 16000)
    assert span is not None
    assert abs(lo + span[0] - BURST_MS[0]) <= TOLERANCE_MS
    assert abs(lo + span[1] - BURST_MS[1]) <= TOLERANCE_MS


async def _check_pipeline(tmp_path: Path) -> None:
    """probe -> transcribe -> peaks: the burst sits at its container time in all three."""
    probed = await probe_and_check(FIXTURE, Settings())
    assert 250 <= probed.audio_offset_ms <= 280
    # duration_ms is where the audio ends on the container clock (0.256 s + 2.743 s).
    assert abs(probed.duration_ms - 3000) <= 25, probed.duration_ms

    result = await transcribe_file(
        FIXTURE, duration_ms=probed.duration_ms, transcriber=BurstTranscriber(), workdir=tmp_path
    )
    assert [w.text for w in result.words] == ["beep0"]
    word = result.words[0]
    assert abs(word.start_ms - BURST_MS[0]) <= TOLERANCE_MS, word
    assert abs(word.end_ms - BURST_MS[1]) <= TOLERANCE_MS, word

    bucket_ms, count, decoded_ms, pairs = parse_peaks(
        await compute_peaks(FIXTURE, duration_ms=probed.duration_ms)
    )
    assert abs(decoded_ms - probed.duration_ms) <= 25
    loud = np.nonzero(np.maximum(np.abs(pairs[:, 0].astype(int)), pairs[:, 1]) > LOUD * 32768)[0]
    assert loud.size > 0
    assert abs(loud[0] * bucket_ms - BURST_MS[0]) <= bucket_ms + TOLERANCE_MS, loud[0]
    assert abs((loud[-1] + 1) * bucket_ms - BURST_MS[1]) <= bucket_ms + TOLERANCE_MS, loud[-1]
    assert count * bucket_ms >= BURST_MS[1]


async def test_probe_transcribe_and_peaks_use_the_container_clock(tmp_path: Path) -> None:
    await _check_pipeline(tmp_path)


async def test_regression_decoding_from_the_first_audio_sample_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decode before the fix (no leading pad) puts the burst ~256 ms early."""

    def old_decode_args(rate: int) -> list[str]:
        return ["-map", "0:a:0", "-ac", "1", "-ar", str(rate), "-f", "s16le", "-acodec", "pcm_s16le"]

    for module in (core_media, transcribe_mod, peaks_mod):
        monkeypatch.setattr(module, "audio_decode_args", old_decode_args)
    with pytest.raises(AssertionError):
        await _check_pipeline(tmp_path)

    # And by how much: the whole offset.
    result = await transcribe_file(
        FIXTURE, duration_ms=3000, transcriber=BurstTranscriber(), workdir=tmp_path
    )
    assert abs(result.words[0].start_ms - (BURST_MS[0] - 256)) <= TOLERANCE_MS


async def test_audio_starting_more_than_10_s_late_is_refused(tmp_path: Path) -> None:
    src = tmp_path / "very_late.mp4"
    ffmpeg(
        "-f", "lavfi", "-i", "color=c=gray:s=32x32:r=5:d=12",
        "-itsoffset", "10.5", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
        "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", str(src),
    )  # fmt: skip
    with pytest.raises(MediaCheckError) as err:
        await probe_and_check(src, Settings())
    assert err.value.code == "audio_offset"
    assert "starts 10.5 s into the file" in err.value.message


def _probe_json(fmt_start: str | None, audio_start: str | None) -> dict[str, object]:
    fmt: dict[str, object] = {"format_name": "mov,mp4,m4a,3gp,3g2,mj2", "duration": "5.0"}
    audio: dict[str, object] = {"codec_type": "audio", "codec_name": "aac", "sample_rate": "48000"}
    if fmt_start is not None:
        fmt["start_time"] = fmt_start
    if audio_start is not None:
        audio["start_time"] = audio_start
    video = {"codec_type": "video", "codec_name": "h264", "width": 64, "height": 64, "start_time": "0.0"}
    return {"format": fmt, "streams": [video, audio]}


@pytest.mark.parametrize(
    ("fmt_start", "audio_start", "offset"),
    [
        ("0.000000", "0.278000", 278),
        ("1.500000", "1.750000", 250),  # the container clock starts at format.start_time
        ("0.000000", "0.000000", 0),
        (None, None, 0),  # missing start times mean 0
        ("0.000000", "N/A", 0),
        ("0.100000", "0.000000", -100),
    ],
)
def test_parse_ffprobe_records_the_audio_offset(
    fmt_start: str | None, audio_start: str | None, offset: int
) -> None:
    result = core_media.parse_ffprobe(_probe_json(fmt_start, audio_start), size_bytes=10)
    assert result.audio_offset_ms == offset


@pytest.mark.parametrize(("offset", "ok"), [(0, True), (10_000, True), (10_001, False), (-1, False)])
def test_the_audio_offset_check(offset: int, ok: bool) -> None:
    if ok:
        core_media.check_audio_offset(offset)
    else:
        with pytest.raises(MediaCheckError) as err:
            core_media.check_audio_offset(offset)
        assert err.value.code == "audio_offset"


# --- the handlers, against Postgres --------------------------------------------------


@dataclass
class Processed:
    row: media_worker.MediaRow
    words: list[asyncpg.Record]
    stored: bytes
    peaks: bytes | None
    exports: list[bytes]  # the rendered m4a of each edit in `export_cuts`, in order


async def run_handlers(
    data: bytes, monkeypatch: pytest.MonkeyPatch, export_cuts: Sequence[list[dict[str, int | str]]] = ()
) -> Processed:
    """probe -> transcribe -> peaks (-> an m4a export per edit) through the real handlers."""

    async def no_enqueue(*args: object, **kwargs: object) -> None:
        return None

    monkeypatch.setattr(queue, "enqueue", no_enqueue)  # the test runs the follow-ups itself
    pool = await asyncpg.create_pool(get_settings().database_url, min_size=1, max_size=2)
    assert pool is not None
    storage = InMemoryStorage()
    user_id = await pool.fetchval(
        "INSERT INTO users (email) VALUES ($1) RETURNING id", f"clock-{uuid4().hex}@x.io"
    )
    try:
        project_id = await pool.fetchval(
            "INSERT INTO projects (owner_id, title) VALUES ($1, 'clock') RETURNING id", user_id
        )
        key = f"media/{uuid4()}"
        media_id = await pool.fetchval(
            """INSERT INTO media (project_id, state, storage_key, original_filename, mime, size_bytes)
               VALUES ($1, 'uploaded', $2, 'clip.mp4', 'video/mp4', $3) RETURNING id""",
            project_id,
            key,
            len(data),
        )
        await storage.put_bytes(key, data, content_type="video/mp4")

        async def ctx(kind: JobKind, payload: dict[str, str] | None = None) -> JobContext:
            payload = payload or {"media_id": str(media_id)}
            job_id = await pool.fetchval(
                """INSERT INTO jobs (kind, project_id, payload, state, attempts, max_attempts, locked_by,
                                     lease_until)
                   VALUES ($1, $2, $3::jsonb, 'running', 1, 3, 'test', now() + interval '1 hour')
                   RETURNING id""",
                kind,
                project_id,
                json.dumps(payload),
            )
            job = ClaimedJob(
                id=job_id,
                kind=kind,
                payload=payload,
                attempts=1,
                max_attempts=3,
                project_id=project_id,
            )
            return JobContext(job=job, pool=pool, storage=storage, settings=Settings(), worker_id="test")

        await probe_handler(await ctx("probe"))
        stored_after_probe = await storage.get_bytes(key)
        await make_transcribe_handler(lambda s: BurstTranscriber())(await ctx("transcribe"))
        await peaks_handler(await ctx("peaks"))

        async with pool.acquire() as conn:
            row = await media_worker.get_media(conn, media_id)
        assert row is not None and row.state == "ready", row
        words = await pool.fetch(
            """SELECT w.start_ms, w.end_ms FROM words w JOIN transcripts t ON t.id = w.transcript_id
               WHERE t.media_id = $1 ORDER BY w.idx""",
            media_id,
        )
        assert await storage.get_bytes(key) == stored_after_probe  # only probe writes the source
        peaks = await storage.get_bytes(row.peaks_key) if row.peaks_key else None

        exports: list[bytes] = []
        transcript_id = await pool.fetchval("SELECT id FROM transcripts WHERE media_id = $1", media_id)
        for revision, cuts in enumerate(export_cuts, start=1):
            await pool.execute(
                """INSERT INTO edits (project_id, revision, base_transcript_version, transcript_id, cuts)
                   VALUES ($1, $2, 1, $3, $4::jsonb)""",
                project_id,
                revision,
                transcript_id,
                json.dumps(cuts),
            )
            export_id = await pool.fetchval(
                """INSERT INTO exports (project_id, revision, format, captions, aspect)
                   VALUES ($1, $2, 'm4a', 'none', 'source') RETURNING id""",
                project_id,
                revision,
            )
            await export_handler(await ctx("export", {"export_id": str(export_id)}))
            export_key = await pool.fetchval(
                "SELECT storage_key FROM exports WHERE id = $1 AND state = 'ready'", export_id
            )
            assert export_key is not None
            exports.append(await storage.get_bytes(export_key))
        return Processed(row=row, words=list(words), stored=stored_after_probe, peaks=peaks, exports=exports)
    finally:
        await pool.execute("DELETE FROM users WHERE id = $1", user_id)
        await pool.close()


@pytest.mark.db
async def test_the_handlers_store_the_offset_and_container_times(monkeypatch: pytest.MonkeyPatch) -> None:
    """The offset is recorded, and the stored words and peaks put the burst at its
    container time. The file itself starts at 0, so it is stored untouched."""
    done = await run_handlers(FIXTURE.read_bytes(), monkeypatch)
    assert done.stored == FIXTURE.read_bytes()
    assert done.row.audio_offset_ms == 256
    assert len(done.words) == 1
    assert abs(done.words[0]["start_ms"] - BURST_MS[0]) <= TOLERANCE_MS
    assert abs(done.words[0]["end_ms"] - BURST_MS[1]) <= TOLERANCE_MS
    assert done.peaks is not None
    bucket_ms, _, _, pairs = parse_peaks(done.peaks)
    loud = np.nonzero(pairs[:, 1] > LOUD * 32768)[0]
    assert abs(loud[0] * bucket_ms - BURST_MS[0]) <= bucket_ms + TOLERANCE_MS


# --- a container that starts after 0: normalized at probe ------------------------------
#
# `fixtures/late_container_burst.mp4`: every stream starts late (video 1.000 s, audio
# 0.978 s with the AAC priming, so format.start_time is 0.978 s). The same 1 kHz burst sits
# 1.0 s into the audio's own samples. Made like late_audio_burst.mp4, without -itsoffset,
# with `-c:a aac ... -output_ts_offset 1.0`, `d=3` for the audio.
#
# Chrome counts currentTime from timestamp 0 (it played the burst at 1.999 s), ffmpeg from
# format.start_time (1.021 s). Probe remuxes the file so the container starts at 0; then
# both say 1.021 s (checked in Chrome on the normalized file: docs/timeline.md, "Clock").

LATE_CONTAINER = Path(__file__).parent / "fixtures" / "late_container_burst.mp4"
LATE_CONTAINER_BURST_MS = (1021, 1221)


def _starts(path: Path) -> tuple[float, dict[str, float]]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)],
        check=True,
        capture_output=True,
        timeout=30,
    ).stdout
    data = json.loads(out)
    return float(data["format"]["start_time"]), {
        s["codec_type"]: float(s["start_time"]) for s in data["streams"]
    }


@pytest.mark.parametrize(
    ("fmt", "container", "earliest", "expected"),
    [
        (core_media.MP4_FAMILY, 0.978, 0.978, True),
        (core_media.MP4_FAMILY, 0.0008, 0.0008, False),  # within the 1 ms tolerance
        (core_media.MP4_FAMILY, 0.0, 0.0, False),
        (core_media.MP4_FAMILY, -0.021, -0.021, True),
        (core_media.MP4_FAMILY, 0.0, -0.05, True),  # a stream before the format start
        (core_media.MP4_FAMILY, 0.0, None, False),
        ("mp3", 0.025057, 0.025057, False),  # the decoder delay, dropped by ffmpeg and browsers
        ("wav", 0.0, None, False),
    ],
)
def test_which_files_are_normalized(
    fmt: str, container: float, earliest: float | None, expected: bool
) -> None:
    result = core_media.ProbeResult(
        format_name=fmt,
        size_bytes=1,
        duration_ms=1000,
        has_audio=True,
        audio_codec="aac",
        sample_rate=48000,
        channels=1,
        has_video=False,
        video_codec=None,
        width=None,
        height=None,
        container_start_s=container,
        earliest_stream_start_s=earliest,
    )
    assert core_media.needs_normalizing(result) is expected


def test_the_late_container_fixture_starts_late() -> None:
    fmt_start, starts = _starts(LATE_CONTAINER)
    assert fmt_start == pytest.approx(0.978)
    assert starts == {"video": pytest.approx(1.0), "audio": pytest.approx(0.978)}


async def test_normalizing_starts_the_container_at_0_and_keeps_the_content_times(tmp_path: Path) -> None:
    out = await core_media.normalize_container(LATE_CONTAINER, tmp_path, Settings())
    assert out is not None
    fmt_start, starts = _starts(out)
    assert fmt_start == 0.0 and starts["audio"] == 0.0
    assert starts["video"] < 0.05  # the video keeps its own 22 ms lead over the audio
    # Idempotent: a normalized file needs nothing more.
    assert await core_media.normalize_container(out, tmp_path / "again", Settings()) is None
    assert await core_media.normalize_container(FIXTURE, tmp_path, Settings()) is None
    probed = await probe_and_check(out, Settings())
    result = await transcribe_file(
        out, duration_ms=probed.duration_ms, transcriber=BurstTranscriber(), workdir=tmp_path
    )
    word = result.words[0]
    assert abs(word.start_ms - LATE_CONTAINER_BURST_MS[0]) <= TOLERANCE_MS, word
    assert abs(word.end_ms - LATE_CONTAINER_BURST_MS[1]) <= TOLERANCE_MS, word


async def test_a_normalized_file_over_the_upload_limit_is_refused(tmp_path: Path) -> None:
    # The remux adds an edit list and moves the index, so this file grows by a few bytes.
    limit = LATE_CONTAINER.stat().st_size
    with pytest.raises(MediaCheckError) as err:
        await core_media.normalize_container(LATE_CONTAINER, tmp_path, Settings(max_upload_bytes=limit))
    assert err.value.code == "too_large"
    assert "Once prepared for editing" in err.value.message


async def test_a_failed_remux_fails_the_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    def broken(src: Path, dest: Path, muxer: str) -> list[str]:
        return ["ffmpeg", "-v", "error", "-i", f"file:{src}", "-f", "no_such_muxer", f"file:{dest}"]

    monkeypatch.setattr(core_media, "remux_args", broken)
    with pytest.raises(MediaCheckError) as err:
        await core_media.normalize_container(LATE_CONTAINER, tmp_path, Settings())
    assert err.value.code == "normalize_failed"


@pytest.mark.db
async def test_probe_stores_the_normalized_file_and_the_transcript_matches_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    original = LATE_CONTAINER.read_bytes()
    done = await run_handlers(original, monkeypatch)
    stored = tmp_path / "stored.mp4"
    stored.write_bytes(done.stored)
    fmt_start, starts = _starts(stored)
    assert fmt_start == 0.0 and starts["audio"] == 0.0
    assert done.row.size_bytes == len(done.stored) != len(original)
    assert done.row.audio_offset_ms == 0
    assert len(done.words) == 1
    assert abs(done.words[0]["start_ms"] - LATE_CONTAINER_BURST_MS[0]) <= TOLERANCE_MS
    assert abs(done.words[0]["end_ms"] - LATE_CONTAINER_BURST_MS[1]) <= TOLERANCE_MS


# --- one clock for transcript, peaks AND export ------------------------------------------
#
# `audio_gap_300ms.mp4` / `audio_gap_50ms.mp4`: 4 s of video and a mono AAC track with a
# 1 kHz burst at 0.5-0.6 s and one at 2.0-2.2 s of its samples, whose timestamps jump by
# 300 ms (50 ms) at 1.0 s (a dropped stretch, as in some screen recordings). Made with:
#
#     ffmpeg -f lavfi -i "color=c=gray:s=64x64:r=25:d=4" \
#       -f lavfi -i "aevalsrc='0.5*sin(2*PI*1000*t)*(between(t,0.5,0.6)+between(t,2,2.2))':s=48000:d=3.5" \
#       -filter_complex "[1:a]asetnsamples=n=1024,asetpts='PTS+if(gte(T,1),0.3/TB,0)'[a]" \
#       -map 0:v -map "[a]" -c:v libx264 -preset veryslow -crf 40 -pix_fmt yuv420p \
#       -c:a aac -b:a 48k -ac 1 -map_metadata -1 -fflags +bitexact \
#       -flags:v +bitexact -flags:a +bitexact audio_gap_300ms.mp4
#
# Chrome plays the second burst at currentTime 2.000 s for both (it ignores the jump:
# sample count after the first frame), so that is the clock (`audio_clock_filters`).

CLOCK_CASES = {
    # fixture: the bursts' container times (ms), as Chrome plays them
    "late_audio_burst.mp4": [(1278, 1478)],
    "late_container_burst.mp4": [(1021, 1221)],
    "audio_gap_300ms.mp4": [(500, 600), (2000, 2200)],
    "audio_gap_50ms.mp4": [(500, 600), (2000, 2200)],
}
# AAC around a hard-edged burst, plus the export's 5 ms fades at a cut.
EXPORT_TOLERANCE_MS = 15


def _decode_m4a(data: bytes, tmp: Path) -> npt.NDArray[np.float32]:
    path = tmp / f"export-{uuid4().hex}.m4a"
    path.write_bytes(data)
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
        check=True,
        capture_output=True,
        timeout=60,
    ).stdout
    return (np.frombuffer(out, dtype="<i2") / 32768).astype(np.float32)


def test_one_clock_filter_is_used_everywhere() -> None:
    from cutline_worker import export as export_mod

    clock = core_media.audio_clock_filters()
    assert clock in " ".join(core_media.audio_decode_args(16000))
    plan = export_mod.RenderPlan(
        fmt="m4a", kept=((0, 1000),), total_ms=1000, source_duration_ms=1000, frame=None, fps=None,
        channels=1, burn_in=None,
    )  # fmt: skip
    assert export_mod.audio_lead(plan).startswith(clock + ",")


@pytest.mark.db
@pytest.mark.parametrize("name", list(CLOCK_CASES))
async def test_transcript_peaks_and_export_hear_each_burst_at_the_same_time(
    name: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """For each fixture: every burst's transcript word and peaks sit at its container time
    (as Chrome plays it); an export of the whole edit has each burst at that same time (the
    export's input clock is the transcript's); and a second export with a cut has the kept
    bursts exactly where the timeline puts them and nothing loud anywhere else. With two
    bursts the cut removes the last burst's word (none of it may survive); with one, it cuts
    the silence before the burst up to the padding (a clock off by the offset would clip
    the burst or move it)."""
    bursts = CLOCK_CASES[name]
    data = (Path(__file__).parent / "fixtures" / name).read_bytes()
    n = len(bursts)
    if n > 1:
        second: list[dict[str, int | str]] = [{"kind": "words", "start_word": n - 1, "end_word": n}]
        second_cuts: list[Cut] = [WordCut(n - 1, n)]
    else:
        lo, hi = 100, bursts[0][0] - 60
        second = [{"kind": "pause", "gap": 0, "start_ms": lo, "end_ms": hi}]
        second_cuts = [PauseCut(0, lo, hi)]
    done = await run_handlers(data, monkeypatch, export_cuts=[[], second])

    # The transcript and the peaks.
    assert len(done.words) == n, done.words
    for w, (start, end) in zip(done.words, bursts, strict=True):
        assert abs(w["start_ms"] - start) <= TOLERANCE_MS, (name, dict(w))
        assert abs(w["end_ms"] - end) <= TOLERANCE_MS, (name, dict(w))
    assert done.peaks is not None
    bucket_ms, _, _, pairs = parse_peaks(done.peaks)
    loud = (pairs[:, 1] > LOUD * 32768).astype(np.float32)
    peak_runs = loud_runs_ms(loud, 1000 // bucket_ms)
    assert len(peak_runs) == n, peak_runs
    for (ps, pe), (start, end) in zip(peak_runs, bursts, strict=True):
        assert abs(ps - start) <= bucket_ms + TOLERANCE_MS and abs(pe - end) <= bucket_ms + TOLERANCE_MS

    # The whole edit, exported: the export's input clock puts each burst where the words are.
    whole = _decode_m4a(done.exports[0], tmp_path)
    assert done.row.duration_ms is not None
    assert abs(whole.size / 16 - done.row.duration_ms) <= 10  # C4, m4a: within 10 ms
    runs = loud_runs_ms(whole, 16000)
    assert len(runs) == n, runs
    for (rs, re_), w in zip(runs, done.words, strict=True):
        assert abs(rs - w["start_ms"]) <= EXPORT_TOLERANCE_MS, (name, runs, dict(w))
        assert abs(re_ - w["end_ms"]) <= EXPORT_TOLERANCE_MS, (name, runs, dict(w))

    # The edit with a cut: the loud samples are exactly the kept bursts at their edited times.
    words = [Word(i, w["start_ms"], w["end_ms"]) for i, w in enumerate(done.words)]
    kept_words = words[: n - 1] if n > 1 else words
    tl = compute_timeline(words, done.row.duration_ms, second_cuts)
    cut = _decode_m4a(done.exports[1], tmp_path)
    assert abs(cut.size / 16 - tl.total_ms) <= 10
    runs = loud_runs_ms(cut, 16000)
    assert len(runs) == len(kept_words), (name, runs)
    for (rs, re_), kw in zip(runs, kept_words, strict=True):
        assert abs(rs - tl.source_to_edited(kw.start_ms)) <= EXPORT_TOLERANCE_MS, (name, runs)
        assert abs(re_ - tl.source_to_edited(kw.end_ms)) <= EXPORT_TOLERANCE_MS, (name, runs)
    allowed = np.zeros(cut.size, dtype=bool)
    for kw in kept_words:
        a = tl.source_to_edited(kw.start_ms) - EXPORT_TOLERANCE_MS
        b = tl.source_to_edited(kw.end_ms) + EXPORT_TOLERANCE_MS
        allowed[max(0, a * 16) : b * 16] = True
    assert float(np.abs(cut[~allowed]).max(initial=0.0)) < 0.01, name
