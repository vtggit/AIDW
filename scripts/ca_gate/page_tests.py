"""A page test that a pull request newly breaks fails its merge gate.

The gate runs the whole page suite (``app/tests``) on a pull request that changes the
frontend. It used to read only the pull request's own proof from the report: every other
red test was printed and passed over, so a change that broke another screen could merge.

For the tests that failed, this script

1. runs their files on the base commit, twice for a test that fails: one that fails both
   times was red before this pull request, and is only named;
2. runs the rest again on the pull request, up to three tries: one that passes now fails
   only sometimes, and is only named. More than ``FLAKY_MAX`` are not run again: that many
   do not fail by chance;
3. fails, naming every test that is still red.

``read_report`` and ``evaluate`` are pure; ``run_suite`` runs ``page_suite.sh``.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from collections.abc import Callable

HERE = os.path.dirname(os.path.abspath(__file__))
BASE_RETRIES, AGAIN_RETRIES = 1, 2
FLAKY_MAX = 10

Test = tuple[str, str]  # (spec file under app/tests, test title)
Results = dict[Test, bool]  # True: passed or skipped


def read_report(path: str) -> Results:
    """The verdict of every test in a Playwright junit report. A test that passed on a retry
    has no failure there."""
    out: Results = {}
    for case in ET.parse(path).getroot().iter("testcase"):
        test = (case.get("classname") or "", case.get("name") or "")
        red = case.find("failure") is not None or case.find("error") is not None
        out[test] = out.get(test, True) and not red
    return out


def failed(results: Results) -> set[Test]:
    return {test for test, passed in results.items() if not passed}


def evaluate(
    red: set[Test],
    run_on_base: Callable[[list[str]], Results],
    run_again: Callable[[list[str]], Results],
) -> tuple[set[Test], set[Test], set[Test]]:
    """``(new, before, sometimes)``: the red tests this pull request broke, those already red
    on its base, and those that passed when run again. Nothing is run that is not needed.
    """

    def files(tests: set[Test]) -> list[str]:
        return sorted({spec for spec, _title in tests})

    before = red & failed(run_on_base(files(red))) if red else set()
    left = red - before
    if not left or len(left) > FLAKY_MAX:
        return left, before, set()
    new = left & failed(run_again(files(left)))
    return new, before, left - new


def run_suite(app: str, files: list[str], retries: int) -> Results:
    """Run ``files`` of the page specs of ``app`` (``page_suite.sh``) and read the report. A
    file ``app`` does not have is left out: its tests cannot be red there."""
    files = [f for f in files if os.path.exists(os.path.join(app, "tests", f))]
    if not files:
        return {}
    # Playwright takes a file argument as a regular expression: anchored, so that
    # issue218.spec.js does not also run issue2181.spec.js
    wanted = ["/{}$".format(f.replace(".", "\\.")) for f in files]
    with tempfile.TemporaryDirectory() as tmp:
        report = os.path.join(tmp, "report.xml")
        script = os.path.join(HERE, "page_suite.sh")
        rc = subprocess.run(
            ["bash", script, app, report, f"--retries={retries}", *wanted],
            check=False,
        ).returncode
        results = read_report(report) if rc in (0, 1) else {}
    if not results:
        raise SystemExit("::error::the page tests could not be run again: no verdict")
    return results


def render(new: set[Test], before: set[Test], sometimes: set[Test]) -> str:
    lines = []
    for tests, says in (
        (new, "pass on the base branch and fail with this pull request"),
        (before, "were red on the base branch already"),
        (sometimes, "failed once and passed when run again"),
    ):
        if tests:
            lines.append(f"{len(tests)} page test(s) {says}:")
            lines += [f"  {spec}: {title}" for spec, title in sorted(tests)]
    return "\n".join(lines) or "Every page test passed."


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    p.add_argument("--report", required=True, help="junit of the pull request's run")
    p.add_argument("--base", required=True, help="the commit to compare with")
    p.add_argument("--app", default="app", help="the frontend root")
    args = p.parse_args(argv)

    results = read_report(args.report)
    if not results:
        print(
            "::error::no page test ran: a spec file does not load (see the run above)"
        )
        return 1

    def on_base(files: list[str]) -> Results:
        with tempfile.TemporaryDirectory() as tmp:
            tree = os.path.join(tmp, "base")
            add = ["git", "worktree", "add", "--quiet", "--detach", tree, args.base]
            subprocess.run(add, check=True)
            try:
                return run_suite(os.path.join(tree, args.app), files, BASE_RETRIES)
            finally:
                remove = ["git", "worktree", "remove", "--force", tree]
                subprocess.run(remove, check=False)

    def again(files: list[str]) -> Results:
        return run_suite(os.path.abspath(args.app), files, AGAIN_RETRIES)

    new, before, sometimes = evaluate(failed(results), on_base, again)
    text = render(new, before, sometimes)
    print(text)
    for spec, title in sorted(new):
        where = f"{args.app}/tests/{spec}"
        print(f"::error file={where}::this pull request breaks the test: {title}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write(f"## Page tests\n\n```\n{text}\n```\n")
    return 1 if new else 0


if __name__ == "__main__":
    sys.exit(main())
