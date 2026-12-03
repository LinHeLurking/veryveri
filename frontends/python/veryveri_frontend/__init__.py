"""Static Python frontend for the shared VeryVeri ``vv`` dialect.

Entry points:

* :func:`extract` — lower one ``*.verify.py`` file plus the production modules
  it imports into the shared MLIR module, without importing or executing any
  user code;
* ``python3 -m veryveri_frontend extract file.verify.py -o out.mlir`` — the
  same lowering as a command, with ``--check`` to run the C++ driver;
* :mod:`veryveri_frontend.pytest_plugin` — pytest collection of
  ``@v.property`` functions and per-property verdicts from the core.

The module is deliberately split so each concern has one home: ``symbols``
resolves imports and annotations, ``lower`` turns statements and expressions
into dialect ops, ``emitter`` prints them with source locations, and
``extract`` sequences the whole thing and records coverage gaps.
"""

from __future__ import annotations

from .extract import Extraction, PropertyInfo, extract
from .ir import Gap, Loc, VVType
from .symbols import ExtractionError

__all__ = [
    "Extraction",
    "ExtractionError",
    "Gap",
    "Loc",
    "PropertyInfo",
    "VVType",
    "extract",
]
