"""Private protocol for the explicit, trusted `veryveri test` command."""
import dataclasses
import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import sys
from typing import get_args, get_origin, get_type_hints, is_typeddict

import veryveri as runtime


def hydrate(value, annotation):
    if get_origin(annotation) is list:
        (element,) = get_args(annotation)
        return [hydrate(item, element) for item in value]
    if dataclasses.is_dataclass(annotation) or is_typeddict(annotation):
        fields = get_type_hints(annotation)
        values = {k: hydrate(v, fields.get(k)) for k, v in value.items()}
        return annotation(**values) if dataclasses.is_dataclass(annotation) else values
    if annotation is int and type(value) is str:
        return int(value)
    return value


def encode(value):
    if dataclasses.is_dataclass(value):
        value = dataclasses.asdict(value)
    if type(value) is int and abs(value) > 2**53 - 1:
        return str(value)
    if isinstance(value, (list, tuple)):
        return [encode(item) for item in value]
    if isinstance(value, dict):
        return {key: encode(item) for key, item in value.items()}
    return value


def replay(fn, target, mode, cases, limit):
    result = {"name": target["name"], "mode": mode}
    batches = {}
    digest = hashlib.sha256()
    try:
        for index, args in enumerate(cases):
            if index >= limit:
                result["incomplete"] = f"Host case limit {limit} reached"
                break
            events = []
            outcome = "returned"
            message = None
            runtime._observations = events
            try:
                if not isinstance(args, (tuple, list)) or len(args) != len(target["params"]):
                    raise TypeError("Expected one positional argument tuple matching the property parameters")
                if mode == "replay":
                    annotations = get_type_hints(fn)
                    args = [hydrate(v, annotations.get(p["name"])) for v, p in zip(args, target["params"])]
                encoded = json.dumps(encode(args), ensure_ascii=True, allow_nan=False).encode('ascii')
                digest.update(str(len(encoded)).encode('ascii') + b':' + encoded)
                returned = fn(*runtime.snapshot(args))
                if inspect.isawaitable(returned) or inspect.isgenerator(returned) or inspect.isasyncgen(returned):
                    if inspect.iscoroutine(returned) or inspect.isgenerator(returned):
                        returned.close()
                    raise TypeError("Host properties must run synchronously")
            except runtime._AssertionFailed:
                outcome = "failed"
            except runtime._Discarded:
                outcome = "rejected"
            except Exception as error:
                outcome = "error"
                message = f"{type(error).__name__}: {error}"
            finally:
                runtime._observations = None
            key = json.dumps([events, outcome, message])
            if key in batches:
                batches[key]["count"] += 1
                continue
            batch = {"outcome": outcome, "count": 1, "events": events, "error": message}
            if outcome == "error" or any(not event[3] for event in events):
                try:
                    inputs = encode(args)
                    json.dumps(inputs, allow_nan=False)
                    batch["args"] = inputs
                except (TypeError, ValueError, RecursionError):
                    result["incomplete"] = "Host could not serialize the concrete argument tuple"
            batches[key] = batch
    except Exception as error:
        result["incomplete"] = f"{type(error).__name__}: {error}"
    result["inputDigest"] = digest.hexdigest()
    result["batches"] = list(batches.values())
    return result


def load_entry(path):
    directory = path.parent
    packages = []
    while (directory / "__init__.py").is_file():
        packages.insert(0, directory.name)
        directory = directory.parent
    sys.path.insert(0, str(directory))
    # Specification names like 'batch.verify.py' still belong directly to
    # their containing package for relative imports.
    name = ".".join([*packages, path.stem.replace('.', '_')])
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)


def main():
    request = json.load(sys.stdin)
    load_entry(Path(request["entry"]).resolve())
    results = []
    for target in request["targets"]:
        fn, options = runtime._registry[target["name"]]
        for mode, cases in options.items():
            if cases is not None and request["mode"] in (mode, "all"):
                results.append(replay(fn, target, mode, cases, request["maxCases"]))
        if request["mode"] != "finite":
            if target["witnesses"]:
                results.append(replay(fn, target, "replay", target["witnesses"], request["maxCases"]))
            elif not target["params"] and all(cases is None for cases in options.values()):
                results.append(replay(fn, target, "examples", [()], request["maxCases"]))
    with os.fdopen(3, "w", encoding="utf-8") as pipe:
        json.dump({"version": sys.version.split()[0], "results": results}, pipe, allow_nan=False)


if __name__ == "__main__":
    main()
