"""Find native test modules without loading the modules or their dependencies."""
import ast
import json
import sys
import tokenize


def is_test(path):
    with tokenize.open(path) as source:
        try:
            body = ast.parse(source.read(), filename=path).body
        except SyntaxError:
            return path.endswith(('.verify.py', '_test.py')) or path.rsplit('/', 1)[-1].startswith('test_')
    imported = any(
        (isinstance(s, ast.ImportFrom) and s.module == 'veryveri') or
        (isinstance(s, ast.Import) and any(alias.name == 'veryveri' for alias in s.names))
        for s in body
    )
    return imported and any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and
                            n.func.attr in ('property', 'unsafe_property', 'model') for s in body for n in ast.walk(s))


json.dump([path for path in json.load(sys.stdin) if is_test(path)], sys.stdout)
