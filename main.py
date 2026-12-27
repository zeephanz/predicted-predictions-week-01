"""Sandbox entrypoint: copy PREDICTED.json to /output (stdlib only, offline)."""
import os, shutil, sys
from pathlib import Path
def main():
    src = Path(os.environ.get("MAKEFUN_BOT_DIR", "/bot")) / "PREDICTED.json"
    dst_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    dst_dir.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copyfile(src, dst_dir / "PREDICTED.json")
    except OSError as e:
        print(f"PREDICTED.json copy failed: {e}", file=sys.stderr); return 1
    return 0
if __name__ == "__main__":
    raise SystemExit(main())
