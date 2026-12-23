"""LoadSequence data models."""

from pydantic import BaseModel, Field


class LoadSequenceCreate(BaseModel):
    """Request model for creating a load_sequence."""

    last_fired_at: str | None = Field(default=None)

    schedule_enabled: bool | None = Field(default=None)

    schedule_cadence: str | None = Field(default=None)

    name: str = Field(..., min_length=1)
    description: str | None = Field(default=None)


class LoadSequenceUpdate(BaseModel):
    """Request model for updating a load_sequence (all fields optional)."""

    last_fired_at: str | None = Field(default=None)

    schedule_enabled: bool | None = Field(default=None)

    schedule_cadence: str | None = Field(default=None)

    name: str | None = Field(default=None)
    description: str | None = Field(default=None)


class LastSequenceRun(BaseModel):
    """The most recent run of a load_sequence, if it has run."""

    id: str
    status: str
    started_at: str | None = None
    finished_at: str | None = None
    error_detail: str | None = None


class LoadSequenceResponse(BaseModel):
    """Response model for a load_sequence record."""

    last_fired_at: str | None = None

    schedule_enabled: bool | None = None

    schedule_cadence: str | None = None

    id: str
    name: str
    description: str | None = None
    last_run: LastSequenceRun | None = None
    created_at: str
    updated_at: str
