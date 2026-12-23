"""SequenceRun data models."""

from pydantic import BaseModel, Field

from app.models.sequence_run_steps import SequenceRunStepResponse
from app.models.timestamps import AwareTimestamp


class SequenceRunCreate(BaseModel):
    """Request model for creating a sequence_run."""

    triggered_by: str | None = Field(default=None)

    name: str = Field(..., min_length=1)
    sequence_id: str | None = Field(default=None)
    status: str | None = Field(default=None)
    started_at: AwareTimestamp = Field(default=None)
    finished_at: AwareTimestamp = Field(default=None)


class SequenceRunUpdate(BaseModel):
    """Request model for updating a sequence_run (all fields optional)."""

    triggered_by: str | None = Field(default=None)

    name: str | None = Field(default=None)
    sequence_id: str | None = Field(default=None)
    status: str | None = Field(default=None)
    started_at: AwareTimestamp = Field(default=None)
    finished_at: AwareTimestamp = Field(default=None)


class SequenceRunResponse(BaseModel):
    """Response model for a sequence_run record."""

    triggered_by: str | None = None

    id: str
    name: str
    sequence_id: str | None = None
    status: str | None = None
    error_detail: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    created_at: str
    updated_at: str


class SequenceRunDetailResponse(SequenceRunResponse):
    """Response model for one sequence_run record together with its own steps.

    ``steps`` carries the run's sequence_run_steps rows in the order they were
    recorded, each serialized as GET /api/sequence-run-steps/{id} returns it.
    """

    steps: list[SequenceRunStepResponse] = Field(default_factory=list)
