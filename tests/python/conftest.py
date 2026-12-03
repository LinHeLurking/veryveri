"""Make ``_support`` importable for pytest collection."""

import _support

assert _support.REPO.is_dir(), "test support must resolve the repository root"

# The pytest plugin is installed as an entry point, so it is active for this
# suite too.  Fixture `*.verify.py` files are inputs to the frontend tests, not
# properties of this project: they must not be collected as test items.
collect_ignore_glob = ["fixtures/*"]
