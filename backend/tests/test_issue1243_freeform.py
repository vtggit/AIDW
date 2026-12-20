"""Proof for issue #1243 — every line of a request carries its ID.

The request ID is taken from the ``X-Request-ID`` header only when it is 1 to
64 characters of letters, digits, ``.``, ``_`` and ``-``; anything else gets
a generated ID.  The ID then stands in every log line of the request — the
route's own line, the summary line, the unhandled-exception line — and in
the answers: the ``X-Request-ID`` response header, and on the 500 whose
handler runs outside all middleware, the body as well.  A request that sends
nothing gets a generated ID of its own, consistent across all of its lines
and answers.
"""

import logging

from fastapi.testclient import TestClient

from app.main import create_app

logger = logging.getLogger(__name__)

OK_PATH = "/proof/ok"
FAIL_PATH = "/proof/fail"


def _line(records, prefix: str):
    """The single record whose message starts with *prefix*."""
    matches = [record for record in records if record.getMessage().startswith(prefix)]
    assert (
        len(matches) == 1
    ), f"expected exactly one {prefix!r} line, got {len(matches)}"
    return matches[0]


def test_issue1243_freeform(caplog):
    application = create_app()

    @application.get(OK_PATH)
    def ok_route():
        logger.info("proof ok route line")
        return {"ok": True}

    @application.get(FAIL_PATH)
    def fail_route():
        logger.info("proof fail route line")
        raise RuntimeError("proof boom")

    client = TestClient(application, raise_server_exceptions=False)

    # ------------------------------------------------------------------
    # A caller ID is taken: it stands in the lines and in the answer
    # ------------------------------------------------------------------
    caller_id = "proof-caller-id.1243_ok-64"
    mark = len(caplog.records)
    ok_resp = client.get(OK_PATH, headers={"X-Request-ID": caller_id})
    ok_lines = caplog.records[mark:]
    assert ok_resp.status_code == 200, ok_resp.text
    assert _line(ok_lines, "proof ok route line").request_id == caller_id
    assert _line(ok_lines, "request completed").request_id == caller_id
    assert ok_resp.headers["X-Request-ID"] == caller_id

    mark = len(caplog.records)
    fail_resp = client.get(FAIL_PATH, headers={"X-Request-ID": caller_id})
    fail_lines = caplog.records[mark:]
    assert fail_resp.status_code == 500, fail_resp.text
    assert _line(fail_lines, "proof fail route line").request_id == caller_id
    assert _line(fail_lines, "request failed").request_id == caller_id
    assert _line(fail_lines, "unhandled exception").request_id == caller_id
    assert fail_resp.json()["request_id"] == caller_id
    assert fail_resp.headers["X-Request-ID"] == caller_id
    # The rest of the 500 answer is untouched.
    assert fail_resp.json()["detail"] == (
        "An internal server error occurred. Please try again later."
    )

    # ------------------------------------------------------------------
    # Without a header, each of four requests gets a generated ID of its
    # own, the same in all its lines and in its answer
    # ------------------------------------------------------------------
    generated = {}
    for index in range(2):
        mark = len(caplog.records)
        resp = client.get(OK_PATH)
        lines = caplog.records[mark:]
        assert resp.status_code == 200, resp.text
        generated[f"ok-{index}"] = _line(lines, "proof ok route line").request_id
        assert _line(lines, "request completed").request_id == generated[f"ok-{index}"]
        assert resp.headers["X-Request-ID"] == generated[f"ok-{index}"]

    for index in range(2):
        mark = len(caplog.records)
        resp = client.get(FAIL_PATH)
        lines = caplog.records[mark:]
        assert resp.status_code == 500, resp.text
        generated[f"fail-{index}"] = _line(lines, "proof fail route line").request_id
        assert _line(lines, "request failed").request_id == generated[f"fail-{index}"]
        assert (
            _line(lines, "unhandled exception").request_id == generated[f"fail-{index}"]
        )
        assert resp.json()["request_id"] == generated[f"fail-{index}"]
        assert resp.headers["X-Request-ID"] == generated[f"fail-{index}"]

    assert len(set(generated.values())) == 4
    assert all(value not in ("", "-") for value in generated.values())

    # ------------------------------------------------------------------
    # 64 characters are taken; hostile values are not
    # ------------------------------------------------------------------
    max_length_id = "b" * 64
    mark = len(caplog.records)
    resp = client.get(OK_PATH, headers={"X-Request-ID": max_length_id})
    lines = caplog.records[mark:]
    assert resp.status_code == 200, resp.text
    assert _line(lines, "proof ok route line").request_id == max_length_id
    assert _line(lines, "request completed").request_id == max_length_id
    assert resp.headers["X-Request-ID"] == max_length_id

    rejected = (
        "c" * 65,
        "two words",
        "with/slash",
        "with;semicolon",
        # An accented letter, sent as raw bytes: the server decodes header
        # bytes as latin-1, so it reaches the check as a non-ASCII letter.
        "accent\u00e9d".encode("latin-1"),
        "",
    )
    for hostile in rejected:
        mark = len(caplog.records)
        resp = client.get(OK_PATH, headers={"X-Request-ID": hostile})
        lines = caplog.records[mark:]
        assert resp.status_code == 200, resp.text
        header_id = resp.headers["X-Request-ID"]
        if isinstance(hostile, bytes):
            # The accented letter is non-ASCII while every allowed ID
            # character is ASCII, so an echoed ID must show non-ASCII.
            assert header_id.isascii(), f"hostile ID was echoed: {hostile!r}"
        else:
            assert header_id != hostile, f"hostile ID was echoed: {hostile!r}"
        assert _line(lines, "proof ok route line").request_id == header_id
        assert _line(lines, "request completed").request_id == header_id
