"""Collect top-level native model registrations without importing the project."""
import ast
import json
import os
from pathlib import Path
from importlib.machinery import BYTECODE_SUFFIXES, EXTENSION_SUFFIXES
import sys
import typing

# The existing source reader provides UTF-16 ranges and Python binding information.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from python import Source, module_effect


def require(predicate, message):
    if not predicate:
        raise ValueError(message)


def call_name(call, aliases):
    if (isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
            and isinstance(call.func.value, ast.Name) and call.func.value.id in aliases):
        return call.func.attr


def keywords(call, allowed):
    result = {kw.arg: kw.value for kw in call.keywords}
    require(set(result) <= set(allowed) and len(result) == len(call.keywords), 'unexpected or duplicate keyword')
    return result


def one_arg(args):
    return (len(args.args) == 1 and not args.defaults and not args.vararg and not args.kwarg
            and not args.kwonlyargs and not args.posonlyargs)


def predicate(src, fn):
    require(isinstance(fn, ast.Lambda) and one_arg(fn.args), 'expected a single-argument state lambda')
    param = fn.args.args[0].arg
    ops = {ast.And: 'and', ast.Or: 'or', ast.Not: 'not', ast.USub: 'neg', ast.Add: '+',
           ast.Sub: '-', ast.Mult: '*', ast.Eq: '==', ast.NotEq: '!=', ast.Lt: '<',
           ast.LtE: '<=', ast.Gt: '>', ast.GtE: '>='}

    def expr(node):
        result = dict(loc=src.loc(node), args=[])
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == param:
            return dict(result, op='var', value=node.attr)
        if isinstance(node, ast.Constant) and type(node.value) in (bool, int, str):
            kind = {bool: 'bool', int: 'int', str: 'str'}[type(node.value)]
            return dict(result, op=kind, value=str(node.value) if kind == 'int' else node.value)
        if isinstance(node, ast.UnaryOp):
            operands, op = [node.operand], node.op
        elif isinstance(node, ast.BinOp):
            operands, op = [node.left, node.right], node.op
        elif isinstance(node, ast.Compare) and len(node.ops) == 1:
            operands, op = [node.left, *node.comparators], node.ops[0]
        elif isinstance(node, ast.BoolOp):
            # Keep the common IR binary even for Python's n-ary Boolean operators.
            result = expr(node.values[0])
            for item in node.values[1:]:
                result = dict(loc=src.loc(node), op=ops[type(node.op)], args=[result, expr(item)])
            return result
        else:
            raise ValueError('unsupported model predicate expression ' + ast.unparse(node))
        require(type(op) in ops, 'unsupported model predicate operator')
        return dict(result, op=ops[type(op)], args=list(map(expr, operands)))
    return expr(fn.body)


class Collector:
    def __init__(self, file, snapshots):
        self.snapshots = snapshots
        self.modules = {}
        self.entry = self.load(file)
        self.tests = []
        self.aliases = {a.asname or a.name for node in self.entry.tree.body
                        if isinstance(node, ast.ImportFrom) and not node.level and node.module == 'veryveri'
                        for a in node.names if a.name == 'v'} if self.entry.tree else set()

    def load(self, file):
        file = os.path.relpath(file)
        if file not in self.modules:
            source = self.snapshots.get(file)
            if source is None:
                source = Path(file).read_text(encoding='utf-8')
            src = Source(file, source)
            src.index()
            self.modules[file] = src
        return self.modules[file]

    def exists(self, path):
        return os.path.relpath(path) in self.snapshots or path.is_file()

    def module_path(self, src, node):
        require(node.module and node.module.isidentifier() and not node.level,
                'temporal dependencies require standalone sibling modules; package imports are unsupported')
        directory = Path(src.file).parent
        require(directory == Path(self.entry.file).parent and not self.exists(directory / '__init__.py'),
                'package initialization or search paths require an import model')
        candidate = directory / (node.module + '.py')
        require(self.exists(candidate) and not self.exists(directory / node.module / '__init__.py'),
                'missing or ambiguous sibling source module ' + node.module)
        require(node.module not in sys.stdlib_module_names, 'local module conflicts with standard library ' + node.module)
        root = Path(node.module + '.py')
        require(root.resolve() == candidate.resolve() or not self.exists(root) and not self.exists(Path(node.module) / '__init__.py'),
                'competing project module ' + node.module)
        return candidate

    def binding(self, src, name, cls, before=None):
        require(name not in src.rebound, 'rebound source name ' + name)
        for node in src.tree.body:
            if before is not None and node.lineno >= before:
                continue
            if isinstance(node, cls) and node.name == name:
                return src, node
            if isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    if (alias.asname or alias.name) == name:
                        dep = self.load(self.module_path(src, node))
                        matches = [n for n in dep.tree.body if isinstance(n, cls) and n.name == alias.name] if dep.tree else []
                        require(len(matches) == 1 and alias.name not in dep.rebound, 'missing or ambiguous declaration ' + name)
                        return dep, matches[0]
        raise ValueError('unbound source name ' + name)

    def collect_model(self, node, model):
        src = self.entry
        require(len(node.items) == 1 and node.items[0].optional_vars is None, 'expected one model context')
        call = node.items[0].context_expr
        kw = keywords(call, ['initial'])
        init = kw.get('initial')
        require(not call.args and isinstance(init, ast.Call) and isinstance(init.func, ast.Name) and not init.args,
                'model initial requires a named dataclass constructor with scalar keyword fields')
        require(any(isinstance(n, ast.ImportFrom) and n.module == 'veryveri' and not n.level
                    and n.lineno < node.lineno and any((a.asname or a.name) == call.func.value.id and a.name == 'v' for a in n.names)
                    for n in src.tree.body), 'verifier must be imported before model registration')
        state_src, state = self.binding(src, init.func.id, ast.ClassDef, node.lineno)
        require(not state.bases and not state.keywords and len(state.decorator_list) == 1
                and state_src.expand(ast.unparse(state.decorator_list[0])) == 'dataclasses.dataclass',
                'initial constructor must be a plain dataclass')
        require(all(isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.value is None
                    for n in state.body), 'state dataclass must contain only declared fields')
        fields = [n.target.id for n in state.body]
        values = keywords(init, fields)
        require(len(set(fields)) == len(fields) and set(values) == set(fields), 'expected exactly the dataclass initial fields')
        for name, value in values.items():
            scalar = ast.literal_eval(value)
            require(type(scalar) in (int, str, bool), 'expected a scalar initial value')
            model['initial'].append(dict(field=name, value=scalar, loc=src.loc(value)))
        handles = set()
        for stmt in node.body:
            handle = None
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
                handle, call = stmt.targets[0].id, stmt.value
                require(handle not in src.bindings and handle not in handles, 'operation handle shadows a binding')
            elif isinstance(stmt, ast.Expr):
                call = stmt.value
            else:
                raise ValueError('unsupported statement inside model at line ' + str(stmt.lineno))
            method = call_name(call, self.aliases)
            if method == 'operation':
                kw = keywords(call, ['atomic', 'enabled'])
                require(len(call.args) == 1 and isinstance(call.args[0], ast.Name), 'expected a direct source operation')
                dep, fn = self.binding(src, call.args[0].id, ast.FunctionDef, node.lineno)
                require(not fn.decorator_list and one_arg(fn.args) and not any(isinstance(n, (ast.Yield, ast.YieldFrom)) for n in ast.walk(fn)),
                        'unsupported source operation signature or generator')
                annotation = fn.args.args[0].annotation
                require(isinstance(annotation, ast.Name) and self.binding(dep, annotation.id, ast.ClassDef) == (state_src, state),
                        'operation must take the declared initial dataclass')
                atomic = kw.get('atomic')
                require(atomic is None or isinstance(atomic, ast.Constant) and type(atomic.value) is bool,
                        'atomic requires a Boolean literal')
                op = dict(symbol=dep.file + '::' + fn.name, atomic=bool(atomic and atomic.value), loc=src.loc(stmt))
                if handle:
                    op['handle'] = handle
                    handles.add(handle)
                if 'enabled' in kw:
                    op['enabled'] = predicate(src, kw['enabled'])
                model['operations'].append(op)
            elif method == 'weak_fair':
                require(not handle and not call.keywords and len(call.args) == 1 and isinstance(call.args[0], ast.Name)
                        and call.args[0].id in handles, 'expected a previously registered operation handle')
                model['fairness'].append(dict(handle=call.args[0].id, loc=src.loc(stmt)))
            elif method in ('leads_to', 'invariant'):
                require(not handle and not call.keywords and len(call.args) == (2 if method == 'leads_to' else 1),
                        'unsupported property arguments')
                model['goals'].append(dict(name=method + '_' + str(stmt.lineno), text=ast.get_source_segment(src.text, call),
                                            kind=method, events=[], predicates=[predicate(src, fn) for fn in call.args], loc=src.loc(call)))
            else:
                raise ValueError('unsupported model registration at line ' + str(stmt.lineno))

    def check_module(self, src, registrations, active, checked):
        if src.file in checked:
            return
        require(src.file not in active, 'cyclic module initialization in ' + src.file)
        active = active | {src.file}
        require(src.tree is not None, 'invalid Python module ' + src.file)
        require(not self.exists(Path(src.file).parent / '__init__.py'), 'package initialization is unsupported')
        require(not src.rebound and not src.bindings.intersection(('int', 'bool', 'str', 'list', 'dict', 'tuple')),
                'rebound module or built-in declaration in ' + src.file)
        for node in src.tree.body:
            if node in registrations:
                continue
            # Annotations/defaults execute while loading a Python module. Only inert signatures participate.
            for fn in [n for n in ast.walk(node) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))]:
                annotations = [a.annotation for a in (*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs)] + [fn.returns]
                for expr in filter(None, annotations):
                    require(all(isinstance(part, (ast.Name, ast.Load, ast.Constant, ast.Subscript, ast.Tuple))
                                for part in ast.walk(expr)), 'dynamic annotation in ' + src.file)
                for default in fn.args.defaults + [d for d in fn.args.kw_defaults if d is not None]:
                    ast.literal_eval(default)
            if (src is self.entry and isinstance(node, ast.FunctionDef) and len(node.decorator_list) == 1
                    and call_name(node.decorator_list[0], self.aliases) in ('property', 'unsafe_property')):
                decorator = node.decorator_list[0]
                require(len(decorator.args) == 1 and isinstance(decorator.args[0], ast.Constant)
                        and isinstance(decorator.args[0].value, str), 'expected literal sibling property name')
                require(not decorator.keywords, 'unsupported sibling property registration options. Use @v.property(name).')
                self.tests.append(src.file + '::' + node.name)
                continue
            if isinstance(node, ast.ImportFrom):
                require(all(a.name != '*' for a in node.names), 'wildcard import in ' + src.file)
                base = Path(src.file).parent / (node.module or '')
                require(not any(self.exists(Path(str(stem) + suffix)) for stem in (base, base / '__init__')
                                for suffix in EXTENSION_SUFFIXES + BYTECODE_SUFFIXES), 'competing compiled module candidate')
                if not node.level and node.module in ('veryveri', 'dataclasses', 'typing', '__future__'):
                    runtime = Path(__file__).resolve().parents[2] / 'veryveri'
                    bundled = node.module == 'veryveri' and base.resolve() == runtime
                    require(not self.exists(base.with_suffix('.py')) and (bundled or not self.exists(base / '__init__.py')),
                            'shadowed module ' + node.module)
                    if node.module == 'typing':
                        require(all(a.name in typing.__all__ for a in node.names), 'unsupported typing import')
                    if node.module in ('veryveri', 'dataclasses', '__future__'):
                        allowed = {'veryveri': 'v', 'dataclasses': 'dataclass', '__future__': 'annotations'}
                        require(all(a.name == allowed[node.module] for a in node.names), 'unsupported runtime import')
                else:
                    dep = self.load(self.module_path(src, node))
                    require(all(a.name in dep.bindings for a in node.names), 'missing imported name in ' + dep.file)
                    self.check_module(dep, registrations, active, checked)
            elif isinstance(node, ast.Import):
                raise ValueError('expected explicit named imports in temporal dependencies')
            if isinstance(node, ast.ClassDef):
                require(all(isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.value is None
                            and isinstance(n.annotation, (ast.Name, ast.Constant)) for n in node.body),
                        'unsupported class initialization in ' + src.file)
            require(not module_effect(node, src), 'unbound executable statement in ' + src.file + ':' + str(node.lineno))
        checked.add(src.file)

    def collect(self):
        if self.entry.tree is None:
            return None
        contexts = [n for n in self.entry.tree.body if isinstance(n, ast.With)
                    and any(call_name(item.context_expr, self.aliases) == 'model' for item in n.items)]
        if not contexts:
            return None
        models = []
        for node in contexts:
            model = dict(loc=self.entry.loc(node), initial=[], operations=[], fairness=[], goals=[], gaps=[])
            try:
                self.collect_model(node, model)
            except (ValueError, OSError, TypeError, SyntaxError) as error:
                model['gaps'].append(str(error))
            models.append(model)
        try:
            self.check_module(self.entry, contexts, set(), set())
        except (ValueError, OSError, TypeError, SyntaxError) as error:
            for model in models:
                model['gaps'].append(str(error))
        return dict(models=models, sources={f: s.text for f, s in self.modules.items()}, testFunctions=self.tests)


if __name__ == '__main__':
    request = json.load(sys.stdin)
    json.dump(Collector(request['file'], request['sources']).collect(), sys.stdout)
