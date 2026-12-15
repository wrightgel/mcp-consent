"""Runs the consent page's deno tests from this folder. Skips (exit 0, says so) if deno is missing."""
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def main() -> int:
    deno = shutil.which("deno")
    if deno is None:
        print("skipped: deno is not installed", file=sys.stderr)
        return 0
    return subprocess.run([deno, "test", "--no-remote", "consent_test.js"], cwd=HERE).returncode


if __name__ == "__main__":
    sys.exit(main())
