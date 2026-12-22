"""Read and change a source's set-up.

The set-up of a source is built from two records: the source's oldest
``source_connections`` row, which carries its address and protocol
version, and its newest ``source_credentials`` row, which carries its
sign-in when that row's ``auth_scheme`` is ``basic`` — any other scheme
reads as no sign-in, since no request sends one.

``change_setup`` writes the whole set-up in one transaction that locks
the source's row: the set-up spans the ``sources`` row, the oldest
``source_connections`` row and the newest ``source_credentials`` row, so
the source, its address and its sign-in must commit or roll back
together — a half-applied set-up would point the source at an address
that is neither the old one nor the new one — and each record that
changes gets its one audit entry, with the names of its fields as the
detail, on the same cursor.

The lock on the ``sources`` row serializes only this route's writers:
the legacy single-record routes (sources, source-connections,
source-credentials) do not take it, so they are neither locked nor
serialized by it.
"""

from datetime import datetime, timedelta, timezone
from uuid import uuid4

from app.audit.recorder import record_audit
from app.db.connection import get_cursor
from app.models.source_setup import SourceSetupResponse, SourceSetupUpdate, SourceSignIn

_OLDEST_CONNECTION = (
    "SELECT id, endpoint, protocol_version, created_at, updated_at "
    "FROM source_connections WHERE source_id = %s "
    "ORDER BY created_at ASC, id ASC LIMIT 1"
)
_NEWEST_CREDENTIAL = (
    "SELECT id, auth_scheme, principal, secret_ref, created_at, updated_at "
    "FROM source_credentials WHERE source_id = %s "
    "ORDER BY created_at DESC, id DESC LIMIT 1"
)


def read_setup(source_id: str) -> SourceSetupResponse | None:
    """Return the source's set-up, or ``None`` when there is no such source.

    A source without a connection reads with a null address and version,
    not as missing.
    """
    with get_cursor() as cur:
        cur.execute("SELECT id, name FROM sources WHERE id = %s", (source_id,))
        source = cur.fetchone()
        if source is None:
            return None
        cur.execute(_OLDEST_CONNECTION, (source_id,))
        connection = cur.fetchone()
        cur.execute(_NEWEST_CREDENTIAL, (source_id,))
        credential = cur.fetchone()

    sign_in = None
    if (
        credential is not None
        and credential["auth_scheme"] == "basic"
        and credential["principal"] is not None
        and credential["secret_ref"] is not None
    ):
        # The row is stored data, not a request: a legacy value that no
        # longer passes the request checks must not refuse a read.
        sign_in = SourceSignIn.model_construct(
            principal=credential["principal"],
            secret_ref=credential["secret_ref"],
        )

    return SourceSetupResponse(
        name=source["name"],
        endpoint=connection["endpoint"] if connection else None,
        protocol_version=connection["protocol_version"] if connection else None,
        sign_in=sign_in,
    )


def change_setup(
    source_id: str, wanted: SourceSetupUpdate, actor: str
) -> SourceSetupResponse | None:
    """Apply the wanted set-up to the source in one locked transaction.

    Returns the new set-up, or ``None`` when there is no such source.
    Only the fields that differ are written; a set-up that changes nothing
    writes nothing.
    """
    with get_cursor() as cur:
        cur.execute(
            "SELECT id, name FROM sources WHERE id = %s FOR UPDATE", (source_id,)
        )
        source = cur.fetchone()
        if source is None:
            return None

        cur.execute(_OLDEST_CONNECTION, (source_id,))
        connection = cur.fetchone()
        cur.execute(_NEWEST_CREDENTIAL, (source_id,))
        credential = cur.fetchone()

        now = datetime.now(timezone.utc)
        # The label of the rows this transaction creates: the name the
        # source will have once the set-up lands.
        label = wanted.name

        # The source's name.
        if wanted.name != source["name"]:
            cur.execute(
                "UPDATE sources SET name = %s, updated_at = %s WHERE id = %s",
                (wanted.name, now, source_id),
            )
            record_audit(cur, actor, "update", "sources", source_id, detail="name")

        # The address and the version of the oldest connection.
        conn_fields = []
        if wanted.endpoint != (connection["endpoint"] if connection else None):
            conn_fields.append("endpoint")
        if wanted.protocol_version != (
            connection["protocol_version"] if connection else None
        ):
            conn_fields.append("protocol_version")
        if conn_fields:
            if connection is None:
                new_id = uuid4().hex
                cur.execute(
                    "INSERT INTO source_connections "
                    "(id, name, endpoint, protocol_version, source_id, created_at, "
                    "updated_at) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                    (
                        new_id,
                        label,
                        wanted.endpoint,
                        wanted.protocol_version,
                        source_id,
                        now,
                        now,
                    ),
                )
                record_audit(
                    cur,
                    actor,
                    "create",
                    "source_connections",
                    new_id,
                    detail=", ".join(conn_fields),
                )
            else:
                values = [
                    wanted.endpoint if field == "endpoint" else wanted.protocol_version
                    for field in conn_fields
                ]
                cur.execute(
                    "UPDATE source_connections SET "
                    + ", ".join(f"{field} = %s" for field in conn_fields)
                    + ", updated_at = %s WHERE id = %s",
                    values + [now, connection["id"]],
                )
                record_audit(
                    cur,
                    actor,
                    "update",
                    "source_connections",
                    connection["id"],
                    detail=", ".join(conn_fields),
                )

        # The sign-in of the newest credential.
        signing_in = credential is not None and credential["auth_scheme"] == "basic"
        if wanted.sign_in is None:
            if signing_in:
                # A source that signs in loses all of its credentials, each
                # with an audit entry: otherwise an older one would count
                # again as the newest.
                cur.execute(
                    "SELECT id FROM source_credentials WHERE source_id = %s",
                    (source_id,),
                )
                for row in cur.fetchall():
                    cur.execute(
                        "DELETE FROM source_credentials WHERE id = %s", (row["id"],)
                    )
                    record_audit(cur, actor, "delete", "source_credentials", row["id"])
        elif signing_in:
            cred_fields = []
            if wanted.sign_in.principal != credential["principal"]:
                cred_fields.append("principal")
            if wanted.sign_in.secret_ref != credential["secret_ref"]:
                cred_fields.append("secret_ref")
            if cred_fields:
                values = [
                    (
                        wanted.sign_in.principal
                        if field == "principal"
                        else wanted.sign_in.secret_ref
                    )
                    for field in cred_fields
                ]
                cur.execute(
                    "UPDATE source_credentials SET "
                    + ", ".join(f"{field} = %s" for field in cred_fields)
                    + ", updated_at = %s WHERE id = %s",
                    values + [now, credential["id"]],
                )
                record_audit(
                    cur,
                    actor,
                    "update",
                    "source_credentials",
                    credential["id"],
                    detail=", ".join(cred_fields),
                )
        else:
            # No sign-in to update: a new basic row becomes the newest
            # credential, leaving any existing non-basic row as it is.  The
            # newest row is the greatest created_at, ties by id (which are
            # random), so the new row is stamped strictly after the newest
            # existing one — even one dated in the future — or it would read
            # back as no sign-in.
            stamp = now
            if credential is not None and credential["created_at"] >= now:
                stamp = credential["created_at"] + timedelta(microseconds=1)
            new_id = uuid4().hex
            cur.execute(
                "INSERT INTO source_credentials "
                "(id, name, auth_scheme, principal, secret_ref, source_id, "
                "created_at, updated_at) VALUES (%s, %s, 'basic', %s, %s, %s, %s, %s)",
                (
                    new_id,
                    label,
                    wanted.sign_in.principal,
                    wanted.sign_in.secret_ref,
                    source_id,
                    stamp,
                    stamp,
                ),
            )
            record_audit(
                cur,
                actor,
                "create",
                "source_credentials",
                new_id,
                detail="principal, secret_ref",
            )

    # Every write committed: the set-up is now exactly what was wanted.
    return SourceSetupResponse(
        name=wanted.name,
        endpoint=wanted.endpoint,
        protocol_version=wanted.protocol_version,
        sign_in=wanted.sign_in,
    )
