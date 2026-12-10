"""Proving test for issue #958 — admin-only workflow proxy routes.

The sidecar client is faked (recording every call), so no workflow service
is needed. Proves that a signed-in user without the admin role is refused
403 on both routes before anything reaches the workflow service, that a
tokenless request is refused 401, and that an admin gets the unchanged 202
start and 200 read.
"""

import app.workflows.flowable_client as _sidecar

FORBIDDEN_DETAIL = "Role 'admin' is required to perform this action."
START_BODY = {"dsr_request_id": "dsr-ra-1"}
INSTANCE_ID = "inst-ra-1"


def test_issue958_freeform(client, admin_headers, user_headers, monkeypatch):
    start_calls = []
    read_calls = []

    async def fake_start(process_key, variables):
        start_calls.append((process_key, variables))
        return INSTANCE_ID

    async def fake_get(instance_id):
        read_calls.append(instance_id)
        return {"id": INSTANCE_ID, "processDefinitionId": "aidwRtbf:1:ra"}

    monkeypatch.setattr(_sidecar, "start_process", fake_start)
    monkeypatch.setattr(_sidecar, "get_instance", fake_get)

    # 1. Signed-in user without the admin role: both routes refuse 403,
    #    and nothing is sent to the workflow service.
    denied_start = client.post(
        "/api/workflows/rtbf/start", json=START_BODY, headers=user_headers
    )
    assert denied_start.status_code == 403, denied_start.text
    assert denied_start.json()["detail"] == FORBIDDEN_DETAIL
    denied_read = client.get(
        f"/api/workflows/instances/{INSTANCE_ID}", headers=user_headers
    )
    assert denied_read.status_code == 403, denied_read.text
    assert denied_read.json()["detail"] == FORBIDDEN_DETAIL
    assert start_calls == []
    assert read_calls == []

    # 2. No token at all: both routes refuse 401, service still untouched.
    unauth_start = client.post("/api/workflows/rtbf/start", json=START_BODY)
    assert unauth_start.status_code == 401, unauth_start.text
    unauth_read = client.get(f"/api/workflows/instances/{INSTANCE_ID}")
    assert unauth_read.status_code == 401, unauth_read.text
    assert start_calls == []
    assert read_calls == []

    # 3. Admin: the start is unchanged — 202 with the instance id and key,
    #    and the service was called exactly once with the allowlisted body.
    started = client.post(
        "/api/workflows/rtbf/start", json=START_BODY, headers=admin_headers
    )
    assert started.status_code == 202, started.text
    assert started.json() == {
        "instance_id": INSTANCE_ID,
        "process_key": "aidwRtbf",
    }
    assert start_calls == [("aidwRtbf", START_BODY)]

    # 4. Still as admin: the read is unchanged — 200 with the key derived
    #    from processDefinitionId and a running instance (no endTime).
    read = client.get(f"/api/workflows/instances/{INSTANCE_ID}", headers=admin_headers)
    assert read.status_code == 200, read.text
    assert read.json()["process_key"] == "aidwRtbf"
    assert read.json()["ended"] is False
    assert read_calls == [INSTANCE_ID]
