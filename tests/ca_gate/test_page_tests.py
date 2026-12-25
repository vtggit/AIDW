"""Tests for the merge gate's page tests: a test the pull request newly breaks fails it."""

import os
import subprocess
import sys

import pytest

sys.path.insert(
    0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "ca_gate")
)
import page_tests as P  # noqa: E402

A, B, C = ("a.spec.js", "a"), ("b.spec.js", "b"), ("c.spec.js", "c")
BASE, AGAIN = P.BASE_RETRIES, P.AGAIN_RETRIES


def junit(tmp_path, **verdicts):
    """A report with one test per spec: a="pass", b="fail", c="skip"."""
    inner = {"pass": "", "fail": '<failure message="no"/>', "skip": "<skipped/>"}
    cases = "".join(
        f'<testcase name="{k}" classname="{k}.spec.js">{inner[v]}</testcase>'
        for k, v in verdicts.items()
    )
    path = tmp_path / "report.xml"
    path.write_text(f"<testsuites><testsuite>{cases}</testsuite></testsuites>")
    return str(path)


class Runs:
    """Stands in for run_suite: the red tests of the base's run and of the second run."""

    def __init__(self, base=(), again=()):
        self.red = {BASE: set(base), AGAIN: set(again)}
        self.asked = []

    def __call__(self, app, files, retries):
        self.asked.append((retries, files))
        return {t: t not in self.red[retries] for t in (A, B, C) if t[0] in files}


@pytest.fixture
def gate(tmp_path, monkeypatch):
    """Run the gate on a report; returns (exit code, the runs it asked for)."""

    def run(runs, **verdicts):
        monkeypatch.setattr(P, "run_suite", runs)
        monkeypatch.setattr(P.subprocess, "run", lambda *a, **k: None)
        monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary.md"))
        code = P.main(["--report", junit(tmp_path, **verdicts), "--base", "HEAD^1"])
        return code, [run for run, _files in runs.asked]

    return run


def test_a_green_suite_passes_without_another_run(gate, capsys):
    assert gate(Runs(), a="pass", b="skip") == (0, [])
    assert "Every page test passed." in capsys.readouterr().out


def test_a_newly_red_test_fails_and_is_named(gate, capsys, tmp_path):
    runs = Runs(again=[B])
    assert gate(runs, a="pass", b="fail") == (1, [BASE, AGAIN])
    assert [files for _run, files in runs.asked] == [["b.spec.js"]] * 2
    out = capsys.readouterr().out
    assert "::error file=app/tests/b.spec.js::" in out
    assert "b.spec.js: b" in (tmp_path / "summary.md").read_text()


def test_a_test_red_on_the_base_is_named_only(gate, capsys):
    assert gate(Runs(base=[B]), a="pass", b="fail") == (0, [BASE])
    assert "were red on the base branch already" in capsys.readouterr().out


def test_a_test_that_passes_when_run_again_is_named_only(gate, capsys):
    assert gate(Runs(), a="pass", b="fail")[0] == 0
    assert "passed when run again" in capsys.readouterr().out


def test_each_red_test_gets_its_own_verdict(gate):
    runs = Runs(base=[A], again=[C])
    assert gate(runs, a="fail", b="fail", c="fail")[0] == 1
    assert runs.asked[1][1] == ["b.spec.js", "c.spec.js"]  # a is not run again


def test_a_test_the_base_does_not_have_is_new():
    red = {("new.spec.js", "n")}
    assert P.evaluate(
        red, lambda files: {}, lambda files: dict.fromkeys(red, False)
    ) == (
        red,
        set(),
        set(),
    )


def test_many_red_tests_are_no_chance_and_are_not_run_again():
    red = {(f"{n}.spec.js", "t") for n in range(P.FLAKY_MAX + 1)}

    def again(files):
        raise AssertionError("run again")

    assert P.evaluate(red, lambda files: {}, again) == (red, set(), set())


def test_a_run_without_a_single_test_fails(gate, capsys):
    """One spec file that does not load keeps Playwright from running any."""
    assert gate(Runs()) == (1, [])
    assert "no page test ran" in capsys.readouterr().out


@pytest.fixture
def suite(tmp_path, monkeypatch):
    """The real run_suite with a stand-in for page_suite.sh; returns the arguments it got."""
    (tmp_path / "tests").mkdir()
    (tmp_path / "tests" / "a.spec.js").write_text("")
    got = {}

    def fake(cmd, check):
        got["cmd"] = cmd
        if got["rc"] < 2:
            with open(cmd[3], "w") as out, open(got["report"]) as report:
                out.write(report.read())
        return subprocess.CompletedProcess(cmd, got["rc"])

    monkeypatch.setattr(P.subprocess, "run", fake)

    def run(rc, **verdicts):
        got.update(rc=rc, report=junit(tmp_path, **verdicts))
        files = ["a.spec.js", "gone.spec.js"]
        return P.run_suite(str(tmp_path), files, 2), got["cmd"][4:]

    return run


def test_only_the_files_that_exist_run_and_are_anchored(suite):
    results, args = suite(1, a="fail")
    assert results == {A: False}
    assert args == ["--retries=2", "/a\\.spec\\.js$"]


def test_a_run_without_a_verdict_stops_the_gate(suite):
    with pytest.raises(SystemExit, match="no verdict"):
        suite(3)
    with pytest.raises(SystemExit, match="no verdict"):
        suite(1)  # a report without a test
