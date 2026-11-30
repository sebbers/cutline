from __future__ import annotations

import importlib
from uuid import uuid4

import pytest
from pydantic import TypeAdapter, ValidationError

from cutline_core.models import (
    EditSaveRequest,
    ExportCreate,
    ExportJobPayload,
    PublicMedia,
    PublicShare,
    PublicWord,
    ServerEvent,
    ShareLinkCreate,
)
from cutline_core.models.edits import Cut
from cutline_core.models.exports import export_job_dedupe_key
from cutline_core.settings import Settings
from cutline_core.timeline import PauseCut, WordCut, compute_timeline


def test_cut_json_shape_matches_the_timeline_fixtures() -> None:
    cuts = TypeAdapter(list[Cut]).validate_python(
        [
            {"kind": "words", "start_word": 1, "end_word": 3},
            {"kind": "pause", "gap": 0, "start_ms": 0, "end_ms": 500},
        ]
    )
    converted = [c.to_timeline() for c in cuts]
    assert converted == [WordCut(1, 3), PauseCut(0, 0, 500)]
    # And the converted cuts drive the shared timeline function.
    assert compute_timeline([], 1000, converted).kept == ((500, 1000),)


@pytest.mark.parametrize(
    "body",
    [
        {"base_revision": "1", "base_transcript_version": 1, "cuts": []},  # string, not int
        {"base_revision": 1.0, "base_transcript_version": 1, "cuts": []},  # float, not int
        {"base_revision": -1, "base_transcript_version": 1, "cuts": []},
        {"base_revision": 0, "base_transcript_version": 0, "cuts": []},
        {"base_revision": 0, "base_transcript_version": 1, "cuts": [{"kind": "range"}]},
        {"base_revision": 0, "base_transcript_version": 1, "cuts": [], "extra": 1},
    ],
)
def test_edit_save_request_is_strict(body: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        EditSaveRequest.model_validate(body)


def test_audio_export_cannot_burn_in_or_crop() -> None:
    with pytest.raises(ValidationError):
        ExportCreate(revision=1, format="m4a", captions="burn_in")
    with pytest.raises(ValidationError):
        ExportCreate(revision=1, format="m4a", aspect="9:16")
    with pytest.raises(ValidationError):
        ExportCreate(revision=0, format="mp4")
    assert ExportCreate(revision=1, format="m4a", captions="srt").captions == "srt"


def test_public_share_carries_only_the_rendered_export() -> None:
    # The privacy rule (models/share.py): nothing that could reveal the source or a cut word.
    assert set(PublicShare.model_fields) == {
        "title",
        "revision",
        "language",  # the transcript's language, for the captions track (Track I)
        "media",
        "captions_url",
        "words",
        "expires_at",
    }
    assert set(PublicMedia.model_fields) == {
        "playback_url",
        "mime",
        "duration_ms",
        "has_video",
        "width",
        "height",
    }
    assert set(PublicWord.model_fields) == {"text", "start_ms", "end_ms"}  # no index: gaps would show cuts


def test_share_link_create_takes_an_export_not_a_revision() -> None:
    eid = uuid4()
    assert ShareLinkCreate.model_validate({"export_id": str(eid)}).export_id == eid
    with pytest.raises(ValidationError):
        ShareLinkCreate.model_validate({"revision": 1})
    with pytest.raises(ValidationError):
        ShareLinkCreate.model_validate({"export_id": str(eid), "revision": 1})


def test_export_job_payload_is_exactly_the_export_id() -> None:
    eid = uuid4()
    payload = ExportJobPayload(export_id=eid).to_payload()
    assert payload == {"export_id": str(eid)}
    assert ExportJobPayload.model_validate(payload).export_id == eid
    for bad in ({}, {"export_id": "nope"}, {"export_id": str(eid), "revision": 1}):
        with pytest.raises(ValidationError):
            ExportJobPayload.model_validate(bad)
    assert export_job_dedupe_key(eid) == f"export:{eid}"


def test_server_event_is_discriminated_by_type() -> None:
    with pytest.raises(ValidationError):
        ServerEvent.model_validate({"type": "nope"})


def test_settings_default_to_the_compose_ports(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in ("CUTLINE_DATABASE_URL", "CUTLINE_S3_ENDPOINT_URL"):
        monkeypatch.delenv(var, raising=False)
    s = Settings(_env_file=None)
    assert ":5435/" in s.database_url
    assert s.s3_endpoint_url.endswith(":9010")


@pytest.mark.parametrize("name", ["users", "projects", "media", "edits", "exports", "share", "health"])
def test_query_modules_are_importable(name: str) -> None:
    importlib.import_module(f"cutline_core.queries.{name}")
