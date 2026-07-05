#!/usr/bin/env python3
"""Rebuild the inlined engine blocks of docs/index.html from src/.

The demo stays a single self-contained file; this tool re-inlines
src/vendor/diff.js, src/redline-core.js and src/overlay.js between their
drift markers. tools/check-drift.sh verifies the result; this script is the
one honest way to update the inlined copies after editing src/.
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEMO = ROOT / "docs" / "index.html"
FILES = ["vendor/diff.js", "redline-core.js", "overlay.js"]


def block(name: str) -> str:
    body = (ROOT / "src" / name).read_text()
    if not body.endswith("\n"):
        body += "\n"
    return f"// @redline-src-begin {name}\n{body}// @redline-src-end {name}\n"


def main() -> int:
    html = DEMO.read_text()
    for name in FILES:
        pat = re.compile(
            rf"// @redline-src-begin {re.escape(name)}\n.*?// @redline-src-end {re.escape(name)}\n",
            re.DOTALL,
        )
        new = block(name)
        html, n = pat.subn(lambda _m: new, html)
        if n != 1:
            print(f"error: expected exactly one marker block for {name}, found {n}", file=sys.stderr)
            return 1
    DEMO.write_text(html)
    print(f"rebuilt {DEMO} from src/ ({', '.join(FILES)})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
