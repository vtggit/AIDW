"""Issue #973 — freeform proof: the SPA pages refuse framing and sniffing.

Proves, from ``app/nginx.conf`` itself (location blocks located by matching
braces, comments stripped), that the three security headers sit in
``location /`` — the block that serves the SPA pages, scripts, stylesheets,
images, the ``index.html`` fallback and the requests rewritten in from
``/app/`` — and nowhere they could leak: an nginx ``add_header`` is
inherited into a level only when that level defines none of its own, so a
server-level header would reach ``/api/`` and ``/assistant/``.  The server
itself defines no ``add_header`` and stops advertising its version.
"""

from test_issue811_freeform import (
    _NGINX_CONF,
    _location_blocks,
    _server_level_directives,
    _strip_nginx_comments,
)

SECURITY_HEADERS = (
    'add_header X-Content-Type-Options "nosniff" always;',
    'add_header X-Frame-Options "DENY" always;',
    "add_header Content-Security-Policy \"frame-ancestors 'none'\" always;",
)


def test_issue973_freeform():
    with open(_NGINX_CONF, encoding="utf-8") as fh:
        code = _strip_nginx_comments(fh.read())
    blocks = _location_blocks(code)

    # location / carries the SPA headers in order: revalidation, then the
    # framing/sniffing refusal, `always` so error statuses get them too.
    assert blocks["/"] == [
        "try_files $uri $uri/ /index.html;",
        'add_header Cache-Control "no-cache" always;',
        *SECURITY_HEADERS,
    ]

    # Any location that defines an add_header carries all three security
    # lines — a partial set would mean a page response lost one of them.
    for prefix, directives in blocks.items():
        if any(d.startswith("add_header ") for d in directives):
            for header in SECURITY_HEADERS:
                assert header in directives, f"location {prefix!r} missing {header}"

    # The proxied and rewritten locations define no add_header at all, so
    # their responses carry none of these.
    for prefix in ("/app/", "/api/", "/assistant/"):
        assert not any(
            d.startswith("add_header ") for d in blocks[prefix]
        ), f"location {prefix!r} defines an add_header"

    # Server level: no add_header for anything to inherit, exactly one
    # server_tokens (off — version hidden), and the body ceiling unchanged.
    server_directives = _server_level_directives(code)
    assert not any(d.startswith("add_header ") for d in server_directives)
    assert [d for d in server_directives if d.startswith("server_tokens")] == [
        "server_tokens off;"
    ]
    assert [d for d in server_directives if d == "client_max_body_size 1m;"] == [
        "client_max_body_size 1m;"
    ]
