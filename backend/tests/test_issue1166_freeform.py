"""Proof for issue #1166 — the egress client checks resolved addresses.

One test drives the real egress path against an in-process HTTP double
on 127.0.0.1, as in tests/test_egress_fail_closed.py: the double
answers ``/data`` with a fixed body and ``/hop`` with a redirect, and
records each request's path and ``Host`` header.  ``socket.getaddrinfo``
is stood in for the test: it answers the test's own names (under
``example.test``) from a table and records each lookup, and any other
name goes to the real resolver, unrecorded.  ``EGRESS_POLICY`` and
``EGRESS_ALLOWED_HOSTS`` start unset.

A name resolving to 169.254.169.254 passes the as-written check without
asking the resolver and is then denied by its resolved address (named in
the message, with "link-local", never the address itself), resolved
exactly once and with nothing reaching the double.  One denied address
among allowed ones denies the name.  Names resolving to ``fe80::1``,
``::ffff:169.254.169.254``, and ``0.0.0.0`` are denied as link-local,
link-local, and unspecified, and no denial message names the resolved
address.  A name resolving to 127.0.0.1 the first
time and to 169.254.169.254 on any later lookup fetches the body,
resolved exactly once.  A name with an IPv6 and an IPv4 address fetches
the body over the second where the machine makes no IPv6 socket.  In
strict mode a name resolving to 127.0.0.1 is denied as loopback unless
the name sits in ``EGRESS_ALLOWED_HOSTS``.
A redirect whose target resolves to 169.254.169.254 is denied naming
the target, with only the first hop reaching the double.  A guarded
HTTPS connection to a name resolving to 127.0.0.1 wraps the checked
socket for the as-written name with the socket's peer at 127.0.0.1, and
the same class to a name resolving to 169.254.169.254 is denied from
``connect()``.
"""

import socket
import ssl
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from app.egress.http import _GuardedHTTPSConnection, fetch_bytes
from app.egress.policy import EgressDestinationDenied, validate_destination

_DATA_BODY = b"issue-1166 data body"
_LINK_LOCAL = "169.254.169.254"
_LOOPBACK = "127.0.0.1"

# The test's own names, all under example.test.
_DENIED = "denied.example.test"
_MIXED = "mixed.example.test"
_V6_LINK = "v6link.example.test"
_MAPPED = "mapped.example.test"
_ZERO = "zero.example.test"
_ONCE = "once.example.test"
_BOTH = "both.example.test"
_STRICT = "strict.example.test"
_STRICT_OK = "strictok.example.test"
_APP = "app.example.test"
_META = "meta.example.test"
_TLS = "tls.example.test"
_TLS_BAD = "tlsbad.example.test"


class _Double:
    """The in-process HTTP double, recording every request it receives."""

    def __init__(self, port: int) -> None:
        self.port = port
        self.requests: list[tuple[str, str]] = []
        self._lock = threading.Lock()

    def record(self, path: str, host: str) -> None:
        with self._lock:
            self.requests.append((path, host))

    def paths(self) -> list[str]:
        with self._lock:
            return [path for path, _host in self.requests]


def _make_handler(double: _Double):
    """Build the double's handler: ``/data`` is 200, ``/hop`` is a 302."""

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - http.server API
            double.record(self.path, self.headers.get("Host", ""))
            if self.path == "/hop":
                self.send_response(302)
                self.send_header("Location", f"http://{_META}:{double.port}/data")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            body = _DATA_BODY
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):  # silence default stderr logging
            return

    return _Handler


def _answer(addresses: list[str], port: int) -> list:
    """Build a getaddrinfo answer for *addresses* on the requested port."""
    out = []
    for ip in addresses:
        if ":" in ip:
            out.append((socket.AF_INET6, socket.SOCK_STREAM, 6, "", (ip, port, 0, 0)))
        else:
            out.append((socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)))
    return out


class _Resolver:
    """A stand-in getaddrinfo: table answers for the test's own names.

    Each time one of the test's names (under example.test) is asked for,
    the lookup is recorded and the table answers for it, built on the
    requested port.  Any other name goes to the real resolver,
    unrecorded.
    """

    def __init__(self) -> None:
        self._real = socket.getaddrinfo
        self._table: dict[str, list[str]] = {}
        self.calls: dict[str, int] = {}

    def add(self, name: str, addresses: list[str]) -> None:
        self._table[name] = addresses

    def __call__(self, host, port, family=0, type=0, proto=0, flags=0):
        if host not in self._table:
            return self._real(host, port, family, type, proto, flags)
        self.calls[host] = self.calls.get(host, 0) + 1
        if host == _ONCE:
            # 127.0.0.1 the first time, 169.254.169.254 on any later
            # lookup: a second resolution of the name would be denied.
            addresses = [_LOOPBACK if self.calls[host] == 1 else _LINK_LOCAL]
        else:
            addresses = self._table[host]
        return _answer(addresses, port)


class _StandInSSLContext:
    """A stand-in SSL context recording the server_hostname it wraps for."""

    def __init__(self) -> None:
        self.verify_mode = ssl.CERT_REQUIRED
        self.check_hostname = True
        self.server_hostnames: list[str] = []

    def wrap_socket(self, sock, server_hostname=None):
        self.server_hostnames.append(server_hostname)
        return sock


def test_issue1166_freeform(monkeypatch):
    double = _Double(port=0)
    server = HTTPServer(("127.0.0.1", 0), _make_handler(double))
    double.port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    resolver = _Resolver()
    resolver.add(_DENIED, [_LINK_LOCAL])
    resolver.add(_MIXED, [_LOOPBACK, _LINK_LOCAL])
    resolver.add(_V6_LINK, ["fe80::1"])
    resolver.add(_MAPPED, ["::ffff:169.254.169.254"])
    resolver.add(_ZERO, ["0.0.0.0"])
    resolver.add(_ONCE, [_LOOPBACK])
    resolver.add(_STRICT, [_LOOPBACK])
    resolver.add(_STRICT_OK, [_LOOPBACK])
    resolver.add(_APP, [_LOOPBACK])
    resolver.add(_META, [_LINK_LOCAL])
    resolver.add(_TLS, [_LOOPBACK])
    resolver.add(_TLS_BAD, [_LINK_LOCAL])
    monkeypatch.setattr(socket, "getaddrinfo", resolver)
    monkeypatch.delenv("EGRESS_POLICY", raising=False)
    monkeypatch.delenv("EGRESS_ALLOWED_HOSTS", raising=False)

    def url(name: str, path: str = "/data") -> str:
        return f"http://{name}:{double.port}{path}"

    try:
        # A name that resolves to 169.254.169.254: the as-written check
        # passes without asking the resolver, and the fetch is denied by
        # the resolved address — the message names the host and
        # "link-local" but never the address itself.
        target = url(_DENIED)
        validate_destination(target)
        assert resolver.calls.get(_DENIED) is None
        with pytest.raises(EgressDestinationDenied) as denied:
            fetch_bytes(target)
        message = str(denied.value)
        assert _DENIED in message
        assert "link-local" in message
        assert _LINK_LOCAL not in message
        # The name was resolved exactly once, and the double saw nothing.
        assert resolver.calls[_DENIED] == 1
        assert double.requests == []

        # One denied address among allowed ones refuses the whole name,
        # so the client never falls back to the allowed one.
        with pytest.raises(EgressDestinationDenied):
            fetch_bytes(url(_MIXED))
        assert resolver.calls[_MIXED] == 1
        assert double.requests == []

        # The other denied forms, with their reasons in the message and
        # the resolved address in none of them.
        for name, fragment, address in (
            (_V6_LINK, "link-local", "fe80::1"),
            (_MAPPED, "link-local", "::ffff:169.254.169.254"),
            (_ZERO, "unspecified", "0.0.0.0"),
        ):
            with pytest.raises(EgressDestinationDenied) as denied:
                fetch_bytes(url(name))
            message = str(denied.value)
            assert fragment in message
            assert address not in message
        assert double.requests == []

        # An allowed name: 127.0.0.1 the first time, 169.254.169.254 on
        # any later lookup.  The fetch returns the body, the name is
        # resolved exactly once, and the double saw one request carrying
        # the name with its port as the Host header.
        body = fetch_bytes(url(_ONCE))
        assert body == _DATA_BODY
        assert resolver.calls[_ONCE] == 1
        assert double.requests == [("/data", f"{_ONCE}:{double.port}")]

        # On a machine without IPv6 no socket can be made for the first
        # address, and the fetch goes on to the second.
        resolver.add(_BOTH, ["2001:db8::1", _LOOPBACK])
        make_socket = socket.socket

        def without_ipv6(family=socket.AF_INET, *args, **kwargs):
            if family == socket.AF_INET6:
                raise OSError(97, "Address family not supported by protocol")
            return make_socket(family, *args, **kwargs)

        with monkeypatch.context() as patched:
            patched.setattr("app.egress.http.socket.socket", without_ipv6)
            assert fetch_bytes(url(_BOTH)) == _DATA_BODY
        assert double.requests.pop() == ("/data", f"{_BOTH}:{double.port}")

        # Strict mode: the name resolving to 127.0.0.1 is denied as
        # loopback by its resolved address.
        monkeypatch.setenv("EGRESS_POLICY", "strict")
        with pytest.raises(EgressDestinationDenied) as denied:
            fetch_bytes(url(_STRICT))
        assert "loopback" in str(denied.value)
        assert double.requests == [("/data", f"{_ONCE}:{double.port}")]

        # Unless the name is exempted in EGRESS_ALLOWED_HOSTS (among
        # others), where the fetch returns the body.
        monkeypatch.setenv("EGRESS_ALLOWED_HOSTS", f"{_STRICT_OK}, other.example.test")
        body = fetch_bytes(url(_STRICT_OK))
        assert body == _DATA_BODY
        assert double.requests[-1] == ("/data", f"{_STRICT_OK}:{double.port}")
        monkeypatch.delenv("EGRESS_POLICY", raising=False)
        monkeypatch.delenv("EGRESS_ALLOWED_HOSTS", raising=False)

        # A redirect: the first hop reaches the double, and the target,
        # resolving to 169.254.169.254, is denied by name.
        seen = len(double.requests)
        with pytest.raises(EgressDestinationDenied) as denied:
            fetch_bytes(url(_APP, "/hop"))
        message = str(denied.value)
        assert _META in message
        assert "link-local" in message
        assert _LINK_LOCAL not in message
        assert double.requests[seen:] == [("/hop", f"{_APP}:{double.port}")]

        # HTTPS: the guarded connection to a name resolving to
        # 127.0.0.1 connects to the plain TCP listener there and wraps
        # the checked socket for the as-written name.
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener_port = listener.getsockname()[1]
        try:
            context = _StandInSSLContext()
            connection = _GuardedHTTPSConnection(_TLS, listener_port, context=context)
            try:
                connection.connect()
                assert context.server_hostnames == [_TLS]
                assert connection.sock.getpeername()[0] == _LOOPBACK
            finally:
                connection.close()
            accepted, _address = listener.accept()
            accepted.close()

            # The same class to a name resolving to 169.254.169.254 is
            # denied from connect().
            bad = _GuardedHTTPSConnection(_TLS_BAD, listener_port)
            with pytest.raises(EgressDestinationDenied):
                bad.connect()
        finally:
            listener.close()
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
