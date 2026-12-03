"""Issue 931 proof: the deprecated schema module is removed and unimported."""

import ast
import tempfile
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parent.parent
APP_DIR = BACKEND_ROOT / "app"
SCHEMA_FILE = APP_DIR / "db" / "schema.py"
README_FILE = BACKEND_ROOT / "README.md"
SCHEMA_MODULE = "app.db.schema"


def _resolved_module(
    node: ast.ImportFrom, package_parts: tuple[str, ...]
) -> str | None:
    """Absolute dotted module an ImportFrom resolves to, or None if it
    escapes the app package tree."""
    if node.level:
        up = node.level - 1
        if up > len(package_parts):
            return None
        anchor = package_parts[: len(package_parts) - up]
    else:
        anchor = []
    parts = list(anchor)
    if node.module:
        parts.extend(node.module.split("."))
    return ".".join(parts) or None


def _schema_imports(path: Path, app_dir: Path) -> list[str]:
    """Offending import statements in one file that reach app.db.schema."""
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    package_parts = ("app",) + path.relative_to(app_dir).parent.parts
    offenders: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == SCHEMA_MODULE or alias.name.startswith(
                    SCHEMA_MODULE + "."
                ):
                    offenders.append(f"{path.name}:{node.lineno}: import {alias.name}")
        elif isinstance(node, ast.ImportFrom):
            module = _resolved_module(node, package_parts)
            if module is None:
                continue
            names = {alias.name for alias in node.names if alias.name != "*"}
            if (
                module == SCHEMA_MODULE
                or module.startswith(SCHEMA_MODULE + ".")
                or (module == "app.db" and "schema" in names)
            ):
                offenders.append(f"{path.name}:{node.lineno}: from {module} import ...")
    return offenders


def _scan_app_dir(app_dir: Path) -> list[str]:
    """Every app.db.schema import statement under an app package directory."""
    offenders: list[str] = []
    for path in sorted(app_dir.rglob("*.py")):
        if not path.is_file():
            continue
        offenders.extend(_schema_imports(path, app_dir))
    return offenders


def _assert_scanner_detects_schema_imports() -> None:
    """Run the scanner on a synthetic app tree so relative and absolute import
    styles of app.db.schema are detected and a directory named ``*.py`` is
    skipped without breaking the scan."""
    with tempfile.TemporaryDirectory() as tmp:
        app_dir = Path(tmp) / "app"
        (app_dir / "db").mkdir(parents=True)
        (app_dir / "pkg").mkdir()
        (app_dir / "trap.py").mkdir()
        (app_dir / "trap.py" / "inner.py").write_text("VALUE = 1\n", encoding="utf-8")
        top_level = {
            "abs_import.py": "import app.db.schema\n",
            "abs_from.py": "from app.db.schema import CREATE_CONTACTS_TABLE\n",
            "from_pkg.py": "from app.db import schema\n",
            "top_relative.py": "from .db import schema\n",
        }
        for name, source in top_level.items():
            (app_dir / name).write_text(source, encoding="utf-8")
        (app_dir / "db" / "db_relative.py").write_text(
            "from . import schema\n", encoding="utf-8"
        )
        (app_dir / "pkg" / "pkg_relative.py").write_text(
            "from ..db import schema\n", encoding="utf-8"
        )
        (app_dir / "pkg" / "pkg_relative_module.py").write_text(
            "from ..db.schema import CREATE_CONTACTS_TABLE\n", encoding="utf-8"
        )
        (app_dir / "pkg" / "pkg_other.py").write_text(
            "from .db import schema\n", encoding="utf-8"
        )
        offenders = _scan_app_dir(app_dir)
        flagged = {item.split(":", 1)[0] for item in offenders}
        assert flagged == {
            "abs_import.py",
            "abs_from.py",
            "from_pkg.py",
            "top_relative.py",
            "db_relative.py",
            "pkg_relative.py",
            "pkg_relative_module.py",
        }, "scanner under- or over-flagged app.db.schema imports: " + "; ".join(
            offenders
        )


def test_issue931_freeform():
    assert not SCHEMA_FILE.exists(), f"deprecated module still present: {SCHEMA_FILE}"
    offenders = _scan_app_dir(APP_DIR)
    assert not offenders, "app.db.schema is still imported by: " + "; ".join(offenders)
    assert "schema.py" not in README_FILE.read_text(encoding="utf-8")
    _assert_scanner_detects_schema_imports()
