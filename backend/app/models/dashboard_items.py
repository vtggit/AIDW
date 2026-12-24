"""DashboardItem data models."""

from pydantic import BaseModel, Field, field_validator


class DashboardItemCreate(BaseModel):
    """Request model for creating a dashboard_item."""

    grid_row_span: int | None = Field(default=None)

    grid_col_start: int | None = Field(default=None)

    grid_col_span: int | None = Field(default=None)

    dashboard_id: str | None = Field(default=None)
    source_suggestion_id: str | None = Field(default=None)
    title: str | None = Field(default=None, max_length=255)
    item_type: str | None = Field(default=None)
    aggregation: str | None = Field(default=None)
    position: int | None = Field(default=None)

    name: str = Field(..., min_length=1, max_length=255)


class DashboardItemUpdate(BaseModel):
    """Request model for updating a dashboard_item (all fields optional)."""

    grid_row_span: int | None = Field(default=None)

    grid_col_start: int | None = Field(default=None)

    grid_col_span: int | None = Field(default=None)

    dashboard_id: str | None = Field(default=None)
    source_suggestion_id: str | None = Field(default=None)
    title: str | None = Field(default=None, max_length=255)
    item_type: str | None = Field(default=None)
    aggregation: str | None = Field(default=None)
    position: int | None = Field(default=None)

    name: str | None = Field(default=None, max_length=255)


class DashboardItemResponse(BaseModel):
    """Response model for a dashboard_item record."""

    grid_row_span: int | None = None

    grid_col_start: int | None = None

    grid_col_span: int | None = None

    dashboard_id: str | None = None
    source_suggestion_id: str | None = None
    title: str | None = None
    item_type: str | None = None
    aggregation: str | None = None
    position: int | None = None

    id: str
    name: str
    created_at: str
    updated_at: str


class DashboardItemChartField(BaseModel):
    """One field of a tile's dataset, as its chart definition lists it."""

    id: str
    name: str
    data_type: str | None = None
    kind: str
    is_key: bool
    withheld: bool


class DashboardItemChartDataset(BaseModel):
    """The dataset a tile's chart draws from."""

    id: str
    name: str


class DashboardItemChartLink(BaseModel):
    """A link from a tile's dataset to another dataset, as its chart
    definition lists it."""

    id: str
    name: str
    dataset: DashboardItemChartDataset
    through: list[str]
    loaded: bool
    fields: list[DashboardItemChartField]


class DashboardItemChart(BaseModel):
    """A tile's chart: its type and aggregation, its dataset and fields, and
    the measure and grouping axes it was given."""

    item_id: str
    item_type: str | None = None
    aggregation: str | None = None
    dataset: DashboardItemChartDataset
    measure_field_id: str | None = None
    group_by_field_id: str | None = None
    group_by_link_id: str | None = None
    fields: list[DashboardItemChartField]
    links: list[DashboardItemChartLink]


class DashboardItemChartUpdate(BaseModel):
    """A change to a tile's chart: the aggregation, the measure and grouping
    fields, and a new title.  The aggregation is a plain string so an
    unknown one is refused in words by the change itself."""

    aggregation: str
    measure_field_id: str | None = None
    group_by_field_id: str | None = None
    group_by_link_id: str | None = None
    title: str | None = Field(default=None, max_length=255)

    @field_validator("title")
    @classmethod
    def _title_without_nul(cls, value: str | None) -> str | None:
        # a NUL byte would stop the driver on the write; refuse it as a
        # validation error, like any other malformed body
        if value is not None and "\x00" in value:
            raise ValueError("title must not contain a NUL byte")
        return value
