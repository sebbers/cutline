"""Write the OpenAPI document for contracts/. Run through `make contract`.

python -m cutline_api.openapi_export [OUTPUT]   (default: contracts/openapi.json)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

from cutline_api.app import create_app

DEFAULT_OUTPUT = Path(__file__).resolve().parents[2] / "contracts" / "openapi.json"


def openapi_document() -> dict[str, Any]:
    return create_app().openapi()


def render() -> str:
    """Stable text: sorted keys, two-space indent, trailing newline."""
    return json.dumps(openapi_document(), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def main(argv: list[str]) -> int:
    out = Path(argv[0]) if argv else DEFAULT_OUTPUT
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(render())
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
