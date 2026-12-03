"""Collect native Python tests and their local dependencies without importing project code."""
import ast
import hashlib
from importlib.machinery import BYTECODE_SUFFIXES, EXTENSION_SUFFIXES
import inspect
import io
import json
from pathlib import Path
import runpy
import sys
import tokenize
from types import CodeType

# Use the same CPython parsing, compile checks and UTF-16 source coordinates as SourceIR.
frontend = runpy.run_path(str(Path(__file__).with_name('python.py')))
Source = frontend['Source']
expr = frontend['expr']
INT, BOOL, STRING, UNKNOWN = ({'kind': k} for k in ('Int', 'Bool', 'String', 'Unknown'))
PRIMITIVES = {'int': INT, 'bool': BOOL, 'str': STRING}
EXCEPTIONS = frontend['EXCEPTIONS']
BUILTINS = {'len', 'set', 'list', 'range', 'all', 'enumerate', *PRIMITIVES, *EXCEPTIONS}
SPECIAL = {'veryveri': {'v'}, 'typing': {'TypedDict'}, 'dataclasses': {'dataclass'}, '__future__': {'annotations'}}
COMPARE = frontend['COMPARE']


class Gap(Exception):
    def __init__(self, node, message):
        super().__init__(message)
        self.node = node


def need(condition, node, message):
    if not condition:
        raise Gap(node, message)


def seq(item):
    return {'kind': 'Seq', 'items': [item], 'pythonList': True}


def atom(node, typ):
    return isinstance(node, ast.Constant) and type(node.value) is typ


def name(node, value):
    return isinstance(node, ast.Name) and node.id == value


def plain_arg(node):
    return isinstance(node, ast.Call) and len(node.args) == 1 and not node.keywords


def complete(body):
    return any(s['kind'] in ('return', 'raise') or (s['kind'] == 'if' and complete(s['body']) and complete(s['otherwise'])) for s in body)


class Module(Source):
    def __init__(self, file, text, package):
        super().__init__(str(file), text.removeprefix('\ufeff'))
        self.scopes = {}
        if self.tree is not None:
            code = compile(self.tree, str(file), 'exec', dont_inherit=True)
            self.scopes = {(c.co_name, c.co_firstlineno): c for c in code.co_consts if isinstance(c, CodeType)}
        self.package_path = package
        self.names = {}
        self.digest = hashlib.sha256(text.encode()).hexdigest()

    def loc(self, node):
        return dict(super().loc(node), version=self.digest)

    def bind(self, node, key, binding):
        need(key not in self.names and key not in BUILTINS and not key.startswith('__'), node, f'shadowed binding {key}')
        self.names[key] = binding

    def lookup(self, node):
        if isinstance(node, ast.Name):
            return self.names.get(node.id, ('builtin', node.id) if node.id in BUILTINS else None)
        if isinstance(node, ast.Attribute):
            owner = self.lookup(node.value)
            if owner and owner[0] == 'module':
                return owner[1].names.get(node.attr)
            if owner and owner[0] == 'special':
                return ('special', owner[1] + '.' + node.attr)
        return None


def annotation(src, node):
    if isinstance(node, ast.Subscript) and src.lookup(node.value) == ('builtin', 'list'):
        return seq(annotation(src, node.slice))
    binding = src.lookup(node)
    if binding and binding[0] == 'record':
        return binding[1]
    if binding and binding[0] == 'builtin' and binding[1] in PRIMITIVES:
        return PRIMITIVES[binding[1]]
    raise Gap(node, 'unsupported or unresolved type annotation')


class Program:
    def __init__(self, entry):
        self.root = entry.parent
        while (self.root / '__init__.py').is_file():
            self.root = self.root.parent
        self.doc = dict(version=1, language='python', entry=str(entry), sources={}, functions=[], properties=[], diagnostics=[])
        self.modules = {}
        self.loading = set()
        self.definitions = []
        for directory in reversed([p for p in entry.parents if p.is_relative_to(self.root) and p != self.root]):
            self.load(directory / '__init__.py')
        self.load(entry)
        dependencies = {}
        for src, node, fn, prop in self.definitions:
            lower = Lower(src, node, fn)
            if prop is not None:
                prop['steps'] = lower.steps(node.body)
                if lower.generator:
                    self.issue(src, node, 'generator property bodies do not execute synchronously', prop['name'])
                if not any(s['kind'] == 'ensure' for s in prop['steps']):
                    self.issue(src, node, 'property has no source-bound ensure', prop['name'])
                continue
            try:
                need(not lower.generator, node, 'generator production functions are unsupported')
                fn['body'] = lower.body(node.body)
                need(complete(fn['body']), node, 'production function can fall through without returning')
            except Gap as e:
                fn.update(body=[dict(kind='unsupported', loc=src.loc(e.node), reason=str(e))], effect='unknown')
            dependencies[fn['symbol']] = lower.callees
        # Modeled callers may invoke an explicit external symbol; backends check its contract
        # at each use. Recursive or unknown dependencies never enter this fixed point.
        resolved = {f['symbol'] for f in self.doc['functions'] if f['effect'] == 'external'}
        while True:
            ready = {f['symbol'] for f in self.doc['functions']
                     if f['effect'] == 'pure' and dependencies[f['symbol']] <= resolved} - resolved
            if not ready:
                break
            resolved.update(ready)
        for fn in self.doc['functions']:
            if fn['symbol'] not in resolved:
                fn['effect'] = 'unknown'

    def issue(self, src, node, message, property_name=None):
        diagnostic = dict(message=message, loc=src.loc(node))
        if property_name is not None:
            diagnostic['property'] = property_name
        self.doc['diagnostics'].append(diagnostic)

    def load(self, path):
        if path in self.modules:
            return self.modules[path]
        # Preserve the exact source snapshot, including CRLF and a possible UTF-8 BOM.
        raw = path.read_bytes()
        text = raw.decode('utf-8')
        self.doc['sources'][str(path)] = text
        src = Module(path, text, path.parent)
        try:
            encoding, _ = tokenize.detect_encoding(io.BytesIO(raw).readline)
            if encoding not in ('utf-8', 'utf-8-sig', 'ascii'):
                raise ValueError(f'unsupported Python source encoding {encoding}')
        except (SyntaxError, ValueError) as error:
            src.diagnose(str(error), src.range(1, 0, 1, 1))
        self.modules[path] = src
        self.loading.add(path)
        self.doc['diagnostics'].extend(src.result['diagnostics'])
        for stmt in src.tree.body if src.tree is not None else ():
            try:
                if path.suffix == '.pyi':
                    self.external_declaration(src, stmt)
                else:
                    self.declaration(src, stmt)
            except Gap as e:
                self.issue(src, e.node, str(e))
        self.loading.remove(path)
        return src

    def external_declaration(self, src, node):
        if isinstance(node, ast.Expr) and atom(node.value, str):
            return
        need(isinstance(node, ast.FunctionDef) and not node.decorator_list and not getattr(node, 'type_params', []),
             node, 'expected a named, non-overloaded function in the external declaration file')
        args = node.args
        need(not (args.vararg or args.kwarg or args.kwonlyargs or args.defaults or args.posonlyargs),
             node, 'external signatures require fixed positional parameters')
        need(len(node.body) == 1 and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant)
             and node.body[0].value.value is Ellipsis, node, 'external declaration requires an ellipsis body')

        def scalar(typ):
            need(isinstance(typ, ast.Name) and typ.id in PRIMITIVES, typ or node,
                 'expected an explicit primitive scalar type in the external signature')
            return PRIMITIVES[typ.id]

        fn = dict(name=node.name, symbol=src.file + '::' + node.name, language='python', loc=src.loc(node),
                  params=[dict(name=a.arg, type=scalar(a.annotation)) for a in args.args], returns=scalar(node.returns),
                  body=[], clauses=[], effect='external')
        src.bind(node, node.name, ('fn', fn))
        self.doc['functions'].append(fn)

    def resolve(self, src, stmt, module, level):
        base = self.root
        if level:
            base = src.package_path
            for _ in range(level - 1):
                base = base.parent
            need(base != self.root and base.is_relative_to(self.root), stmt, 'relative import outside a static package')
        parts = module.split('.')
        for i, part in enumerate(parts):
            package = base / part
            init = package / '__init__.py'
            source = base / (part + '.py')
            stub = base / (part + '.pyi')
            external = i == len(parts) - 1 and stub.is_file() and not package.is_dir()
            if not external:
                for stem in (package, package / '__init__'):
                    need(not any(Path(str(stem) + suffix).exists() for suffix in EXTENSION_SUFFIXES + BYTECODE_SUFFIXES),
                         stmt, f'compiled module candidate for {module} is outside static source resolution')
            if not level and i == 0:
                if part in SPECIAL:
                    runtime = Path(__file__).resolve().parents[2] / 'veryveri'
                    published = part == 'veryveri' and package == runtime
                    need(len(parts) == 1 and not source.exists() and (not package.exists() or published),
                         stmt, f'local shadow or unsupported import of {module}')
                    return ('special', module)
                need(part not in sys.stdlib_module_names, stmt, f'unsupported standard library binding {part}')
            path = stub if external else init if init.is_file() else source
            if external:
                self.doc.setdefault('externalModules', []).append(dict(declaration=str(stub), loc=src.loc(stmt)))
            need(path.is_file() and path.resolve() == path, stmt, f'unresolved static local import {module}')
            need(i == len(parts) - 1 or path == init, stmt, 'dotted import requires a regular source package')
            need(path not in self.loading, stmt, f'cyclic local import {module}')
            target = ('module', self.load(path))
            parent = self.modules.get(base / '__init__.py')
            if parent:
                # Python installs the submodule as an attribute of its parent package.
                prior = parent.names.get(part)
                need(prior is None or prior == target, stmt, f'submodule shadows package binding {part}')
                parent.names[part] = target
            base = package
        return target

    def imports(self, src, stmt):
        if isinstance(stmt, ast.Import):
            for a in stmt.names:
                target = self.resolve(src, stmt, a.name, 0)
                head = a.name.split('.')[0]
                if not a.asname and head != a.name:
                    target = self.resolve(src, stmt, head, 0)
                src.bind(stmt, a.asname or head, target)
            return
        for a in stmt.names:
            need(a.name != '*', stmt, 'wildcard imports have no fixed lexical binding')
            if not stmt.module and stmt.level:
                package = src.package_path
                for _ in range(stmt.level - 1):
                    package = package.parent
                owner = self.modules.get(package / '__init__.py')
                need(owner is not None, stmt, 'relative import requires a regular package')
                target = owner.names.get(a.name) or self.resolve(src, stmt, a.name, stmt.level)
            else:
                kind, owner = self.resolve(src, stmt, stmt.module, stmt.level)
                if kind == 'special':
                    need(a.name in SPECIAL[owner], stmt, f'unsupported external import {owner}.{a.name}')
                    target = ('special', owner + '.' + a.name)
                else:
                    target = owner.names.get(a.name)
                    need(target is not None, stmt, f'unresolved import {a.name} from {stmt.module}')
            src.bind(stmt, a.asname or a.name, target)

    def record(self, src, node):
        typed = (not node.decorator_list and len(node.bases) == 1 and src.lookup(node.bases[0]) == ('special', 'typing.TypedDict'))
        frozen = False
        if not node.bases and len(node.decorator_list) == 1:
            d = node.decorator_list[0]
            frozen = (isinstance(d, ast.Call) and src.lookup(d.func) == ('special', 'dataclasses.dataclass')
                      and not d.args and len(d.keywords) == 1 and d.keywords[0].arg == 'frozen'
                      and atom(d.keywords[0].value, bool) and d.keywords[0].value.value)
        need((typed or frozen) and not node.keywords, node, 'unsupported executable class or record decorator')
        fields = {}
        for s in node.body:
            need(isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name) and not s.target.id.startswith('__')
                 and s.target.id not in fields and s.value is None, s, 'record requires plain annotated fields')
            fields[s.target.id] = annotation(src, s.annotation)
        src.bind(node, node.name, ('record', dict(kind='Record', fields=fields, mutable=typed)))

    def declaration(self, src, node):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            return self.imports(src, node)
        if isinstance(node, ast.Expr) and atom(node.value, str) or isinstance(node, ast.Pass):
            return
        if isinstance(node, ast.ClassDef):
            return self.record(src, node)
        need(isinstance(node, ast.FunctionDef), node, 'unsupported executable module statement')
        a = node.args
        need(not (a.vararg or a.kwarg or a.kwonlyargs or a.defaults or a.posonlyargs), node, 'unsupported function signature or defaults')
        params = []
        for arg in a.args:
            try:
                need(arg.annotation is not None, arg, 'input requires a resolved annotation')
                typ = annotation(src, arg.annotation)
            except Gap as e:
                self.issue(src, e.node, str(e))
                typ = UNKNOWN
            params.append(dict(name=arg.arg, type=typ))
        prop = None
        if node.decorator_list:
            d = node.decorator_list[0]
            decorator = src.lookup(d.func) if isinstance(d, ast.Call) else None
            need(len(node.decorator_list) == 1 and decorator in (('special', 'veryveri.v.property'), ('special', 'veryveri.v.unsafe_property')),
                 d, 'unresolved or unsupported property decorator')
            need(len(d.args) == 1 and atom(d.args[0], str), d, 'property needs one literal name')
            for option in d.keywords:
                self.issue(src, option, f"Unsupported property registration option {option.arg or '**kwargs'}. Use @v.property(name).")
            need(src.file == self.doc['entry'], d, 'imported property registrations are unsupported')
            need(not any(p['name'] == d.args[0].value for p in self.doc['properties']), d, 'duplicate property name')
            need(node.returns is None or atom(node.returns, type(None)), node, 'unsupported property return annotation')
            prop = dict(name=d.args[0].value, loc=src.loc(node), params=params, steps=[])
            if decorator[1] == 'veryveri.v.unsafe_property':
                prop['unsafe'] = True
            result = UNKNOWN
        else:
            need(node.returns is not None, node, 'production function requires a return annotation')
            result = annotation(src, node.returns)
        fn = dict(name=node.name, symbol=src.file + '::' + node.name, language='python', params=params,
                  returns=result, clauses=[], effect='pure', loc=src.loc(node), body=[])
        src.bind(node, node.name, ('property' if prop is not None else 'fn', fn))
        self.definitions.append((src, node, fn, prop))
        if prop is None:
            self.doc['functions'].append(fn)
        else:
            self.doc['properties'].append(prop)


class Lower:
    def __init__(self, src, node, fn):
        self.src = src
        self.fn = fn
        self.callees = set()
        self.env = {p['name']: p['type'] for p in fn['params']}
        # CPython classifies locals for the entire block, including match captures,
        # comprehension walruses and stores after a return. No user code is run.
        code = src.scopes[node.name, min(n.lineno for n in [node, *node.decorator_list])]
        self.locals = set(code.co_varnames) | set(code.co_cellvars)
        self.generator = bool(code.co_flags & inspect.CO_GENERATOR)

    def binding(self, n):
        root = n
        while isinstance(root, ast.Attribute):
            root = root.value
        if isinstance(root, ast.Name) and root.id not in self.locals:
            return self.src.lookup(n)
        return None

    def builtin(self, n, key):
        return self.binding(n) == ('builtin', key)

    def emit(self, node, op, typ, args=(), **fields):
        return expr(op, self.src.loc(node), args, type=typ, **fields)

    def field_access(self, n):
        if isinstance(n, ast.Subscript) and atom(n.slice, str):
            return n.value, n.slice.value, True
        if isinstance(n, ast.Attribute):
            return n.value, n.attr, False
        raise Gap(n, 'expected a statically bound record field')

    def project(self, n, rows, key, mapping):
        need(rows['type']['kind'] == 'Seq', n, 'projection requires a plain sequence')
        item = rows['type']['items'][0]
        need(item['kind'] == 'Record' and item['mutable'] == mapping and key in item['fields'], n,
             'field access does not match the input record type')
        return self.emit(n, 'project', seq(item['fields'][key]), [rows], value=key)

    def clause(self, g):
        need(not g.ifs and not g.is_async, g.iter, 'filtered or asynchronous collection is unsupported')
        if isinstance(g.target, ast.Name):
            return [g.target.id], self.expression(g.iter)
        need(isinstance(g.target, ast.Tuple) and len(g.target.elts) == 2 and all(isinstance(t, ast.Name) for t in g.target.elts)
             and plain_arg(g.iter) and self.builtin(g.iter.func, 'enumerate'), g.iter, 'expected enumerate(rows) for indexed keys')
        names = [t.id for t in g.target.elts]
        need(names[0] != names[1], g.target, 'duplicate comprehension binder')
        return names, self.expression(g.iter.args[0])

    def projection(self, n):
        need(len(n.generators) == 1, n, 'projection requires exactly one comprehension clause')
        names, rows = self.clause(n.generators[0])
        item = n.elt
        indexed = len(names) == 2
        if indexed:
            need(isinstance(item, ast.Tuple) and len(item.elts) == 2 and name(item.elts[0], names[0]),
                 item, 'indexed key must contain the original position and projected field')
            item = item.elts[1]
        receiver, key, mapping = self.field_access(item)
        need(name(receiver, names[-1]), receiver, 'projection reads a different lexical binder')
        projected = self.project(item, rows, key, mapping)
        need(projected['type']['items'][0]['kind'] in ('Int', 'String', 'Bool'), item, 'set keys must be inert hashable scalars')
        if indexed:
            need(isinstance(n, ast.SetComp), n, 'indexed pairs are supported only as set keys')
            projected = self.emit(n, 'indexed', seq(UNKNOWN), [projected])
        if isinstance(n, ast.SetComp):
            return self.emit(n, 'toSet', {'kind': 'Set', 'items': projected['type']['items']}, [projected])
        return projected

    def table(self, n, comp):
        need(len(comp.generators) == 1, comp, 'table requires a single comprehension clause')
        names, rows = self.clause(comp.generators[0])
        need(rows['type']['kind'] == 'Seq' and name(comp.value, names[-1]), comp.value, 'table values must be the bound input rows')
        if len(names) == 2:
            need(name(comp.key, names[0]), comp.key, 'table index is not the bound input position')
            return self.emit(n, 'tableValues', rows['type'], [rows])
        receiver, key, mapping = self.field_access(comp.key)
        need(name(receiver, names[0]), receiver, 'table key reads a different lexical binder')
        projected = self.project(comp.key, rows, key, mapping)
        need(projected['type']['items'][0]['kind'] in ('String', 'Int', 'Bool'), comp.key, 'table key must be an inert scalar')
        return self.emit(n, 'tableValues', rows['type'], [rows], value=key)

    def distinct_pairs(self, n, gen):
        # all(rows[i][field] != rows[j][field] for i in range(len(rows)) for j in range(i+1,len(rows)))
        need(isinstance(gen, ast.GeneratorExp) and len(gen.generators) == 2, gen, 'expected all distinct index pairs')
        a, b = gen.generators
        for g in (a, b):
            need(isinstance(g.target, ast.Name) and not g.ifs and not g.is_async and isinstance(g.iter, ast.Call)
                 and self.builtin(g.iter.func, 'range') and not g.iter.keywords, g.iter, 'unsupported pair generator')
        i, j = a.target.id, b.target.id
        need(i != j and not {i, j} & (self.locals | self.src.names.keys() | BUILTINS), gen, 'shadowed distinct-pair binder')
        need(len(a.iter.args) == 1 and len(b.iter.args) == 2, gen, 'unsupported pair bounds')
        lower = b.iter.args[0]
        need(isinstance(lower, ast.BinOp) and isinstance(lower.op, ast.Add) and name(lower.left, i)
             and atom(lower.right, int) and lower.right.value == 1, lower, 'inner pair range must start at i + 1')
        size = a.iter.args[0]
        need(plain_arg(size) and self.builtin(size.func, 'len') and isinstance(size.args[0], ast.Name)
             and ast.dump(size) == ast.dump(b.iter.args[1]), size, 'pair bounds must use the same sequence length')
        test = gen.elt
        need(isinstance(test, ast.Compare) and len(test.ops) == 1 and isinstance(test.ops[0], ast.NotEq), test,
             'distinct pairs require a disequality predicate')
        left, key, mapping = self.field_access(test.left)
        right, other, mapping2 = self.field_access(test.comparators[0])
        need(key == other and mapping == mapping2 and all(isinstance(r, ast.Subscript) and name(r.value, size.args[0].id)
             and name(r.slice, idx) for r, idx in [(left, i), (right, j)]), test, 'pair comparison must read the same field of both indexed rows')
        ids = self.project(test, self.expression(size.args[0]), key, mapping)
        need(ids['type']['items'][0]['kind'] in ('String', 'Int', 'Bool'), test, 'distinct pairs require scalar field values')
        return self.emit(n, 'nodup', BOOL, [ids])

    def call(self, n):
        need(not n.keywords, n, 'keyword or expanded calls are unsupported')
        binding = self.binding(n.func)
        if binding and binding[0] == 'fn':
            fn = binding[1]
            self.callees.add(fn['symbol'])
            need(len(n.args) == len(fn['params']), n, 'call arity differs from the source definition')
            args = [self.expression(a, p['type']) for a, p in zip(n.args, fn['params'])]
            need(all(a['type'] == p['type'] for a, p in zip(args, fn['params'])), n, 'call argument is outside the declared domain')
            return self.emit(n, 'call', fn['returns'], args, value=fn['symbol'])
        need(plain_arg(n) and binding and binding[0] == 'builtin', n, 'unresolved, shadowed or effectful call')
        key, arg = binding[1], n.args[0]
        if key == 'all':
            return self.distinct_pairs(n, arg)
        if key == 'list' and isinstance(arg, ast.Call) and isinstance(arg.func, ast.Attribute) and arg.func.attr == 'values':
            need(not arg.args and not arg.keywords and isinstance(arg.func.value, ast.DictComp), arg, 'table values require a local dictionary comprehension')
            return self.table(n, arg.func.value)
        v = self.expression(arg)
        if key == 'len' and v['type']['kind'] in ('Seq', 'Set'):
            return self.emit(n, 'cardinality' if v['type']['kind'] == 'Set' else 'length', INT, [v])
        if key == 'set' and v['type']['kind'] == 'Seq' and v['type']['items'][0]['kind'] in ('Int', 'String', 'Bool'):
            return self.emit(n, 'toSet', dict(kind='Set', items=v['type']['items']), [v])
        raise Gap(n, 'unsupported builtin operation or operand type')

    def expression(self, n, expected=None):
        if isinstance(n, ast.Name):
            need(n.id in self.env, n, 'unbound local or mutable global ' + n.id)
            return self.emit(n, 'var', self.env[n.id], value=n.id)
        if isinstance(n, ast.Constant):
            if atom(n, bool):
                return self.emit(n, 'bool', BOOL, value=n.value)
            if atom(n, int):
                return self.emit(n, 'int', INT, value=str(n.value))
            if atom(n, str) and all(not 0xd800 <= ord(c) <= 0xdfff for c in n.value):
                return self.emit(n, 'str', STRING, value=n.value)
        if isinstance(n, ast.Call):
            return self.call(n)
        if isinstance(n, (ast.SetComp, ast.ListComp)):
            return self.projection(n)
        if isinstance(n, ast.List) and not n.elts:
            return self.emit(n, 'sequence', expected if expected and expected['kind'] == 'Seq' else seq(UNKNOWN))
        if isinstance(n, (ast.Subscript, ast.Attribute)):
            receiver, key, mapping = self.field_access(n)
            v = self.expression(receiver)
            t = v['type']
            need(t['kind'] == 'Record' and mapping == t['mutable'] and key in t['fields'], n, 'unresolved record field')
            return self.emit(n, 'field', t['fields'][key], [v], value=key)
        if isinstance(n, ast.BinOp) and type(n.op) in (ast.Add, ast.Sub, ast.Mult):
            a, b = self.expression(n.left), self.expression(n.right)
            need(a['type'] == b['type'] == INT, n, 'arithmetic requires integer operands')
            return self.emit(n, {ast.Add: '+', ast.Sub: '-', ast.Mult: '*'}[type(n.op)], INT, [a, b])
        if isinstance(n, ast.Compare):
            vs = [self.expression(x) for x in [n.left, *n.comparators]]
            ops = [COMPARE.get(type(op)) for op in n.ops]
            for a, b, op in zip(vs, vs[1:], ops):
                numeric = a['type'] in (INT, BOOL) and b['type'] in (INT, BOOL)
                string_eq = op in ('==', '!=') and a['type'] == b['type'] == STRING
                need(op and (numeric or string_eq), n, 'comparison requires supported scalar operands')
            if len(ops) == 1:
                return self.emit(n, ops[0], BOOL, vs)
            return self.emit(n, 'compareChain', BOOL, vs, operators=ops)
        if isinstance(n, ast.BoolOp):
            vs = [self.expression(x) for x in n.values]
            need(all(x['type'] == BOOL for x in vs), n, 'boolean connectives require booleans')
            return self.emit(n, 'and' if isinstance(n.op, ast.And) else 'or', BOOL, vs)
        if isinstance(n, ast.UnaryOp) and isinstance(n.op, (ast.Not, ast.USub)):
            v = self.expression(n.operand)
            boolean = isinstance(n.op, ast.Not)
            need(v['type'] == (BOOL if boolean else INT), n, 'unary operand has unsupported type')
            return self.emit(n, 'not' if boolean else 'neg', v['type'], [v])
        raise Gap(n, 'unsupported Python expression ' + type(n).__name__)

    def body(self, stmts):
        out = []
        for s in stmts:
            loc = self.src.loc(s)
            if isinstance(s, ast.Expr) and atom(s.value, str):
                continue
            if isinstance(s, ast.Return) and s.value:
                v = self.expression(s.value, self.fn['returns'])
                need(v['type'] == self.fn['returns'], s, 'return type differs from the declared domain')
                out.append(dict(kind='return', expr=v, loc=loc))
            elif isinstance(s, ast.Assert):
                test = self.expression(s.test)
                need(test['type'] == BOOL and (s.msg is None or isinstance(s.msg, ast.Constant)), s,
                     'assert requires a boolean condition and inert message')
                out.append(dict(kind='assert', expr=test, loc=loc))
            elif isinstance(s, ast.Raise):
                exc = s.exc
                if isinstance(exc, ast.Call):
                    need(not exc.keywords and all(isinstance(arg, ast.Constant) for arg in exc.args), exc,
                         'exception constructor requires inert positional arguments')
                    exc = exc.func
                need(s.cause is None and isinstance(exc, ast.Name) and exc.id in EXCEPTIONS and self.builtin(exc, exc.id),
                     s, 'raise requires a resolved builtin exception')
                out.append(dict(kind='raise', reason=exc.id, loc=loc))
            elif isinstance(s, ast.If):
                test = self.expression(s.test)
                need(test['type'] == BOOL, s.test, 'branch guard must be boolean')
                before = self.env.copy()
                branch = self.body(s.body)
                self.env = before.copy()
                otherwise = self.body(s.orelse)
                self.env = before
                out.append(dict(kind='if', expr=test, body=branch, otherwise=otherwise, loc=loc))
            elif isinstance(s, ast.Assign):
                target, v = self.assignment(s)
                out.append(dict(kind='assign', target=target, expr=v, loc=loc))
            elif isinstance(s, ast.Expr) and isinstance(s.value, ast.Call):
                out.append(dict(kind='expr', expr=self.expression(s.value), loc=loc))
            else:
                raise Gap(s, 'unsupported production statement or side effect: ' + type(s).__name__)
        return out

    def assignment(self, s, property_scope=False):
        need(len(s.targets) == 1 and isinstance(s.targets[0], ast.Name), s, 'writes must bind a fresh local variable')
        target = s.targets[0].id
        need(target not in self.env and target not in self.src.names and target not in BUILTINS, s, 'reassigned or shadowed local ' + target)
        n = s.value
        if property_scope and isinstance(n, ast.Call) and self.binding(n.func) == ('special', 'veryveri.v.snapshot'):
            need(plain_arg(n), n, 'snapshot requires one positional value')
            n = n.args[0]
        v = self.expression(n)
        self.env[target] = v['type']
        return target, v

    def steps(self, stmts):
        out = []
        for s in stmts:
            loc = self.src.loc(s)
            kind = 'unsupported'
            try:
                if isinstance(s, ast.Expr) and atom(s.value, str):
                    continue
                if isinstance(s, ast.Assign):
                    target, v = self.assignment(s, True)
                    snap = isinstance(s.value, ast.Call) and self.binding(s.value.func) == ('special', 'veryveri.v.snapshot')
                    out.append(dict(kind='snapshot' if snap else 'let', target=target, expr=v, loc=loc))
                    continue
                need(isinstance(s, ast.Expr) and isinstance(s.value, ast.Call), s, 'unsupported test statement or side effect')
                n = s.value
                marker = self.binding(n.func)
                need(marker in (('special', 'veryveri.v.ensure'), ('special', 'veryveri.v.require')), s, 'unresolved test marker or side effect')
                kind = marker[1].rsplit('.', 1)[1]
                need(plain_arg(n), n, 'test marker requires one positional value')
                v = self.expression(n.args[0])
                need(v['type'] == BOOL, n.args[0], 'test predicate must be boolean')
                out.append(dict(kind=kind, expr=v, loc=loc))
            except Gap as e:
                if kind in ('require', 'ensure'):
                    out.append(dict(kind=kind, expr=self.emit(e.node, 'unsupported', UNKNOWN, value=str(e)), loc=loc))
                else:
                    out.append(dict(kind='unsupported', reason=str(e), loc=self.src.loc(e.node)))
        return out


if __name__ == '__main__':
    program = Program(Path(sys.argv[1]).resolve()).doc
    if not program['properties'] and not program['diagnostics']:
        program['diagnostics'].append(dict(message='no source-bound native properties', loc=dict(
            file=program['entry'], line=1, column=1, endLine=1, endColumn=1)))
    json.dump(program, sys.stdout, separators=(',', ':'))
