"""RetentionPolicy data models."""

from pydantic import BaseModel, Field


class RetentionPolicyCreate(BaseModel):
    """Request model for creating a retention_policy."""

    is_enabled: bool | None = Field(default=None)

    retention_period_days: int | None = Field(default=None)

    dataset_id: str | None = Field(default=None)

    name: str = Field(..., min_length=1)
    table_class: str | None = Field(default=None)
    action: str | None = Field(default=None)
    scope: str | None = Field(default=None)


class RetentionPolicyUpdate(BaseModel):
    """Request model for updating a retention_policy (all fields optional)."""

    is_enabled: bool | None = Field(default=None)

    retention_period_days: int | None = Field(default=None)

    dataset_id: str | None = Field(default=None)

    name: str | None = Field(default=None)
    table_class: str | None = Field(default=None)
    action: str | None = Field(default=None)
    scope: str | None = Field(default=None)


class RetentionPolicyResponse(BaseModel):
    """Response model for a retention_policy record."""

    is_enabled: bool | None = None

    retention_period_days: int | None = None

    dataset_id: str | None = None

    id: str
    name: str
    table_class: str | None = None
    action: str | None = None
    scope: str | None = None
    created_at: str
    updated_at: str


class RetentionPolicyPreviewResponse(BaseModel):
    """The answer of a retention preview (a stored or a not-stored policy): what a sweep of
    the policy would do at this moment if it were switched on — read-only, nothing stored.
    A policy that no sweep can carry out answers with the text its run records as
    error_detail, a null cutoff and null counts, and an empty kept_datasets."""

    cutoff: str | None = Field(default=None)

    records_total: int | None = Field(default=None)

    records_to_purge: int | None = Field(default=None)

    records_kept: int | None = Field(default=None)

    kept_datasets: list[str] = Field(default_factory=list)

    error_detail: str | None = Field(default=None)
