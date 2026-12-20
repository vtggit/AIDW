"""Alembic migration environment configuration.

Reads database connection parameters from the same environment variables
used by the AICRM backend (DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD)
so migration tooling and the application share the same configuration model.
"""

import os
import urllib.parse
from logging.config import fileConfig

from alembic import context
from sqlalchemy import engine_from_config, pool, text

# ---------------------------------------------------------------------------
# Alembic config and logging
# ---------------------------------------------------------------------------
config = context.config

# Override the placeholder sqlalchemy.url with the real connection string
# built from environment variables (same source as app/config.py).
# The password is percent-encoded and an IPv6 host is bracketed, so the
# URL parser hands both to the driver exactly as the environment holds
# them.
db_host = os.getenv("DB_HOST", "localhost")
if ":" in db_host and not db_host.startswith("["):
    db_host = f"[{db_host}]"
db_url = (
    f"postgresql+psycopg2://{os.getenv('DB_USER', 'aicrm')}:"
    f"{urllib.parse.quote_plus(os.getenv('DB_PASSWORD', 'aicrm'))}@"
    f"{db_host}:"
    f"{os.getenv('DB_PORT', '5432')}/"
    f"{os.getenv('DB_NAME', 'aicrm')}"
)
# set_main_option goes through ConfigParser interpolation, so a literal
# percent sign (here from the percent-encoded password) must be doubled;
# get_main_option interpolates it back on the way out.
config.set_main_option("sqlalchemy.url", db_url.replace("%", "%%"))

if config.config_file_name is not None:
    fileConfig(config.config_file_name)

# ---------------------------------------------------------------------------
# Run migrations
# ---------------------------------------------------------------------------


def run_migrations_offline() -> None:
    """Run migrations in 'offline' mode (generates SQL scripts)."""
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=None,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )

    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    """Run migrations in 'online' mode (applies to live database)."""
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )

    with connectable.connect() as connection:
        context.configure(
            connection=connection,
            target_metadata=None,
        )

        with context.begin_transaction():
            # Serialize concurrent `alembic upgrade head` runs — the backend
            # and worker containers apply migrations at the same time on
            # container start — so no process re-runs steps another one is
            # applying: everyone queues on this transaction-scoped advisory
            # lock before it reads alembic_version, the first process
            # applies the steps and commits, and each follower then reads
            # the committed head and applies nothing. The lock is released
            # when this transaction ends, so it never outlives the upgrade.
            connection.execute(
                text("SELECT pg_advisory_xact_lock(hashtext('alembic_version'))")
            )
            context.run_migrations()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
