"""Translate project sources to VeryVeri IR without importing project code."""
import ast
import io
import json
import re
import sys
import tokenize
from pathlib import PurePosixPath


UNKNOWN = {"kind": "Unknown"}
PRIMITIVES = {"int": "Int", "bool": "Bool", "float": "Float64", "str": "String",
              "typing.Never": "Never", "typing.NoReturn": "Never"}
CONTAINERS = {"list": "Seq", "typing.List": "Seq", "typing.Sequence": "Seq",
              "set": "Set", "typing.Set": "Set", "dict": "Map", "typing.Dict": "Map",
              "typing.Mapping": "Map", "typing.Optional": "Option", "typing.Union": "Union"}
BINARY = {ast.Add: "+", ast.Sub: "-", ast.Mult: "*", ast.Div: "/", ast.FloorDiv: "//", ast.Mod: "%"}
COMPARE = {ast.Eq: "==", ast.NotEq: "!=", ast.Lt: "<", ast.LtE: "<=", ast.Gt: ">", ast.GtE: ">="}
DEFS = (ast.FunctionDef, ast.AsyncFunctionDef)
# The exception executor matches these built-ins by name. User constructors and
# more specific class hierarchies can run arbitrary code or change dispatch.
EXCEPTIONS = {'Exception', 'BaseException', 'ValueError', 'RuntimeError', 'TypeError',
              'AssertionError', 'ZeroDivisionError', 'IndexError', 'KeyError', 'OverflowError'}


def spelling(node: ast.AST) -> str:
    """
    @contract
    verify: bounded_proved
    bounds: node.attributeDepth=0..2
    ensure not isinstance(node, ast.Name) or result == node.id
    ensure not isinstance(node, ast.Attribute) or not isinstance(node.value, ast.Name) or result == (node.value.id + "." + node.attr if node.value.id else "")
    """
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = spelling(node.value)
        if base:
            return base + "." + node.attr
    return ""


def scope_nodes(fn):
    pending = list(fn.body)
    while pending:
        node = pending.pop()
        yield node
        if not isinstance(node, DEFS + (ast.ClassDef, ast.Lambda)):
            pending.extend(ast.iter_child_nodes(node))


def docstring(body):
    if body and isinstance(body[0], ast.Expr):
        val = body[0].value
        if isinstance(val, ast.Constant) and isinstance(val.value, str):
            return val
    return None


def literal_body(src, doc):
    """Raw text with exact source offsets, including CRLF and indentation."""
    raw = ast.get_source_segment(src.text, doc)
    tokens = list(tokenize.generate_tokens(io.StringIO(raw).readline))
    strings = [t for t in tokens if t.type == tokenize.STRING]
    if len(strings) != 1 or strings[0].string != raw:
        return None
    prefix = re.match("(?i)[ur]*(\"\"\"|'''|\"|')", raw)
    if not prefix:
        return None
    return raw[prefix.end():-len(prefix[1])], prefix.end()


def expr(op, loc, args=(), **props):
    return dict(op=op, args=list(args), loc=loc, **props)


def utf16(text):
    return len(text.encode("utf-16-le", "surrogatepass")) // 2


class Source:
    def __init__(self, file, text):
        self.file = file
        self.text = text
        self.lines = re.split(r'\r\n|\r|\n', text)
        path = PurePosixPath(file).with_suffix("")
        self.module = ".".join((path.parent if path.name == "__init__" else path).parts)
        self.package = self.module if path.name == "__init__" else self.module.rpartition(".")[0]
        self.result = dict(version=1, file=file, functions=[], diagnostics=[], globals={})
        self.aliases = {}
        self.definitions = {}
        self.classes = {}
        self.bindings = set()
        self.rebound = set()
        self.comments = {}
        self.tree = None
        try:
            self.tree = ast.parse(text, filename=file)
            # The AST parser alone accepts invalid scopes and misplaced control flow.
            compile(self.tree, file, "exec", dont_inherit=True)
            for tok in tokenize.generate_tokens(io.StringIO(text, newline=None).readline):
                if tok.type == tokenize.COMMENT and re.match(r"#\s*@verify\s+assume\b", tok.string):
                    self.comments[tok.start[0]] = tok
        except (SyntaxError, ValueError, UnicodeError, RecursionError) as error:
            self.tree = None
            line = getattr(error, "lineno", None) or 1
            end = getattr(error, "end_lineno", None) or line
            start_col = max(0, (getattr(error, "offset", None) or 1) - 1)
            end_col = max(0, (getattr(error, "end_offset", None) or start_col + 2) - 1)
            if line == end:
                end_col = max(start_col + 1, end_col)
            self.diagnose(getattr(error, 'msg', str(error)), self.range(line, start_col, end, end_col))

    def range(self, line, col, end, end_col):
        line = min(len(self.lines), max(line, 1))
        end = min(len(self.lines), max(end, line))
        if line == end:
            end_col = max(col, end_col)
        return dict(file=self.file, line=line, column=utf16(self.lines[line-1][:col]) + 1,
                    endLine=end, endColumn=utf16(self.lines[end-1][:end_col]) + 1)

    def coordinates(self, node):
        # CPython records UTF-8 byte offsets, tokenize records code point offsets.
        def char(line, byte):
            return len(self.lines[line - 1].encode('utf8')[:byte].decode('utf8'))
        return (node.lineno, char(node.lineno, node.col_offset), node.end_lineno,
                char(node.end_lineno, node.end_col_offset))

    def loc(self, node):
        return self.range(*self.coordinates(node))

    def diagnose(self, message, loc):
        self.result['diagnostics'].append(dict(message=message, loc=loc))

    def expand(self, name):
        head, dot, tail = name.partition('.')
        if head in self.rebound:
            return ''
        if head in self.aliases:
            return self.aliases[head] + dot + tail
        if head in self.bindings:
            return (self.module + '.' if self.module else '') + name
        return name

    def bind(self, name):
        if name in self.bindings:
            self.rebound.add(name)
        self.bindings.add(name)

    def index(self):
        if self.tree is None:
            return
        for node in self.tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    head = alias.name.split('.')[0]
                    self.bind(alias.asname or head)
                    self.aliases[alias.asname or head] = alias.name if alias.asname else head
            elif isinstance(node, ast.ImportFrom):
                prefix = node.module or ''
                if node.level:
                    parts = self.package.split('.')
                    prefix = '.'.join(p for p in parts[:len(parts)-node.level+1] + [prefix] if p)
                for alias in node.names:
                    self.bind(alias.asname or alias.name)
                    self.aliases[alias.asname or alias.name] = '.'.join(filter(None, (prefix, alias.name)))
            elif isinstance(node, DEFS + (ast.ClassDef,)):
                self.bind(node.name)
                if isinstance(node, DEFS):
                    self.definitions[node.name] = node
                else:
                    self.classes[node.name] = node
                    for method in node.body:
                        if isinstance(method, DEFS):
                            self.definitions[node.name + '.' + method.name] = method
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                for target in node.targets if isinstance(node, ast.Assign) else [node.target]:
                    if isinstance(target, ast.Name):
                        self.bind(target.id)


class Project:
    def __init__(self, sources):
        self.functions = {}
        self.records = {}
        for src in sources:
            src.index()
            for name, fn in src.definitions.items():
                if name.partition('.')[0] not in src.rebound:
                    self.functions[src.expand(name)] = (src, name, fn)
            for name, cls in src.classes.items():
                if (name in src.rebound or cls.bases or cls.keywords or len(cls.decorator_list) != 1
                        or any(isinstance(s, DEFS) and (s.name.startswith('__') or s.decorator_list) for s in cls.body)):
                    continue
                for dec in cls.decorator_list:
                    target = dec.func if isinstance(dec, ast.Call) else dec
                    if src.expand(spelling(target)) == 'dataclasses.dataclass':
                        frozen = isinstance(dec, ast.Call) and any(k.arg == 'frozen' and
                            isinstance(k.value, ast.Constant) and k.value.value is True for k in dec.keywords)
                        self.records[src.expand(name)] = (src, cls, frozen)

    def type(self, src, node, seen=frozenset()):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            try:
                node = ast.parse(node.value, mode='eval').body
            except (SyntaxError, ValueError):
                return UNKNOWN
        name = src.expand(spelling(node))
        if name == 'ast.AST':
            return dict(kind='PythonAST')
        if name in PRIMITIVES:
            return dict(kind=PRIMITIVES[name])
        if name in self.records and name not in seen:
            origin, cls, frozen = self.records[name]
            fields = {s.target.id: self.type(origin, s.annotation, seen | {name}) for s in cls.body
                      if isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name)}
            return dict(kind='Record', fields=fields, mutable=not frozen)
        if isinstance(node, ast.Subscript):
            name = src.expand(spelling(node.value))
            args = node.slice.elts if isinstance(node.slice, ast.Tuple) else [node.slice]
            if name == 'typing.Literal':
                try:
                    values = [ast.literal_eval(arg) for arg in args]
                except (ValueError, TypeError):
                    return UNKNOWN
                if all(type(v) in (str, int, bool) and (type(v) != int or abs(v) < 2**53) for v in values):
                    return dict(kind='Literal', values=values)
            if name in CONTAINERS:
                value = self.union_type(src, CONTAINERS[name], args, seen)
                if value['kind'] == 'Seq':
                    value['pythonList'] = name in ('list','typing.List')
                return value
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
            return self.union_type(src, 'Union', [node.left, node.right], seen)
        return UNKNOWN if not name or name == 'typing.Any' else dict(kind='Opaque')

    def union_type(self, src, kind, args, seen):
        if kind == 'Union':
            items = [n for n in args if not (isinstance(n, ast.Constant) and n.value is None)]
            if len(items) < len(args):
                inner = [self.type(src, n, seen) for n in items]
                return dict(kind='Option', items=inner if len(inner) == 1 else [dict(kind='Union', items=inner)])
        return dict(kind=kind, items=[self.type(src, node, seen) for node in args])


class Lowerer:
    def __init__(self, project, src, name='', fn=None):
        self.project = project
        self.src = src
        self.name = name
        self.fn = fn
        self.contract = False
        self.types = {}
        self.locals = set()
        self.globals = set()
        self.effects = set()
        self.callees = set()
        self.synthetic = []
        self.generator = False
        if fn:
            self.params = [dict(name=p.arg, type=project.type(src, p.annotation)) for p in
                           fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs]
            owner = name.rpartition('.')[0]
            record = project.records.get(src.expand(owner)) if owner else None
            self.receiver = None
            if record and self.params and not fn.decorator_list:
                self.receiver = self.params[0]['name']
                self.params[0]['type'] = project.type(src, ast.Name(id=owner))
            self.types.update({p['name']: p['type'] for p in self.params})
            self.locals.update(self.types)
            for item in scope_nodes(fn):
                if isinstance(item, (ast.Yield, ast.YieldFrom)):
                    self.generator = True
                if isinstance(item, DEFS + (ast.ClassDef,)):
                    self.locals.add(item.name)
                if isinstance(item, ast.ExceptHandler) and item.name:
                    self.locals.add(item.name)
                if isinstance(item, ast.Name) and isinstance(item.ctx, (ast.Store, ast.Del)):
                    self.locals.add(item.id)
                if isinstance(item, ast.Global):
                    self.globals.update(item.names)
                if isinstance(item, (ast.Import, ast.ImportFrom)):
                    self.locals.update(a.asname or a.name.split('.')[0] for a in item.names)
            self.locals.difference_update(self.globals)

    def resolve(self, node):
        raw = spelling(node)
        head = raw.partition('.')[0]
        if head in self.locals or (head not in self.src.bindings and head not in self.src.aliases):
            return ''
        return self.src.expand(raw)

    def exception(self, node):
        name = spelling(node)
        target = self.resolve(node)
        if target.startswith('builtins.'):
            return target[9:] if target[9:] in EXCEPTIONS else None
        if not target and name not in self.locals and name not in self.src.bindings and name in EXCEPTIONS:
            return name
        return None

    def unsupported(self, node, message, stmt=False):
        loc = self.src.loc(node)
        self.src.diagnose(message, loc)
        self.effects.add('unknown')
        if stmt:
            return dict(kind='unsupported', loc=loc, reason=message)
        return expr('unsupported', loc, value=message)

    def expression(self, node):
        loc = self.src.loc(node)
        if isinstance(node, ast.Constant):
            value = node.value
            if value is None:
                return expr('null', loc)
            if type(value) == bool:
                return expr('bool', loc, value=value)
            if type(value) == int:
                try:
                    return expr('int', loc, value=str(value))
                except ValueError:
                    return self.unsupported(node, 'integer literal exceeds decimal conversion limit')
            if type(value) == float:
                return expr('float', loc, value=repr(value), type=dict(kind='Float64'))
            if type(value) == str:
                return expr('str', loc, value=value)
        if isinstance(node, ast.List):
            return expr('sequence', loc, [self.expression(v) for v in node.elts], type=dict(kind='Seq', items=[], pythonList=True))
        if isinstance(node, ast.Subscript):
            return expr('index', loc, [self.expression(node.value), self.expression(node.slice)], value='python')
        if isinstance(node, ast.Await):
            operand = self.expression(node.value)
            if operand['op'] == 'call':
                return dict(operand, awaited=True)
            return self.unsupported(node, 'await requires a directly resolved coroutine')
        if isinstance(node, ast.JoinedStr):
            if any(isinstance(v, ast.FormattedValue) and (v.conversion != -1 or v.format_spec) for v in node.values):
                return self.unsupported(node, 'unsupported formatted string conversion')
            return expr('template', loc, [self.expression(v.value if isinstance(v, ast.FormattedValue) else v) for v in node.values])
        if isinstance(node, ast.Name):
            if not self.contract and node.id not in self.locals and node.id in self.src.bindings:
                self.effects.add('global_state')
            return expr('var', loc, value=node.id)
        if isinstance(node, ast.Attribute):
            return expr('field', loc, [self.expression(node.value)], value=node.attr)
        if isinstance(node, ast.BinOp) and type(node.op) in BINARY:
            return expr(BINARY[type(node.op)], loc, [self.expression(node.left), self.expression(node.right)])
        if isinstance(node, ast.UnaryOp):
            if isinstance(node.op, (ast.Not, ast.USub)):
                return expr('not' if isinstance(node.op, ast.Not) else 'neg', loc, [self.expression(node.operand)])
        if isinstance(node, ast.BoolOp):
            op = 'and' if isinstance(node.op, ast.And) else 'or'
            first, *rest = node.values
            result = self.expression(first)
            for val in rest:
                result = expr(op, loc, [result, self.expression(val)])
            return result
        if isinstance(node, ast.Compare):
            # Desugaring a chained comparison must not repeat an effectful operand.
            if any(not isinstance(n, (ast.Constant, ast.Name, ast.Attribute)) for n in node.comparators[:-1]):
                return self.unsupported(node, 'complex intermediate operand of chained comparison')
            left = node.left
            result = None
            for op, right in zip(node.ops, node.comparators):
                operator = COMPARE.get(type(op))
                if isinstance(op, (ast.Is, ast.IsNot)) and isinstance(right, ast.Constant) and right.value is None:
                    operator = '==' if isinstance(op, ast.Is) else '!='
                if not operator:
                    return self.unsupported(node, 'unsupported comparison ' + type(op).__name__)
                pair = expr(operator, loc, [self.expression(left), self.expression(right)])
                result = expr('and', loc, [result, pair]) if result else pair
                left = right
            return result
        if isinstance(node, ast.IfExp):
            return expr('ite', loc, [self.expression(n) for n in (node.test, node.body, node.orelse)])
        if isinstance(node, ast.Call):
            return self.call(node, loc)
        return self.unsupported(node, 'unsupported Python expression ' + type(node).__name__)

    def call(self, node, loc):
        target = self.resolve(node.func)
        raw = spelling(node.func)
        builtin = lambda name: name not in self.locals and name not in self.src.bindings
        if not node.keywords and builtin(raw):
            if raw == 'len' and len(node.args) == 1:
                return expr('len', loc, [self.expression(node.args[0])])
            if raw == 'isinstance' and len(node.args) == 2 and self.resolve(node.args[1]) in ('ast.Name','ast.Attribute'):
                return expr('astIs',loc,[self.expression(node.args[0])],value=self.resolve(node.args[1]).split('.')[1])
            if raw == 'isinstance' and len(node.args) == 2 and isinstance(node.args[1], ast.Name):
                tag = node.args[1].id
                if tag in ('bool', 'int', 'str', 'float', 'list') and builtin(tag):
                    return expr('pyIs', loc, [self.expression(node.args[0])], value=tag)
        if self.contract and raw == 'old' and len(node.args) == 1 and not node.keywords:
            return expr('old', loc, [self.expression(node.args[0])])
        if target == 'dataclasses.replace' and len(node.args) == 1:
            record = self.infer(node.args[0])
            if record['kind'] == 'Record' and all(k.arg in record['fields'] for k in node.keywords):
                args = [self.expression(node.args[0])] + [self.field(k.arg, k.value) for k in node.keywords]
                return expr('update', loc, args)
            return self.unsupported(node, 'dataclass update needs a known record and named fields')
        if target in self.project.records:
            origin, cls, _ = self.project.records[target]
            fields = [s.target.id for s in cls.body if isinstance(s, ast.AnnAssign) and isinstance(s.target, ast.Name)]
            names = fields[:len(node.args)] + [k.arg for k in node.keywords]
            if (len(node.args) <= len(fields) and len(names) == len(set(names)) and set(names) == set(fields)
                    and not cls.bases and not any(isinstance(s, DEFS) for s in cls.body)):
                args = [self.field(n, v) for n, v in zip(names, node.args + [k.value for k in node.keywords])]
                return expr('record', loc, args)
            return self.unsupported(node, 'unsupported dataclass constructor')
        receiver = None
        if (getattr(self, 'receiver', None) and isinstance(node.func, ast.Attribute) and
                isinstance(node.func.value, ast.Name) and node.func.value.id == self.receiver):
            candidate = self.src.expand(self.name.rpartition('.')[0] + '.' + node.func.attr)
            if candidate in self.project.functions and not self.project.functions[candidate][2].decorator_list:
                target, receiver = candidate, node.func.value
        if not raw or (node.keywords and target not in self.project.functions) or any(isinstance(a, ast.Starred) for a in node.args):
            return self.unsupported(node, 'dynamic call target or unsupported argument binding')
        if target in self.project.functions:
            origin, name, declaration = self.project.functions[target]
            params = declaration.args
            positional = params.posonlyargs + params.args
            names = [p.arg for p in positional + params.kwonlyargs]
            inputs = ([receiver] if receiver else []) + node.args
            supplied = [p.arg for p in positional[:len(inputs)]] + [k.arg for k in node.keywords]
            if (len(inputs) > len(positional) or len(set(supplied)) != len(supplied) or
                    any(k.arg not in names or k.arg in [p.arg for p in params.posonlyargs] for k in node.keywords)):
                return self.unsupported(node, 'unsupported positional or keyword arguments')
            args = [self.expression(a) for a in inputs] + [self.expression(k.value) for k in node.keywords]

            raw = origin.file + '::' + name
            self.callees.add(raw)
            return expr('call', loc, args, value=raw, argNames=supplied)
        elif not self.contract:
            self.effects.add('foreign')
        return expr('call', loc, [self.expression(a) for a in node.args], value=raw)

    def field(self, name, node):
        return expr('fieldInit', self.src.loc(node), [self.expression(node)], value=name)

    def infer(self, node):
        if isinstance(node, ast.Name):
            return self.types.get(node.id, UNKNOWN)
        if isinstance(node, ast.Constant):
            return dict(kind=PRIMITIVES.get(type(node.value).__name__, 'Unknown'))
        if isinstance(node, ast.Attribute):
            return self.infer(node.value).get('fields', {}).get(node.attr, UNKNOWN)
        if isinstance(node, (ast.Compare, ast.UnaryOp)):
            if isinstance(node, ast.Compare) or isinstance(node.op, ast.Not):
                return dict(kind='Bool')
            return self.infer(node.operand)
        if isinstance(node, ast.BinOp) and type(node.op) in BINARY:
            left, right = self.infer(node.left), self.infer(node.right)
            if left == right and left['kind'] in ('Int', 'Float64'):
                return dict(kind='Float64') if isinstance(node.op, ast.Div) else left
        if isinstance(node, ast.Call):
            target = self.resolve(node.func)
            if target in self.project.functions:
                origin, _, fn = self.project.functions[target]
                return self.project.type(origin, fn.returns)
            if target in self.project.records:
                return self.project.type(self.src, node.func)
        return UNKNOWN

    def predicate(self, text, line, col, rename=None):
        try:
            tree = ast.parse(text, mode='eval').body
        except (SyntaxError, ValueError) as error:
            start = max(0, (getattr(error, 'offset', None) or len(text)) - 1)
            end = max(start + 1, (getattr(error, 'end_offset', None) or start + 2) - 1)
            loc = self.src.range(line, col + start, line, col + min(len(text), end))
            reason = 'invalid contract expression: ' + getattr(error, 'msg', str(error))
            self.src.diagnose(reason, loc)
            return expr('unsupported', loc, value=reason), None
        byte_offset = len(self.src.lines[line-1][:col].encode('utf8'))
        for node in ast.walk(tree):
            if hasattr(node, 'lineno'):
                node.lineno += line - 1
                node.end_lineno += line - 1
                node.col_offset += byte_offset
                node.end_col_offset += byte_offset
            if rename and isinstance(node, ast.Name) and node.id == rename:
                node.id = 'result'
        self.contract = True
        try:
            return self.expression(tree), tree
        finally:
            self.contract = False

    def contracts(self, result, doc):
        if doc is None or '@contract' not in doc.value:
            return
        literal = literal_body(self.src, doc)
        if literal is None:
            self.src.diagnose('contract requires a single source string literal', self.src.loc(doc))
            return
        body, prefix = literal
        line, col, _, _ = self.src.coordinates(doc)
        col += prefix
        active = False
        for offset, row in enumerate(re.split(r'\r\n|\n|\r', body)):
            base = (col if offset == 0 else 0) + len(row) - len(row.lstrip())
            text = row.strip()
            if re.match(r'^@contract\b', text):
                active = True
                continue
            if not active or not text:
                continue
            number = line + offset
            loc = self.src.range(number, base, number, base + len(text))
            clause = re.fullmatch(r'(require|ensure)\s+(.+)', text)
            if clause:
                kind, predicate = clause.groups()
                suffix = re.search(r'\s+else\s+reject$' if kind == 'require' else r'\s+on\s+reject$', predicate)
                if suffix:
                    predicate = predicate[:suffix.start()]
                value, _ = self.predicate(predicate, number, base + clause.start(2))
                result['clauses'].append(dict(kind=kind, text=text, loc=loc, reject=bool(suffix), expr=value))
                continue
            self.directive(result, text, loc)

    def directive(self, result, text, loc):
        match = re.fullmatch(r'(verify|max_downgrade|bounds|modifies|raises|reason|trust_reason)\s*(?::\s*|\s+)(.+)', text)
        if not match:
            self.src.diagnose('unrecognized contract line: ' + text, loc)
            return
        key, value = match.groups()
        if key == 'verify':
            intent = re.fullmatch(r'(unsafe_)?(proved|bounded_proved|runtime_checked)', value)
            if intent and not (intent[1] and intent[2] == 'runtime_checked'):
                result.update(intent=intent[2], unsafe=bool(intent[1]))
                return
        elif key == 'max_downgrade' and re.fullmatch(r'\d{1,16}', value) and int(value) < 2**53:
            result['budget'] = int(value)
            return
        elif key == 'bounds':
            for entry in value.split(','):
                bound = re.fullmatch(r'\s*([\w.]+)\s*[:=]\s*(-?\d{1,16})\s*\.\.\s*(-?\d{1,16})\s*', entry)
                if bound and -(2**53) < int(bound[2]) <= int(bound[3]) < 2**53:
                    result.setdefault('bounds', {})[bound[1]] = [int(bound[2]), int(bound[3])]
                else:
                    self.src.diagnose('invalid integer bound: ' + entry, loc)
            return
        elif key in ('modifies', 'raises', 'reason', 'trust_reason'):
            result['trustReason' if key in ('reason', 'trust_reason') else key] = value
            return
        self.src.diagnose('invalid contract directive: ' + text, loc)

    def assumption(self, node, target, kind, tok):
        """Bind one trailing comment to its immediately preceding assignment call."""
        call = node.value
        parts = re.fullmatch(r'#\s*@verify\s+assume\s*:\s*(.+)', tok.string)
        if not parts or not isinstance(target, ast.Name) or not isinstance(call, ast.Call):
            return self.unsupported(node, 'call assumption requires a simple assigned call')
        if not spelling(call.func) or call.keywords or any(isinstance(v, ast.Starred) for v in call.args):
            return self.unsupported(call, 'unsupported call binding for assumption')
        if self.resolve(call.func) in self.project.functions:
            return self.unsupported(call, 'call assumption requires an opaque target')
        # Split metadata after the predicate, respecting strings and bracketed expressions.
        payload = parts[1]
        try:
            separators = [t.start[1] for t in tokenize.generate_tokens(io.StringIO(payload).readline)
                          if t.type == tokenize.OP and t.string == ';']
        except (tokenize.TokenError, IndentationError):
            return self.unsupported(call, 'invalid call assumption')
        end = separators[0] if separators else len(payload)
        predicate = payload[:end].rstrip()
        metadata = [payload[i+1:j].strip() for i, j in zip(separators, separators[1:] + [len(payload)])]
        line, col = tok.start
        col += parts.start(1)
        loc = self.src.loc(call)
        scope = self.src.range(*self.src.coordinates(call)[:2], *tok.end)
        clause_loc = self.src.range(line, col, line, col + len(predicate))
        clause, tree = self.predicate(predicate, line, col, target.id)
        name = f"{self.name}@{loc['line']}:{loc['column']}"
        symbol = self.src.file + '::' + name
        params = []
        args = []
        names = set()
        for i, operand in enumerate(call.args):
            param = operand.id if isinstance(operand, ast.Name) else ''
            if not param or param in names or param == 'result':
                param = '_arg' + str(i)
                while param in names or param in self.locals:
                    param += '_'
            params.append(dict(name=param, type=self.infer(operand)))
            names.add(param)
            args.append(self.expression(operand))
        if tree:
            for part in ast.walk(tree):
                if isinstance(part, ast.Name) and part.id in self.locals and part.id not in names | {'result'}:
                    params.append(dict(name=part.id, type=self.types.get(part.id, UNKNOWN)))
                    args.append(expr('var', self.src.loc(part), value=part.id))
                    names.add(part.id)
            if kind == UNKNOWN and isinstance(tree, ast.Compare):
                operands = [tree.left] + tree.comparators
                for a, b in zip(operands, operands[1:]):
                    if isinstance(a, ast.Name) and a.id == 'result':
                        kind = self.infer(b)
                    elif isinstance(b, ast.Name) and b.id == 'result':
                        kind = self.infer(a)
        ensure = dict(kind='ensure', text='ensure ' + (ast.unparse(tree) if tree else predicate),
                      loc=clause_loc, expr=clause, reject=False)
        synthetic = dict(name=name, symbol=symbol, language='python', loc=scope, params=params,
                         returns=kind, body=[], clauses=[ensure], intent='proved', unsafe=True, effect='foreign')
        for entry in metadata:
            if entry == 'pure':
                synthetic['modifies'] = 'none'
            elif re.match(r'^(reason|modifies|raises)\b', entry):
                self.directive(synthetic, entry, scope)
            elif entry:
                return self.unsupported(call, 'unsupported call assumption directive: ' + entry)
        self.callees.add(symbol)
        self.synthetic.append(synthetic)
        return expr('call', loc, args, value=symbol)

    def statements(self, nodes):
        return [self.statement(node) for node in nodes]

    def statement(self, node):
        loc = self.src.loc(node)
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            if isinstance(node, ast.Assign) and len(node.targets) != 1:
                return self.unsupported(node, 'multiple assignment targets', stmt=True)
            target = node.targets[0] if isinstance(node, ast.Assign) else node.target
            name = spelling(target)
            if not name:
                return self.unsupported(node, 'unsupported assignment target', stmt=True)
            if node.value is None:
                return dict(kind='pass', loc=loc)
            annotation = self.project.type(self.src, node.annotation) if isinstance(node, ast.AnnAssign) else UNKNOWN
            kind = annotation if annotation != UNKNOWN else self.infer(node.value)
            comment = self.src.comments.get(node.end_lineno)
            if comment:
                between = self.src.lines[node.end_lineno - 1][self.src.coordinates(node)[3]:comment.start[1]]
                if between.strip() not in ('', ';'):
                    comment = None
            if comment and not isinstance(node, ast.AugAssign):
                value = self.assumption(node, target, annotation if annotation != UNKNOWN else self.types.get(name, UNKNOWN), comment)
                if self.synthetic and self.synthetic[-1]['symbol'] == value.get('value'):
                    kind = self.synthetic[-1]['returns']
            else:
                value = self.expression(node.value)
            if isinstance(node, ast.AugAssign):
                if type(node.op) not in BINARY:
                    return self.unsupported(node, 'unsupported augmented assignment', stmt=True)
                value = expr(BINARY[type(node.op)], loc, [self.expression(target), value])
            if name.split('.')[0] in self.globals:
                self.effects.add('global_state')
            elif '.' in name:
                self.effects.add('input_mutation' if name.split('.')[0] in self.locals else 'global_state')
            else:
                self.effects.add('local_mutation')
            self.types[name] = kind
            return dict(kind='assign', loc=loc, target=name, expr=value)
        if isinstance(node, ast.Return):
            value = self.expression(node.value) if node.value is not None else expr('null', loc)
            return dict(kind='return', expr=value, loc=loc)
        if isinstance(node, ast.Assert):
            if node.msg and not isinstance(node.msg, ast.Constant):
                return self.unsupported(node, 'dynamic assertion message', stmt=True)
            return dict(kind='assert', expr=self.expression(node.test), loc=loc)
        if isinstance(node, ast.If):
            condition = self.expression(node.test)
            entry = self.types.copy()
            yes = self.statements(node.body)
            yes_types = self.types
            self.types = entry
            no = self.statements(node.orelse)
            self.types = {name: typ for name, typ in yes_types.items() if self.types.get(name) == typ}
            return dict(kind='if', loc=loc, expr=condition, body=yes, otherwise=no)
        if isinstance(node, ast.Try):
            handlers = []
            # Exceptions may arise between any two assignments. Keep only types
            # known before the try and never rebound in its suite or handlers.
            stable = self.types.copy()
            for part in ast.walk(node):
                if isinstance(part, ast.Name) and isinstance(part.ctx, (ast.Store, ast.Del)):
                    stable.pop(part.id, None)
            body = self.statements(node.body)
            otherwise = self.statements(node.orelse)
            for handler in node.handlers:
                caught = self.exception(handler.type) if handler.type else '*'
                if handler.name or not caught:
                    return self.unsupported(handler, 'unsupported exception binding or class', stmt=True)
                self.types = stable.copy()
                handlers.append(dict(type=caught, body=self.statements(handler.body)))
            self.types = stable
            return dict(kind='try', loc=loc, body=body, handlers=handlers,
                        otherwise=otherwise, final=self.statements(node.finalbody))
        if isinstance(node, (ast.Break, ast.Continue)):
            return dict(kind='break' if isinstance(node, ast.Break) else 'continue', loc=loc)
        if isinstance(node, ast.For) and isinstance(node.target, ast.Name) and not node.orelse:
            return dict(kind='each', loc=loc, target=node.target.id, expr=self.expression(node.iter), body=self.statements(node.body))
        if isinstance(node, ast.Raise):
            cls = node.exc.func if isinstance(node.exc, ast.Call) else node.exc
            reason = self.exception(cls)
            if not reason or node.cause or (isinstance(node.exc, ast.Call) and
                    (node.exc.keywords or any(not isinstance(a, ast.Constant) for a in node.exc.args))):
                return self.unsupported(node, 'unsupported exception construction or chaining', stmt=True)
            return dict(kind='raise', reason=reason, loc=loc)
        if isinstance(node, ast.Expr):
            return dict(kind='expr', loc=loc, expr=self.expression(node.value))
        if isinstance(node, (ast.Global, ast.Pass)):
            return dict(kind='pass', loc=loc)
        return self.unsupported(node, 'unsupported Python statement ' + type(node).__name__, stmt=True)

    def function(self):
        node = self.fn
        doc = docstring(node.body)
        result = dict(name=self.name, symbol=self.src.file + '::' + self.name, language='python',
                      params=self.params, returns=self.project.type(self.src, node.returns),
                      clauses=[], loc=self.src.loc(node), globals=sorted(self.globals))
        if isinstance(node, ast.AsyncFunctionDef):
            result['async'] = True
        if self.receiver:
            result['receiver'] = self.receiver
            result['assumptions'] = ['Receiver has the declared dataclass implementation and fields']
        positional = node.args.posonlyargs + node.args.args
        defaults = list(zip(positional[len(positional)-len(node.args.defaults):], node.args.defaults))
        defaults += [(p, v) for p, v in zip(node.args.kwonlyargs, node.args.kw_defaults) if v is not None]
        result['defaults'] = {p.arg: self.expression(v) for p, v in defaults if isinstance(v, ast.Constant)}
        self.contracts(result, doc)
        result['body'] = self.statements(node.body[1:] if doc else node.body)
        if (self.generator or node.args.vararg or node.args.kwarg or
                any(spelling(d) != 'staticmethod' for d in node.decorator_list)):
            result['body'].insert(0, self.unsupported(node, 'unsupported Python signature or decorator', stmt=True))
        result['effect'] = strongest(self.effects)
        return result


def strongest(effects):
    return next((e for e in ('unknown', 'global_state', 'input_mutation', 'foreign', 'local_mutation') if e in effects), 'pure')


def module_effect(node, src):
    """Keep effects outside operation bodies visible to module verification."""
    if isinstance(node, (ast.Import, ast.ImportFrom, ast.Pass)):
        return False
    if isinstance(node, DEFS):
        defaults = node.args.defaults + [d for d in node.args.kw_defaults if d is not None]
        return bool(node.decorator_list or any(not isinstance(d, ast.Constant) for d in defaults))
    if isinstance(node, ast.ClassDef):
        for decorator in node.decorator_list:
            func = decorator.func if isinstance(decorator, ast.Call) else decorator
            if src.expand(spelling(func)) != 'dataclasses.dataclass':
                return True
            if isinstance(decorator, ast.Call) and (decorator.args or any(not isinstance(k.value, ast.Constant) for k in decorator.keywords)):
                return True
        return bool(node.bases or node.keywords or any(module_effect(s, src) for s in node.body))
    if isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant):
        return False
    if isinstance(node, (ast.AnnAssign, ast.Assign)):
        targets = [node.target] if isinstance(node, ast.AnnAssign) else node.targets
        if not all(isinstance(target, ast.Name) for target in targets):
            return True
        if node.value is None:
            return False
        try:
            ast.literal_eval(node.value)
            return False
        except (ValueError, TypeError, RecursionError):
            return True
    return True


def extract(inputs):
    sources = [Source(file, text) for file, text in inputs.items()]
    project = Project(sources)
    functions = {}
    calls = {}
    for src in sources:
        if src.tree is None:
            continue
        doc = docstring(src.tree.body)
        if doc and '@module' in doc.value:
            literal = literal_body(src, doc)
            if literal is None:
                src.diagnose('module specification requires a single source string literal', src.loc(doc))
            else:
                src.result['moduleSpec'] = literal[0]
        module = Lowerer(project, src)
        for node in src.tree.body:
            if 'moduleSpec' in src.result and module_effect(node, src):
                src.diagnose('Unbound executable statement at module scope', src.loc(node))
            if isinstance(node, (ast.AnnAssign, ast.Assign)) and node.value is not None:
                targets = [node.target] if isinstance(node, ast.AnnAssign) else node.targets
                for target in targets:
                    if isinstance(target, ast.Name):
                        src.result['globals'][target.id] = module.expression(node.value)
        for name, node in src.definitions.items():
            lower = Lowerer(project, src, name, node)
            try:
                fn = lower.function()
            except RecursionError:
                src.diagnose('Python syntax exceeds the extraction depth limit', src.loc(node))
                continue
            calls[fn['symbol']] = lower.callees
            for item in [fn] + lower.synthetic:
                src.result['functions'].append(item)
                functions[item['symbol']] = item
    changed = True
    while changed:
        changed = False
        for symbol, callees in calls.items():
            fn = functions[symbol]
            effect = strongest({fn['effect']} | {functions.get(c, {}).get('effect', 'unknown') for c in callees})
            if effect != fn['effect']:
                changed = True
                fn['effect'] = effect
    return [s.result for s in sources]


if __name__ == '__main__':
    json.dump(extract(json.load(sys.stdin)), sys.stdout, separators=(',', ':'))
