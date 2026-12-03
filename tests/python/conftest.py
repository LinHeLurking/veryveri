"""Make ``_support`` importable for pytest collection."""

import _support

assert _support.REPO.is_dir(), "test support must resolve the repository root"
