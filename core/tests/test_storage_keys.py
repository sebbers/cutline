"""The export key layout (docs/export-and-share.md). Both tracks use these helpers."""

from __future__ import annotations

from uuid import UUID

from cutline_core.storage_keys import (
    CAPTIONS_CONTENT_TYPE,
    EXPORT_MEDIA_CONTENT_TYPE,
    export_captions_key,
    export_media_key,
    export_prefix,
    export_vtt_key,
    project_exports_prefix,
)

P = UUID("11111111-1111-1111-1111-111111111111")
E = UUID("22222222-2222-2222-2222-222222222222")
BASE = f"exports/{P}/{E}/"


def test_layout() -> None:
    assert export_prefix(P, E) == BASE
    assert export_media_key(P, E, "mp4") == BASE + "media.mp4"
    assert export_media_key(P, E, "m4a") == BASE + "media.m4a"
    assert export_captions_key(P, E, "vtt") == BASE + "captions.vtt"
    assert export_captions_key(P, E, "srt") == BASE + "captions.srt"
    assert export_vtt_key(P, E) == BASE + "edit.vtt"


def test_every_key_is_under_its_export_and_project_prefix() -> None:
    keys = {
        export_media_key(P, E, "mp4"),
        export_media_key(P, E, "m4a"),
        export_captions_key(P, E, "vtt"),
        export_captions_key(P, E, "srt"),
        export_vtt_key(P, E),
    }
    assert len(keys) == 5
    assert all(k.startswith(export_prefix(P, E)) and k.startswith(project_exports_prefix(P)) for k in keys)
    # Never under the source media's prefix.
    assert not any(k.startswith("media/") for k in keys)


def test_content_types() -> None:
    assert EXPORT_MEDIA_CONTENT_TYPE == {"mp4": "video/mp4", "m4a": "audio/mp4"}
    assert CAPTIONS_CONTENT_TYPE["vtt"].startswith("text/vtt")
    assert CAPTIONS_CONTENT_TYPE["srt"].startswith("application/x-subrip")
