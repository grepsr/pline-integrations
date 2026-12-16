"""Check that the Python packages' copies of the pline.ai client are identical.

Each Python integration ships its own copy of client.py so it does not depend on another
framework's package. The copies may differ only in USER_AGENT, which identifies the
integration in pline.ai logs. Run from anywhere:

    python3 scripts/check_python_client_sync.py
"""

import difflib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COPIES = [
    ROOT / "llamaindex/python/llama_index/readers/pline/client.py",
    ROOT / "langchain/python/langchain_pline/client.py",
]
USER_AGENT_LINE = re.compile(r'^USER_AGENT = "[^"]+"$', re.MULTILINE)


def normalised(path: Path) -> list[str]:
    text = USER_AGENT_LINE.sub('USER_AGENT = "<per-package>"', path.read_text())
    return text.splitlines(keepends=True)


reference = normalised(COPIES[0])
failed = False
for copy in COPIES[1:]:
    diff = list(
        difflib.unified_diff(
            reference,
            normalised(copy),
            fromfile=str(COPIES[0].relative_to(ROOT)),
            tofile=str(copy.relative_to(ROOT)),
        )
    )
    if diff:
        failed = True
        sys.stdout.writelines(diff)

if failed:
    print("\nclient.py copies differ (beyond USER_AGENT): apply the change to every copy.")
    sys.exit(1)
print(f"client.py copies in sync ({len(COPIES)} packages).")
