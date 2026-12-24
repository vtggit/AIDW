"""Retention sweep execution and preview routes (governance #80).

POST /api/retention-policies/{policy_id}/sweep — enqueue + execute one sweep run for the policy
(synchronous v1, matching /test /discover /profile: worker-claimed execution arrives when those
migrate). The response is the finished retention_runs row — the audit spine record — whether the
sweep succeeded or failed.

GET /api/retention-policies/{policy_id}/preview — what a sweep of that stored policy would do at
this moment if it were switched on, whether it is or not. GET /api/retention-preview — the same
for a policy that is not stored, its fields (table_class, action, scope, dataset_id,
retention_period_days — each optional) in the query; nothing is stored. Both answer 200 with the
six fields cutoff, records_total, records_to_purge, records_kept, kept_datasets and
error_detail, and only read: no run, no audit row, no change to any table. Admin only (401
without a sign-in, 403 without the admin role); an unknown policy id, or one with a NUL byte,
answers 404, and a dataset_id with a NUL byte in the query answers 422."""

from fastapi import APIRouter, Depends, HTTPException, status

from app.auth.authorization import ROLE_ADMIN, require_role
from app.auth.models import AuthUser
from app.models.retention_policies import RetentionPolicyPreviewResponse
from app.retention.service import (
    SweepError,
    create_pending_sweep,
    execute_sweep,
    load_policy,
    preview_policy,
)

router = APIRouter(prefix="/api", tags=["retention-sweeps"])


@router.post("/retention-policies/{policy_id}/sweep")
def sweep_policy(
    policy_id: str,
    user: AuthUser = Depends(require_role(ROLE_ADMIN)),
):
    """Run one retention sweep for the policy now. Destructive by design (purge policies DELETE
    below the cutoff) — admin only."""
    if "\x00" in policy_id:
        # Postgres text cannot store NUL, so such an id can never match a policy —
        # and psycopg2 would refuse to quote it as a parameter (ValueError → 500).
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no such retention policy: {policy_id}",
        )
    try:
        run = create_pending_sweep(policy_id, trigger="manual")
    except SweepError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    finished = execute_sweep(run["id"], actor=user.username or user.sub)
    if finished is None:  # claimed by a concurrent executor between enqueue and execute
        raise HTTPException(
            status_code=409, detail="run {} already claimed".format(run["id"])
        )
    return finished


@router.get(
    "/retention-policies/{policy_id}/preview",
    response_model=RetentionPolicyPreviewResponse,
)
def preview_stored_policy(
    policy_id: str,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
):
    """What a sweep of the stored policy would do now if it were switched on — read-only."""
    if "\x00" in policy_id:
        # Postgres text cannot store NUL, so such an id can never match a policy —
        # and psycopg2 would refuse to quote it as a parameter (ValueError → 500).
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no such retention policy: {policy_id}",
        )
    policy = load_policy(policy_id)
    if policy is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"no such retention policy: {policy_id}",
        )
    return preview_policy(policy)


@router.get("/retention-preview", response_model=RetentionPolicyPreviewResponse)
def preview_policy_route(
    table_class: str | None = None,
    action: str | None = None,
    scope: str | None = None,
    dataset_id: str | None = None,
    retention_period_days: int | None = None,
    _user: AuthUser = Depends(require_role(ROLE_ADMIN)),
):
    """What a sweep of a not-stored policy would do now, its fields in the query —
    read-only, nothing stored."""
    if dataset_id is not None and "\x00" in dataset_id:
        # Postgres text cannot store NUL, so the value can never match a row — but
        # psycopg2 refuses to quote such a parameter (ValueError → 500). Answer 422
        # naming the parameter.
        raise HTTPException(
            status_code=422,
            detail=(
                "Invalid value for parameter 'dataset_id': "
                "must not contain null bytes."
            ),
        )
    return preview_policy(
        {
            "table_class": table_class,
            "action": action,
            "scope": scope,
            "dataset_id": dataset_id,
            "retention_period_days": retention_period_days,
        }
    )
