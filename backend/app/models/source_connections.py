"""SourceConnection data models.

A sent (non-null) ``endpoint`` must be a web address: an absolute http/https
URL with a host, at most 255 characters.  Left out or sent as null it stays
unset; a value that passes is stored exactly as sent.
"""

from urllib.parse import urlparse

from pydantic import BaseModel, Field, field_validator


def _web_address(value: str | None) -> str | None:
    """Refuse an endpoint that is not an absolute http/https URL with a host."""
    if value is None:
        return value
    parsed = urlparse(value)
    # Raw whitespace is not valid anywhere in a URL (it must be
    # percent-encoded); check the raw value because urlsplit silently drops
    # tabs, carriage returns and line feeds.
    if (
        any(ch.isspace() for ch in value)
        or parsed.scheme not in ("http", "https")
        or not parsed.hostname
    ):
        raise ValueError("must be an absolute http or https web address with a host")
    return value


class SourceConnectionCreate(BaseModel):
    """Request model for creating a source_connection."""

    verify_tls: bool | None = Field(default=None)

    timeout_seconds: int | None = Field(default=None)

    source_id: str | None = Field(default=None)

    name: str = Field(..., min_length=1)
    endpoint: str | None = Field(default=None, max_length=255)
    protocol_version: str | None = Field(default=None)

    @field_validator("endpoint")
    @classmethod
    def _endpoint_web_address(cls, value: str | None) -> str | None:
        return _web_address(value)


class SourceConnectionUpdate(BaseModel):
    """Request model for updating a source_connection (all fields optional)."""

    verify_tls: bool | None = Field(default=None)

    timeout_seconds: int | None = Field(default=None)

    source_id: str | None = Field(default=None)

    name: str | None = Field(default=None)
    endpoint: str | None = Field(default=None, max_length=255)
    protocol_version: str | None = Field(default=None)

    @field_validator("endpoint")
    @classmethod
    def _endpoint_web_address(cls, value: str | None) -> str | None:
        return _web_address(value)


class SourceConnectionResponse(BaseModel):
    """Response model for a source_connection record."""

    verify_tls: bool | None = None

    timeout_seconds: int | None = None

    source_id: str | None = None

    id: str
    name: str
    endpoint: str | None = None
    protocol_version: str | None = None
    created_at: str
    updated_at: str
