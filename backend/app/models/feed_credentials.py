"""FeedCredential data models."""

from pydantic import BaseModel, ConfigDict, Field, field_validator


class FeedCredentialCreate(BaseModel):
    """Request model for creating a feed_credential.

    Unknown fields are rejected: ``last_used_at`` is written exclusively by
    the authentication path and cannot be set through the create route.
    """

    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1)
    principal: str | None = Field(default=None)
    key_hash: str | None = Field(default=None)
    key_prefix: str | None = Field(default=None)
    revoked: bool | None = Field(default=None)
    pii_reader: bool = Field(default=False)


class FeedCredentialUpdate(BaseModel):
    """Request model for updating a feed_credential (all fields optional).

    Unknown fields are rejected: ``last_used_at`` is written exclusively by
    the authentication path and cannot be set through the update route.
    Omitting ``pii_reader`` changes nothing; sending it explicitly as null
    is refused.
    """

    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None)
    principal: str | None = Field(default=None)
    key_hash: str | None = Field(default=None)
    key_prefix: str | None = Field(default=None)
    revoked: bool | None = Field(default=None)
    pii_reader: bool | None = Field(default=None)

    @field_validator("pii_reader")
    @classmethod
    def _pii_reader_must_be_bool(cls, value: bool | None) -> bool:
        if value is None:
            raise ValueError("pii_reader must be true or false")
        return value


class FeedCredentialResponse(BaseModel):
    """Response model for a feed_credential record.

    ``key_hash`` is intentionally absent: key material is never returned to
    any caller, admin included.
    """

    id: str
    name: str
    principal: str | None = None
    key_prefix: str | None = None
    revoked: bool | None = None
    pii_reader: bool = False
    created_at: str
    updated_at: str
    last_used_at: str | None = None


class FeedCredentialRotateResponse(FeedCredentialResponse):
    """The record plus its new key in plaintext, ``key``.

    Only the rotate route answers with this model, exactly once; the key is
    never stored and never logged.
    """

    key: str
