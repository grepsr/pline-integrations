"""Check that each language's copies of the pline.ai client are identical.

Every integration ships its own copy of the HTTP client so it does not depend on another
framework's package. Within a language the copies may differ only in USER_AGENT, which
identifies the integration in pline.ai logs. Run from anywhere:

    python3 scripts/check_client_sync.py
"""

import difflib
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GROUPS = {
    "Python": [
        ROOT / "llamaindex/python/llama_index/readers/pline/client.py",
        ROOT / "langchain/python/langchain_pline/client.py",
    ],
    "TypeScript": [
        ROOT / "llamaindex/typescript/src/client.ts",
        ROOT / "langchain/typescript/src/client.ts",
    ],
}
USER_AGENT_LINE = re.compile(
    r"""^(export const )?USER_AGENT = ("[^"]+"|'[^']+');?$""", re.MULTILINE
)


def normalised(path: Path) -> list[str]:
    text = USER_AGENT_LINE.sub("USER_AGENT = <per-package>", path.read_text())
    return text.splitlines(keepends=True)


failed = False
for language, copies in GROUPS.items():
    reference = normalised(copies[0])
    for copy in copies[1:]:
        diff = list(
            difflib.unified_diff(
                reference,
                normalised(copy),
                fromfile=str(copies[0].relative_to(ROOT)),
                tofile=str(copy.relative_to(ROOT)),
            )
        )
        if diff:
            failed = True
            sys.stdout.writelines(diff)
            print(
                f"\n{language}: client copies differ (beyond USER_AGENT); change every copy."
            )
        else:
            print(f"{language}: client copies in sync ({len(copies)} packages).")

sys.exit(1 if failed else 0)
