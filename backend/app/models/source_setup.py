"""Source set-up data models.

A source's set-up is what the setup route reads and writes as one: the
source's name, the address and protocol version of its oldest connection,
and the sign-in of its newest credential.  An update sends all four
fields, because a field left out would not say whether it is to stay or
to go — so the request model makes every one of them required.

Validation never repeats a submitted value in an error message.  The
secret reference in particular may be a password typed into the wrong
field, so a refused one gets a fixed text that only says what the name of
a variable looks like.
"""

from pydantic import BaseModel, Field, field_validator

from app.egress import SecretRefInvalid
from app.egress.secrets import check_secret_ref
from app.models.source_connections import _web_address

# The fixed refusal for a secret reference that check_secret_ref refuses:
# it says what the name of a variable looks like and never repeats the
# value that was sent.
_SECRET_REF_REJECTED = (
    "must be the name of an environment variable: it must start with an "
    "uppercase letter, be 3-64 characters of uppercase letters, digits or "
    "underscores, and start with an allowed prefix (see SECRET_REF_PREFIXES)"
)


def _not_blank(value: str) -> str:
    """Refuse a value that is empty or only whitespace."""
    if not value.strip():
        raise ValueError("must not be blank")
    return value


class SourceSignIn(BaseModel):
    """The sign-in of a source: a principal and a secret reference."""

    principal: str = Field(..., max_length=255)
    secret_ref: str = Field(..., max_length=255)

    @field_validator("principal")
    @classmethod
    def _principal_not_blank(cls, value: str) -> str:
        return _not_blank(value)

    @field_validator("secret_ref")
    @classmethod
    def _secret_ref_checked(cls, value: str) -> str:
        try:
            check_secret_ref(value)
        except SecretRefInvalid:
            # Never echo the value: it may be a password in the wrong field,
            # and the exception text names it.
            raise ValueError(_SECRET_REF_REJECTED) from None
        return value


class SourceSetupUpdate(BaseModel):
    """Request model for changing a source's set-up.

    All four fields are required; a field left out would not say whether
    it is to stay or to go.
    """

    name: str = Field(..., max_length=255)
    endpoint: str = Field(..., max_length=255)
    protocol_version: str | None = Field(..., max_length=255)
    sign_in: SourceSignIn | None = Field(...)

    @field_validator("name")
    @classmethod
    def _name_not_blank(cls, value: str) -> str:
        return _not_blank(value)

    @field_validator("endpoint")
    @classmethod
    def _endpoint_web_address(cls, value: str) -> str:
        return _web_address(value)


class SourceSetupResponse(BaseModel):
    """The set-up of a source, as read or as just written."""

    name: str
    endpoint: str | None = None
    protocol_version: str | None = None
    sign_in: SourceSignIn | None = None
