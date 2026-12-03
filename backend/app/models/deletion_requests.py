"""DeletionRequest data models."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.models.timestamps import AwareTimestamp


class DeletionRequestIntake(BaseModel):
    """Intake payload for a new deletion request.

    Only what the requester can state: name, dataset, subject key and
    reason. Status is pinned to "received" (the field may be left out),
    and any other field is rejected — the workflow columns are always
    stored empty and filled by the request lifecycle.
    """

    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1)
    dataset_id: str | None = Field(default=None)
    subject_key: str | None = Field(default=None)
    reason: str | None = Field(default=None)
    status: Literal["received"] = Field(default="received")


class DeletionRequestCreate(BaseModel):
    """Request model for creating a deletion_request."""

    dataset_id: str | None = Field(default=None)

    name: str = Field(..., min_length=1)
    subject_key: str | None = Field(default=None)
    subject_key_hash: str | None = Field(default=None)
    status: str | None = Field(default=None)
    reason: str | None = Field(default=None)
    error_detail: str | None = Field(default=None)
    attempts: int | None = Field(default=None)
    records_deleted: int | None = Field(default=None)
    profiles_cleared: int | None = Field(default=None)
    verified_by: str | None = Field(default=None)
    verified_at: AwareTimestamp = Field(default=None)
    completed_at: AwareTimestamp = Field(default=None)


class DeletionRequestUpdate(BaseModel):
    """Request model for updating a deletion_request (all fields optional)."""

    dataset_id: str | None = Field(default=None)

    name: str | None = Field(default=None)
    subject_key: str | None = Field(default=None)
    subject_key_hash: str | None = Field(default=None)
    status: str | None = Field(default=None)
    reason: str | None = Field(default=None)
    error_detail: str | None = Field(default=None)
    attempts: int | None = Field(default=None)
    records_deleted: int | None = Field(default=None)
    profiles_cleared: int | None = Field(default=None)
    verified_by: str | None = Field(default=None)
    verified_at: AwareTimestamp = Field(default=None)
    completed_at: AwareTimestamp = Field(default=None)


class DeletionRequestResponse(BaseModel):
    """Response model for a deletion_request record."""

    dataset_id: str | None = None

    id: str
    name: str
    subject_key: str | None = None
    subject_key_hash: str | None = None
    status: str | None = None
    reason: str | None = None
    error_detail: str | None = None
    attempts: int | None = None
    records_deleted: int | None = None
    profiles_cleared: int | None = None
    verified_by: str | None = None
    verified_at: str | None = None
    completed_at: str | None = None
    created_at: str
    updated_at: str
