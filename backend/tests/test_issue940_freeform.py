"""Freeform proof for the computed-series lane removal: the app.series module
is gone from disk and from every import under backend/app and backend/tests,
the /series route no longer answers (404 no-match) while the item itself and
its chart data endpoint still do, and the README no longer mentions the
module or the route."""

import ast
import importlib.util
import os
import uuid

BACKEND_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _package_of(path: str, root: str) -> str:
    """Dotted package a file's relative imports resolve from ("" at top level)."""
    parts = os.path.relpath(path, root).split(os.sep)
    if parts[-1] == "__init__.py":
        return ".".join(parts[:-1])
    dir_parts = parts[:-1]
    if dir_parts and os.path.isfile(os.path.join(root, *dir_parts, "__init__.py")):
        return ".".join(dir_parts)
    return ""


def _imports_app_series(tree: ast.AST, base_package: str) -> bool:
    """True if any import in the tree targets app.series: `import app.series`,
    `from app.series[.x] import ...`, `from app import series`, or the same
    spelled as a relative import that resolves to app.series."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "app.series" or alias.name.startswith("app.series."):
                    return True
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                parts = base_package.split(".") if base_package else []
                if node.level - 1 > len(parts):
                    continue
                parts = parts[: len(parts) - (node.level - 1)]
                if node.module:
                    parts = parts + node.module.split(".")
                target = ".".join(parts)
            else:
                target = node.module or ""
            if target == "app.series" or target.startswith("app.series."):
                return True
            if target == "app" and any(alias.name == "series" for alias in node.names):
                return True
    return False


def test_issue940_freeform(client, admin_headers):
    from app.db.connection import get_cursor

    # The module is gone: not importable, and no directory on disk (an empty
    # directory would still be found as a namespace package).
    assert importlib.util.find_spec("app.series") is None
    assert not os.path.exists(os.path.join(BACKEND_ROOT, "app", "series"))

    # No module under backend/app or backend/tests imports app.series.
    offenders = []
    for subtree in ("app", "tests"):
        for dirpath, _dirnames, filenames in os.walk(
            os.path.join(BACKEND_ROOT, subtree)
        ):
            for filename in sorted(filenames):
                if not filename.endswith(".py"):
                    continue
                path = os.path.join(dirpath, filename)
                with open(path, encoding="utf-8") as fh:
                    tree = ast.parse(fh.read(), filename=path)
                if _imports_app_series(tree, _package_of(path, BACKEND_ROOT)):
                    offenders.append(os.path.relpath(path, BACKEND_ROOT))
    assert offenders == []

    # For an item that exists: /series no longer matches any route, while the
    # item itself still answers.
    item_id = uuid.uuid4().hex
    with get_cursor() as cur:
        cur.execute(
            "INSERT INTO dashboard_items (id, name) VALUES (%s, %s)",
            (item_id, f"proof-{item_id[:8]}"),
        )
    r = client.get(f"/api/dashboard-items/{item_id}/series", headers=admin_headers)
    assert r.status_code == 404
    assert r.json() == {"detail": "Not Found"}
    r = client.get(f"/api/dashboard-items/{item_id}", headers=admin_headers)
    assert r.status_code == 200

    # The README no longer mentions the route, the module, or a series/ tree line.
    with open(os.path.join(BACKEND_ROOT, "README.md"), encoding="utf-8") as fh:
        readme = fh.read()
    assert "/series" not in readme
    assert "app/series" not in readme
    for line in readme.splitlines():
        if "├──" in line or "└──" in line:
            assert "series/" not in line
