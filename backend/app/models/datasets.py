"""Dataset data models."""

from pydantic import BaseModel, Field


class DatasetCreate(BaseModel):
    """Request model for creating a dataset."""

    last_seen_run_id: str | None = Field(default=None)

    first_seen_run_id: str | None = Field(default=None)

    source_id: str | None = Field(default=None)

    name: str = Field(..., min_length=1)
    object_type: str | None = Field(default=None)


class DatasetUpdate(BaseModel):
    """Request model for updating a dataset (all fields optional)."""

    last_seen_run_id: str | None = Field(default=None)

    first_seen_run_id: str | None = Field(default=None)

    source_id: str | None = Field(default=None)

    name: str | None = Field(default=None)
    object_type: str | None = Field(default=None)


class DatasetResponse(BaseModel):
    """Response model for a dataset record."""

    last_seen_run_id: str | None = None

    first_seen_run_id: str | None = None

    source_id: str | None = None

    id: str
    name: str
    object_type: str | None = None
    created_at: str
    updated_at: str


class DatasetPipeline(BaseModel):
    """A pipeline of a dataset, in a dataset overview."""

    id: str
    name: str
    is_enabled: bool = True


class DatasetTile(BaseModel):
    """A dashboard item belonging to a dataset, in a dataset overview."""

    id: str
    name: str
    dashboard_name: str | None = None


class DatasetLastLoad(BaseModel):
    """The newest finished run of a dataset, in a dataset overview."""

    status: str
    capped: bool = False
    finished_at: str | None = None
    error_detail: str | None = None


class DatasetLoadsBy(BaseModel):
    """The field a load goes by for a dataset, in a dataset overview."""

    name: str
    change_date: bool


class DatasetOverview(BaseModel):
    """Overview of one dataset: counts, pipelines, tiles and last load."""

    source_id: str | None = None
    source_name: str | None = None
    fields: int = 0
    rows: int = 0
    pipelines: list[DatasetPipeline] = Field(default_factory=list)
    tiles: list[DatasetTile] = Field(default_factory=list)
    last_load: DatasetLastLoad | None = None
    loads_by: DatasetLoadsBy | None = None
    id: str
    name: str


class DatasetRef(BaseModel):
    """A linked dataset, identified by id and name."""

    id: str
    name: str


class DatasetLinkField(BaseModel):
    """One field pair of a dataset link: a field here, a key field there."""

    field: str
    linked_field: str


class DatasetLink(BaseModel):
    """A single-row navigation from a dataset to a linked dataset."""

    id: str
    name: str
    dataset: DatasetRef
    fields: list[DatasetLinkField] = Field(default_factory=list)
