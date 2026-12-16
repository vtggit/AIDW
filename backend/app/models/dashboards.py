"""Dashboard data models."""

from pydantic import BaseModel, Field


class DashboardCreate(BaseModel):
    """Request model for creating a dashboard."""

    grid_columns: int | None = Field(default=None)

    description: str | None = Field(default=None)

    name: str = Field(..., min_length=1, max_length=255)


class DashboardUpdate(BaseModel):
    """Request model for updating a dashboard (all fields optional).

    A ``name`` left out stays as it is; one that is sent must stay a real
    name, because the dashboard's name cannot be null.
    """

    grid_columns: int | None = Field(default=None)

    description: str | None = Field(default=None)

    name: str = Field(default=None, min_length=1, max_length=255)


class DashboardResponse(BaseModel):
    """Response model for a dashboard record."""

    grid_columns: int | None = None

    description: str | None = None

    id: str
    name: str
    created_at: str
    updated_at: str


class DashboardArrangementItem(BaseModel):
    """One tile of a dashboard arrangement.

    The tile's place is its order in the request's list; a size left out or
    sent as null stays automatic (stored as NULL), a given size must fit the
    grid: 1 to 12 columns, 1 to 6 rows.
    """

    id: str
    grid_col_span: int | None = Field(default=None, ge=1, le=12)
    grid_row_span: int | None = Field(default=None, ge=1, le=6)


class DashboardArrangement(BaseModel):
    """Request model for arranging a dashboard's tiles, each exactly once."""

    items: list[DashboardArrangementItem]
