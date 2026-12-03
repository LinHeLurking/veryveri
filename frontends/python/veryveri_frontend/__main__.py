"""Command line entry point: ``python3 -m veryveri_frontend extract ...``.

The command exists so the lowering is reproducible outside pytest and so a
developer can see exactly what the core will be asked about.  Two modes:

* ``extract`` prints or writes the shared MLIR module and the coverage-gap
  report.  Extraction errors (unreadable file, syntax error) exit non-zero;
  coverage gaps are data and do not.
* ``--check`` additionally runs the C++ driver on the produced module and
  propagates its exit code, which is the same check ``tests/ir`` performs on
  hand-written modules.  A module that does not parse and verify is never
  reported as a successful extraction.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from .extract import Extraction, extract
from .symbols import ExtractionError


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def default_driver() -> Path:
    override = os.environ.get("VERYVERI_DRIVER")
    if override:
        return Path(override)
    return repo_root() / "build" / "tools" / "veryveri-opt" / "veryveri-opt"


def _write_output(path: str, text: str) -> None:
    if path == "-":
        sys.stdout.write(text)
        return
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text(text, encoding="utf-8")


def _run_driver(driver: Path, module_path: Path) -> int:
    if not driver.is_file():
        sys.stderr.write(
            f"veryveri-frontend: driver not found at {driver}\n"
            "build the native tree first or pass --driver/VERYVERI_DRIVER\n"
        )
        return 2
    completed = subprocess.run(
        [str(driver), str(module_path), "-o", os.devnull],
        capture_output=True,
        text=True,
    )
    if completed.stdout:
        sys.stdout.write(completed.stdout)
    if completed.stderr:
        sys.stderr.write(completed.stderr)
    return completed.returncode


def _print_gaps(extraction: Extraction) -> None:
    if not extraction.gaps:
        return
    sys.stderr.write(f"coverage gaps in {extraction.verify_file}: {len(extraction.gaps)}\n")
    for gap in extraction.gaps:
        sys.stderr.write(
            f"  {gap.loc.file}:{gap.loc.line}:{gap.loc.column}: {gap.what} [{gap.owner}]\n"
        )


def cmd_extract(args: argparse.Namespace) -> int:
    try:
        extraction = extract(args.file, optimize=args.optimize)
    except ExtractionError as error:
        sys.stderr.write(f"veryveri-frontend: {error}\n")
        return 2

    module = extraction.module_text
    temporary: Path | None = None
    if args.output:
        _write_output(args.output, module)
        module_path = Path(args.output)
    elif args.check:
        # Keep stdout clean for the driver's own output in check mode.
        with tempfile.NamedTemporaryFile("w", suffix=".mlir", delete=False, encoding="utf-8") as handle:
            handle.write(module)
            module_path = Path(handle.name)
        temporary = module_path
    else:
        module_path = Path("-")
        sys.stdout.write(module)

    try:
        if args.report:
            payload = extraction.as_json()
            payload["command"] = "extract --check" if args.check else "extract"
            _write_output(args.report, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")
        _print_gaps(extraction)
        if not extraction.properties and not extraction.models:
            sys.stderr.write(
                f"veryveri-frontend: no @v.property and no v.model in {extraction.verify_file}\n"
            )
        if args.check:
            return _run_driver(Path(args.driver), module_path)
        return 0
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m veryveri_frontend",
        description="Lower a VeryVeri verification file to the shared vv dialect.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)
    extract_parser = subparsers.add_parser(
        "extract", help="lower a *.verify.py file into shared MLIR"
    )
    extract_parser.add_argument("file", help="path to a *.verify.py file")
    extract_parser.add_argument(
        "-o", "--output", help="write the module here ('-' for stdout); default stdout"
    )
    extract_parser.add_argument(
        "--report", help="write the extraction report (properties, gaps, sources) as JSON"
    )
    extract_parser.add_argument(
        "--check",
        action="store_true",
        help="run the C++ driver on the module and propagate its exit code",
    )
    optimize = extract_parser.add_mutually_exclusive_group()
    optimize.add_argument(
        "--optimize",
        dest="optimize",
        action="store_true",
        default=None,
        help="analyse the asserts-disabled configuration (python -O); asserts become gaps",
    )
    optimize.add_argument(
        "--no-optimize",
        dest="optimize",
        action="store_false",
        help="analyse the default configuration, where asserts run",
    )
    extract_parser.add_argument(
        "--driver",
        default=str(default_driver()),
        help="path to veryveri-opt (default: $VERYVERI_DRIVER or build/tools/veryveri-opt/veryveri-opt)",
    )
    extract_parser.set_defaults(func=cmd_extract)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":  # pragma: no cover - exercised through the module
    sys.exit(main())
