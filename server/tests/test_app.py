import pytest

from feedback_kit.app import create_app


def test_never_quotes_the_database_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "hunter2")
    monkeypatch.setenv("FEEDBACK_APPS", "demo")
    with pytest.raises(SystemExit) as raised:
        create_app()
    assert "hunter2" not in str(raised.value)


def test_names_a_missing_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DATABASE_URL", "postgresql://user:pw@db/feedback")
    monkeypatch.delenv("FEEDBACK_APPS", raising=False)
    with pytest.raises(SystemExit, match="FEEDBACK_APPS is not set"):
        create_app()
