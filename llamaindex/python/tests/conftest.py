import pytest

BASE = "https://api.test/v1"
JOB_ID = "11111111-2222-3333-4444-555555555555"


@pytest.fixture(autouse=True)
def _env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PLINE_API_KEY", "test-key")
    monkeypatch.setenv("PLINE_BASE_URL", BASE)
    # Never actually sleep while polling or retrying.
    monkeypatch.setattr(
        "llama_index.readers.pline.client.time.sleep", lambda _seconds: None
    )
