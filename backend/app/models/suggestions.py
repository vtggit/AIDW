"""Suggestion data models."""

from pydantic import BaseModel, Field


class SuggestionCreate(BaseModel):
    """Request model for creating a suggestion."""

    dataset_id: str | None = Field(default=None)
    title: str | None = Field(default=None)
    item_type: str | None = Field(default=None)
    aggregation: str | None = Field(default=None)
    score: float | None = Field(default=None)
    rationale: str | None = Field(default=None)
    strategy: str | None = Field(default=None)
    status: str | None = Field(default=None)
    fingerprint: str | None = Field(default=None)

    name: str = Field(..., min_length=1)


class SuggestionUpdate(BaseModel):
    """Request model for updating a suggestion (all fields optional)."""

    dataset_id: str | None = Field(default=None)
    title: str | None = Field(default=None)
    item_type: str | None = Field(default=None)
    aggregation: str | None = Field(default=None)
    score: float | None = Field(default=None)
    rationale: str | None = Field(default=None)
    strategy: str | None = Field(default=None)
    status: str | None = Field(default=None)
    fingerprint: str | None = Field(default=None)

    name: str | None = Field(default=None)


class SuggestionResponse(BaseModel):
    """Response model for a suggestion record."""

    dataset_id: str | None = None
    title: str | None = None
    item_type: str | None = None
    aggregation: str | None = None
    score: float | None = None
    rationale: str | None = None
    strategy: str | None = None
    status: str | None = None
    fingerprint: str | None = None

    id: str
    name: str
    created_at: str
    updated_at: str


class SuggestionOutcomeCounts(BaseModel):
    """The counts one kind of suggestion reaches: every suggestion made of it, the ones
    open, stale, dismissed and accepted, and, of the accepted ones, the tiles that kept
    the suggestion, changed it, or were retitled from it."""

    made: int = 0
    open: int = 0
    stale: int = 0
    dismissed: int = 0
    accepted: int = 0
    kept: int = 0
    changed: int = 0
    retitled: int = 0


class SuggestionOutcomeKind(SuggestionOutcomeCounts):
    """The counts of one kind: the item type and aggregation the kind is made of, a
    null part for a suggestion that names none."""

    item_type: str | None = Field(default=None)
    aggregation: str | None = Field(default=None)


class SuggestionOutcomes(BaseModel):
    """What became of the suggestions: the counts per kind, sorted by item type then
    aggregation with a null part ahead of any value, and the totals summed over the
    kinds."""

    kinds: list[SuggestionOutcomeKind] = Field(default_factory=list)
    total: SuggestionOutcomeCounts = Field(default_factory=SuggestionOutcomeCounts)
