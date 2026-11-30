"""ffprobe parsing and the C7 checks (Track C). Uses the real ffprobe on generated clips."""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

import pytest

from cutline_core.media import (
    INPUT_SAFETY_ARGS,
    MediaCheckError,
    ProbeResult,
    check_decoded_length,
    check_limits,
    ffprobe_args,
    measure_audio_ms,
    parse_ffprobe,
    probe_and_check,
    probe_file,
    run_process,
)
from cutline_core.settings import Settings


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True, timeout=60)


@pytest.fixture(scope="module")
def clips(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Path]:
    d = tmp_path_factory.mktemp("clips")
    out = {
        "m4a": d / "tone.m4a",
        "wav": d / "tone.wav",
        "mp3": d / "tone.mp3",
        "mp4": d / "video.mp4",
        "silent_mp4": d / "silent.mp4",
        "ogg": d / "tone.ogg",
        "png": d / "image.png",
        "vbr": d / "noxing.mp3",
    }
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "aac", str(out["m4a"]))
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=1.5:sample_rate=22050", str(out["wav"]))
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=1", str(out["mp3"]))
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(out["mp4"]),
    )  # fmt: skip
    ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=1",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", str(out["silent_mp4"]),
    )  # fmt: skip
    ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libvorbis", str(out["ogg"]))
    ffmpeg("-f", "lavfi", "-i", "testsrc=size=64x64:duration=1", "-frames:v", "1", str(out["png"]))
    # VBR with no Xing header: 5 s of loud noise (high bitrate) then 55 s of silence
    # (low bitrate). ffprobe estimates the length from the first frames' bitrate.
    ffmpeg(
        "-f", "lavfi", "-i", "anoisesrc=d=5:c=white:a=0.5:r=44100",
        "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=55",
        "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1",
        "-c:a", "libmp3lame", "-q:a", "0", "-write_xing", "0", str(out["vbr"]),
    )  # fmt: skip
    return out


def settings(**kw: Any) -> Settings:
    return Settings(**kw)


async def test_probe_audio_only_m4a(clips: dict[str, Path]) -> None:
    r = await probe_and_check(clips["m4a"], settings())
    assert r.has_audio and not r.has_video
    assert r.width is None and r.height is None
    assert r.sample_rate == 44100
    assert abs(r.duration_ms - 2000) <= 50
    assert r.size_bytes == clips["m4a"].stat().st_size


async def test_probe_video(clips: dict[str, Path]) -> None:
    r = await probe_and_check(clips["mp4"], settings())
    assert r.has_video and r.has_audio
    assert (r.width, r.height) == (320, 240)
    assert abs(r.duration_ms - 2000) <= 100


async def test_probe_wav_and_mp3(clips: dict[str, Path]) -> None:
    wav = await probe_and_check(clips["wav"], settings())
    assert wav.format_name == "wav" and wav.sample_rate == 22050 and wav.duration_ms == 1500
    mp3 = await probe_and_check(clips["mp3"], settings())
    assert mp3.format_name == "mp3" and not mp3.has_video


async def test_video_without_audio_is_rejected(clips: dict[str, Path]) -> None:
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(clips["silent_mp4"], settings())
    assert e.value.code == "no_audio"


async def test_text_file_named_mp4_is_not_media(tmp_path: Path) -> None:
    # The name and whatever mime the client claimed are irrelevant: ffprobe decides.
    fake = tmp_path / "movie.mp4"
    fake.write_bytes(b"this is not a video\n" * 100)
    with pytest.raises(MediaCheckError) as e:
        await probe_file(fake)
    assert e.value.code == "not_media"
    assert e.value.message == "This file isn't a media file we can read."


async def test_empty_file_is_not_media(tmp_path: Path) -> None:
    empty = tmp_path / "empty.wav"
    empty.write_bytes(b"")
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(empty, settings())
    assert e.value.code == "not_media"


async def test_format_whitelist_stops_concat_and_playlist_files(tmp_path: Path) -> None:
    """A concat script would make ffmpeg open other files or URLs.

    With our input arguments ffprobe refuses the concat demuxer outright ("not on
    whitelist"); without them the concat demuxer runs and tries to open the entry.
    """
    script = tmp_path / "upload.mp4"
    script.write_text("ffconcat version 1.0\nfile http://127.0.0.1:1/x.mp3\nfile /etc/hosts\n")

    code, _, stderr = await run_process(ffprobe_args(script), timeout_s=30)
    assert code != 0 and b"not on whitelist" in stderr

    unguarded = [a for a in ffprobe_args(script) if a not in INPUT_SAFETY_ARGS]
    assert len(unguarded) == len(ffprobe_args(script)) - len(INPUT_SAFETY_ARGS)
    _, _, stderr = await run_process(unguarded, timeout_s=30)
    assert b"not on whitelist" not in stderr and b"concat" in stderr  # the demuxer ran

    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(script, settings())
    assert e.value.code == "unsupported_format"


@pytest.mark.parametrize("name", ["ogg", "png"])
async def test_other_formats_are_unsupported(clips: dict[str, Path], name: str) -> None:
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(clips[name], settings())
    assert e.value.code == "unsupported_format"


async def test_size_limit_uses_the_real_file_size(clips: dict[str, Path]) -> None:
    size = clips["m4a"].stat().st_size
    await probe_and_check(clips["m4a"], settings(max_upload_bytes=size))
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(clips["m4a"], settings(max_upload_bytes=size - 1))
    assert e.value.code == "too_large"


async def test_duration_limit(clips: dict[str, Path]) -> None:
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(clips["m4a"], settings(max_duration_ms=1000))
    assert e.value.code == "too_long"
    assert "limit" in e.value.message


async def test_probe_timeout_is_a_check_error(clips: dict[str, Path]) -> None:
    with pytest.raises(MediaCheckError) as e:
        await probe_file(clips["m4a"], timeout_s=0)
    assert e.value.code == "probe_timeout"


def _probe(**kw: Any) -> ProbeResult:
    base: dict[str, Any] = {
        "format_name": "mp3",
        "size_bytes": 10,
        "duration_ms": 1000,
        "has_audio": True,
        "audio_codec": "mp3",
        "sample_rate": 44100,
        "channels": 2,
        "has_video": False,
        "video_codec": None,
        "width": None,
        "height": None,
    }
    base.update(kw)
    return ProbeResult(**base)


def test_check_limits_boundaries() -> None:
    s = settings(max_upload_bytes=100, max_duration_ms=5000)
    check_limits(_probe(size_bytes=100, duration_ms=5000), s)
    for probe, code in [
        (_probe(size_bytes=101), "too_large"),
        (_probe(duration_ms=5001), "too_long"),
        (_probe(duration_ms=0), "no_duration"),
        (_probe(has_audio=False), "no_audio"),
        (_probe(format_name="matroska,webm"), "unsupported_format"),
    ]:
        with pytest.raises(MediaCheckError) as e:
            check_limits(probe, s)
        assert e.value.code == code


def test_parse_ignores_cover_art_and_falls_back_to_stream_duration() -> None:
    data = {
        "format": {"format_name": "mp3"},
        "streams": [
            {"codec_type": "audio", "codec_name": "mp3", "sample_rate": "48000", "duration": "3.2505"},
            {
                "codec_type": "video",
                "codec_name": "mjpeg",
                "width": 500,
                "height": 500,
                "disposition": {"attached_pic": 1},
            },
        ],
    }
    r = parse_ffprobe(data, size_bytes=5)
    assert r.duration_ms == 3250 or r.duration_ms == 3251
    assert not r.has_video and r.width is None
    assert r.sample_rate == 48000


@pytest.mark.parametrize("data", [{}, {"format": {}}, {"streams": []}, {"format": [], "streams": []}])
def test_parse_rejects_malformed_output(data: dict[str, Any]) -> None:
    with pytest.raises(MediaCheckError) as e:
        parse_ffprobe(data, size_bytes=1)
    assert e.value.code == "not_media"


def test_parse_handles_junk_numbers() -> None:
    data = {
        "format": {"format_name": "wav", "duration": "N/A"},
        "streams": [{"codec_type": "audio", "sample_rate": "nan", "duration": "inf"}],
    }
    r = parse_ffprobe(data, size_bytes=1)
    assert r.duration_ms == 0 and r.sample_rate is None and r.has_audio


def test_decoded_length_check() -> None:
    check_decoded_length(10_500, 10_000)
    check_decoded_length(9_000, 10_000)
    with pytest.raises(MediaCheckError) as e:
        check_decoded_length(10_501, 10_000)
    assert e.value.code == "duration_mismatch"


async def test_vbr_mp3_without_xing_gets_its_measured_duration(clips: dict[str, Path]) -> None:
    header = await probe_file(clips["vbr"])
    assert header.duration_ms < 30_000  # ffprobe's bitrate estimate is far off the real 60 s
    r = await probe_and_check(clips["vbr"], settings(max_duration_ms=61_000))
    assert abs(r.duration_ms - 60_000) <= 50
    assert r.container_duration_ms == header.duration_ms


async def test_measure_is_capped(clips: dict[str, Path]) -> None:
    assert await measure_audio_ms(clips["vbr"], cap_ms=7_000) == 7_000
    assert abs(await measure_audio_ms(clips["wav"], cap_ms=7_000) - 1500) <= 1


async def test_vbr_mp3_over_the_limit_is_rejected_on_its_real_length(clips: dict[str, Path]) -> None:
    # The header says about 18 s, under the 30 s limit; the audio is 60 s.
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(clips["vbr"], settings(max_duration_ms=30_000))
    assert e.value.code == "too_long"


async def test_a_header_far_over_the_limit_is_rejected_without_decoding(
    clips: dict[str, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    async def no_measure(*args: object, **kwargs: object) -> int:
        raise AssertionError("decoded a file whose header is already far too long")

    monkeypatch.setattr("cutline_core.media.measure_audio_ms", no_measure)
    with pytest.raises(MediaCheckError) as e:
        await probe_and_check(clips["m4a"], settings(max_duration_ms=900))  # header 2 s > 2 x 0.9 s
    assert e.value.code == "too_long"
