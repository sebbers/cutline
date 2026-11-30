"""The "outbox" email backend: magic links as JSON files, for the browser end-to-end tests.

It writes live sign-in links to disk, so it is refused exactly where "log" is: in prod and
with a public_base_url that isn't localhost. It also needs its folder.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from cutline_api.app import create_app
from cutline_core.email import OutboxEmailSender, UnsafeEmailConfig, check_email_config, sender_for
from cutline_core.settings import Settings


def outbox(tmp_path: Path, **overrides: object) -> Settings:
    return Settings(email_backend="outbox", email_outbox_dir=str(tmp_path), **overrides)  # type: ignore[arg-type]


def test_outbox_is_allowed_in_local_dev_and_test(tmp_path: Path) -> None:
    check_email_config(outbox(tmp_path))
    check_email_config(outbox(tmp_path, env="test", public_base_url="http://127.0.0.1:5180"))
    assert isinstance(sender_for(outbox(tmp_path)), OutboxEmailSender)


@pytest.mark.parametrize(
    "overrides",
    [
        {"env": "prod"},
        {"env": "prod", "public_base_url": "http://localhost:5173"},
        {"public_base_url": "https://cutline.example.com"},
    ],
)
def test_outbox_is_refused_like_log(tmp_path: Path, overrides: dict[str, object]) -> None:
    # The same settings with "log" are refused too: the two backends share one rule.
    with pytest.raises(UnsafeEmailConfig):
        check_email_config(Settings(email_backend="log", **overrides))  # type: ignore[arg-type]
    with pytest.raises(UnsafeEmailConfig):
        check_email_config(outbox(tmp_path, **overrides))
    with pytest.raises(UnsafeEmailConfig):
        sender_for(outbox(tmp_path, **overrides))


def test_outbox_needs_a_folder() -> None:
    with pytest.raises(UnsafeEmailConfig, match="CUTLINE_EMAIL_OUTBOX_DIR"):
        check_email_config(Settings(email_backend="outbox"))


async def test_outbox_writes_one_json_file_per_link(tmp_path: Path) -> None:
    sender = sender_for(outbox(tmp_path / "mail"))
    await sender.send_magic_link(to="a@example.com", link="http://localhost:5180/auth/verify?token=1")
    await sender.send_magic_link(to="b@example.com", link="http://localhost:5180/auth/verify?token=2")
    files = sorted((tmp_path / "mail").iterdir())
    assert [f.suffix for f in files] == [".json", ".json"]  # no temporary file left behind
    sent = [json.loads(f.read_text()) for f in files]
    assert [(m["to"], m["link"][-1]) for m in sent] == [("a@example.com", "1"), ("b@example.com", "2")]


@pytest.mark.db
async def test_api_refuses_to_start_with_the_outbox_in_prod(tmp_path: Path) -> None:
    # The app's lifespan opens its pool before the guard runs, hence the db mark (the
    # log-backend twin is test_a_api.test_api_refuses_to_start_with_an_unsafe_email_backend).
    app = create_app()
    app.state.settings = outbox(tmp_path, env="prod")
    with pytest.raises(UnsafeEmailConfig):
        async with app.router.lifespan_context(app):
            pass
