"""Guard for the alembic chain (issue #860): no test may pin the current
head by revision id, and none may step down by a relative count such as
``"downgrade", "-2"`` — both silently rot as soon as the next migration
lands.

The head is derived from the migration chain with alembic's own
ScriptDirectory, and each candidate source is parsed, so a relative step
is found wherever it sits inside a downgrade call, an argument list, or
a literal list — on a later line than the downgrade included — while a
negative literal that has nothing to do with a downgrade stays clean.
Before the test tree is scanned, the detectors are checked against
synthetic sources built from the derived head, so a regression in either
fails here instead of going blind.
"""

import ast
import pathlib
import re

_TESTS_DIR = pathlib.Path(__file__).resolve().parent
_BACKEND = _TESTS_DIR.parent

_RELATIVE_STEP = re.compile(r"-\d+")
_STEP_IN_STRING = re.compile(r"\bdowngrade\s+-\d+")


def _derive_head() -> str:
    """The head of the migration chain, per alembic's own metadata."""
    from alembic.config import Config as AlembicConfig
    from alembic.script import ScriptDirectory

    config = AlembicConfig(str(_BACKEND / "alembic.ini"))
    heads = ScriptDirectory.from_config(config).get_heads()
    assert len(heads) == 1, f"alembic chain has multiple heads: {heads}"
    return heads[0]


def _relative_step(node: ast.AST) -> bool:
    """True for a quoted bare step such as "-1"."""
    return (
        isinstance(node, ast.Constant)
        and isinstance(node.value, str)
        and _RELATIVE_STEP.fullmatch(node.value) is not None
    )


def _call_name(call: ast.Call) -> str:
    func = call.func
    if isinstance(func, ast.Name):
        return func.id
    if isinstance(func, ast.Attribute):
        return func.attr
    return ""


def _call_elements(call: ast.Call) -> list[ast.expr]:
    return [*call.args, *(keyword.value for keyword in call.keywords)]


def _scan_source(source: str, head: str) -> list[tuple[int, str, str]]:
    """Violations in source, as (lineno, reason, line) triples.

    The head and in-string checks look at every string literal; the
    relative-step checks look at the parsed tree, so they reach steps on
    later lines of a call and ignore negative literals that are not
    downgrade steps.
    """
    tree = ast.parse(source)
    lines = source.splitlines()
    violations: list[tuple[int, str, str]] = []

    def report(node: ast.AST, reason: str) -> None:
        violations.append((node.lineno, reason, lines[node.lineno - 1]))

    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if head in node.value:
                report(node, "names the alembic head revision")
            if _STEP_IN_STRING.search(node.value) is not None:
                report(node, "steps down by a relative count inside a string")
        if isinstance(node, ast.Call) and _call_name(node) == "downgrade":
            for element in _call_elements(node):
                if _relative_step(element):
                    report(element, "passes a relative step to downgrade()")
        if isinstance(node, (ast.List, ast.Tuple)):
            elements: list[ast.expr] = node.elts
        elif isinstance(node, ast.Call):
            elements = _call_elements(node)
        else:
            continue
        for index, element in enumerate(elements):
            if isinstance(element, ast.Constant) and element.value == "downgrade":
                for later in elements[index + 1 :]:
                    if _relative_step(later):
                        report(
                            later,
                            "steps down by a relative count after a downgrade argument",
                        )
                        break
    violations.sort(key=lambda item: (item[0], item[1]))
    return violations


def test_issue860_freeform():
    head = _derive_head()

    # The detectors, checked on synthetic sources built from the derived
    # head before they are trusted on the real tree.
    must_catch = [
        f'assert script.get_heads() == ["{head}"]',
        f"assert script.get_heads() == ['{head}']",
        '_alembic("downgrade", "-2")',
        'command.downgrade(cfg, "-1")',
        '["alembic", "downgrade", "-3"]',
        '"alembic downgrade -1"',
        'command.downgrade(\n    cfg,\n    "-1",\n)',
        '_alembic(\n    "downgrade",\n    "-2",\n)',
        'subprocess.run([\n    "alembic",\n    "downgrade",\n    "-3",\n])',
    ]
    must_pass = [
        '_alembic("downgrade", "0104_align_reaper_idx_null_stat")',
        'assert delta == "-5"',
        'mode = "downgrade"; assert delta == "-5"',
        'log.info("downgrade", extra={"step": "-5"})',
        'monkeypatch.setenv("INGEST_MAX_ROWS_PER_RUN", "-3")',
        '_alembic(\n    "downgrade",\n    "0104_align_reaper_idx_null_stat",\n)',
    ]
    for source in must_catch:
        assert _scan_source(source, head), f"detector missed: {source!r}"
    for source in must_pass:
        assert not _scan_source(source, head), f"detector false positive: {source!r}"

    self_path = pathlib.Path(__file__).resolve()
    violations = []
    for path in sorted(_TESTS_DIR.rglob("*.py")):
        if path == self_path:
            continue
        source = path.read_text(encoding="utf-8")
        try:
            found = _scan_source(source, head)
        except SyntaxError as exc:
            found = [(exc.lineno or 1, "not parseable as python", "")]
        for lineno, reason, line in found:
            violations.append(
                f"{path.relative_to(_BACKEND)}:{lineno}: {reason}: {line.strip()}"
            )
    assert not violations, (
        "a test names the alembic head or steps down by a relative count:\n"
        + "\n".join(violations)
    )
