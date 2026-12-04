'''Early-exit searches as `vv.any`.

A `for` loop that leaves early on a condition and carries no state is a search:
`vv.any` is true as soon as one element satisfies the exit test and false on an
empty sequence, and it is total, so it needs no loop invariant.  Whatever the
source does on the exit path belongs to the path that takes it, so the loop is
rewritten to `if any(<test> for x in xs): <exit>` and the code after the loop is
the else edge.  Every other loop shape stays a located gap that names why it is
not a search; nothing is approximated.
'''

from __future__ import annotations

import ast
import copy

from . import ir
from .sequences import _value


def _exits(node):
    found = []
    for statement in node.body:
        for inner in ast.walk(statement):
            if isinstance(inner, (ast.Return, ast.Break)):
                found.append(inner)
    return found


def _writes(statements):
    names = []
    for statement in statements:
        for inner in ast.walk(statement):
            if isinstance(inner, ast.Assign):
                targets = inner.targets
            elif isinstance(inner, (ast.AugAssign, ast.AnnAssign)):
                targets = [inner.target]
            else:
                continue
            for target in targets:
                label = target.id if isinstance(target, ast.Name) else ast.unparse(target)
                names.append((label, target))
    return names


def _blocked(reason, site):
    return ('blocked', reason, site)


def classify(node):
    '''Classify a `for` statement: ('none',), ('search', exit_if) or ('blocked', reason, site).

    `none` means the loop has no early exit, so the fold analysis owns it.  The
    write-set analysis is syntactic and per path: writes on the exit path belong
    to that path, writes on a path that continues make the loop not a search.
    '''
    exits = _exits(node)
    if not exits:
        return ('none',)
    if node.orelse:
        return _blocked('a for/else clause', node.orelse[0])
    if not isinstance(node.target, ast.Name):
        return _blocked('the loop target is not a single name', node.target)
    for leaving in exits:
        if isinstance(leaving, ast.Break):
            return _blocked(
                'a break leaves the loop without returning, so the exit path continues after the loop with state a search does not expose',
                leaving,
            )
    exit_ifs = [
        s
        for s in node.body
        if isinstance(s, ast.If) and any(isinstance(n, ast.Return) for n in ast.walk(s))
    ]
    if len(exit_ifs) != 1:
        return _blocked('the return is not guarded by exactly one exit test', exits[0])
    exit_if = exit_ifs[0]
    continuing = [s for s in node.body if s is not exit_if]
    writes = _writes(continuing) + _writes(exit_if.orelse)
    if writes:
        return _blocked(f'the continuing path writes {writes[0][0]!r}', writes[0][1])
    for statement in continuing + exit_if.orelse:
        if isinstance(statement, ast.Pass):
            continue
        kind = type(statement).__name__.lower()
        return _blocked(
            f'the continuing path does something besides the exit test (a {kind} statement)',
            statement,
        )
    then = exit_if.body
    if not isinstance(then[-1], ast.Return) or then[-1].value is None:
        return _blocked('the exit path does not end in a return of a value', then[-1])
    for statement in then[:-1]:
        plain = (
            isinstance(statement, ast.Assign)
            and len(statement.targets) == 1
            and isinstance(statement.targets[0], ast.Name)
        )
        if not plain:
            kind = type(statement).__name__.lower()
            return _blocked(
                f'the exit path has a {kind} statement other than a write to a plain local',
                statement,
            )
    binder = node.target.id
    for statement in then:
        for inner in ast.walk(statement):
            if isinstance(inner, ast.Name) and inner.id == binder:
                return _blocked(
                    f'the exit path reads the loop variable {binder!r}, which a search does not expose',
                    inner,
                )
    for inner in ast.walk(exit_if.test):
        if isinstance(inner, (ast.NamedExpr, ast.Await, ast.Yield, ast.YieldFrom)):
            return _blocked('the exit test has a side effect', inner)
    return ('search', exit_if)


def _at(new, source):
    return ast.copy_location(new, source)


def search_if(node, exit_if):
    '''`for x in xs: if P(x): <exit>` as `if any(P(x) for x in xs): <exit>`.'''
    binder = _at(ast.Name(id=node.target.id, ctx=ast.Store()), node.target)
    comprehension = ast.comprehension(target=binder, iter=node.iter, ifs=[], is_async=0)
    generator = _at(ast.GeneratorExp(elt=exit_if.test, generators=[comprehension]), node)
    name = _at(ast.Name(id='any', ctx=ast.Load()), node)
    call = _at(ast.Call(func=name, args=[generator], keywords=[]), node)
    return _at(ast.If(test=call, body=exit_if.body, orelse=[]), node)


def rewrite_search_loops(body):
    rewritten = []
    for statement in body:
        if isinstance(statement, ast.For):
            verdict = classify(statement)
            if verdict[0] == 'search':
                rewritten.append(search_if(statement, verdict[1]))
                continue
        rewritten.append(statement)
    return rewritten


def _pure(node):
    impure = (
        ast.Call, ast.Lambda, ast.NamedExpr, ast.Await, ast.Yield, ast.YieldFrom,
        ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp,
    )
    return not any(isinstance(inner, impure) for inner in ast.walk(node))


def _inert(statement):
    if isinstance(statement, ast.Pass):
        return True
    return (
        isinstance(statement, ast.Expr)
        and isinstance(statement.value, ast.Constant)
        and isinstance(statement.value.value, str)
    )


class _Substitute(ast.NodeTransformer):
    def __init__(self, name, value):
        self.name = name
        self.value = value

    def visit_Name(self, node):
        if node.id == self.name and isinstance(node.ctx, ast.Load):
            return copy.deepcopy(self.value)
        return node


def inline_local_writes(statements):
    '''Fold leading pure writes to plain locals into what follows.

    On a path that ends in a return, a local written before the return is dead
    afterwards, so `code = 7; return code` is `return 7`.  Nothing is inlined
    when a later statement rewrites the name or anything its value reads.
    '''
    statements = [s for s in statements if not _inert(s)]
    while len(statements) >= 2:
        first = statements[0]
        plain = (
            isinstance(first, ast.Assign)
            and len(first.targets) == 1
            and isinstance(first.targets[0], ast.Name)
            and _pure(first.value)
        )
        if not plain:
            break
        name = first.targets[0].id
        rest = statements[1:]
        watched = {name} | {n.id for n in ast.walk(first.value) if isinstance(n, ast.Name)}
        rewritten = any(
            isinstance(n, ast.Name) and n.id in watched and not isinstance(n.ctx, ast.Load)
            for s in rest
            for n in ast.walk(s)
        )
        if rewritten:
            break
        statements = [_Substitute(name, first.value).visit(copy.deepcopy(s)) for s in rest]
    return statements


class SearchLowering:
    '''`any(...)` over a sequence as `vv.any`, and the poisoned return, mixed into `Lowerer`.'''

    def _any_generator(self, generators, element, index, comprehension, iterable, element_type, loc):
        name = comprehension.target.id
        result = self.emitter.fresh()
        self.emitter.line(
            f'{result} = vv.any {iterable.ssa} {{binder = {ir.mlir_string(name)}}} : '
            f'{iterable.type.text} {{'
        )
        self.emitter.reindent()
        binder = self.emitter.fresh()
        self.emitter.line(f'^bb0({binder}: {element_type.text}):')
        self.emitter.reindent()
        previous = self.env.get(name)
        self.env[name] = _value(binder, element_type)
        if index + 1 < len(generators):
            body = self._quantify_generator(generators, element, index + 1, 'any', loc)
        else:
            body = self.as_bool(self.expr(element), ir.loc_of(self.module.display, element))
        if previous is None:
            self.env.pop(name, None)
        else:
            self.env[name] = previous
        self.emitter.line(f'vv.yield {body.ssa} : i1 {loc.mlir()}')
        self.emitter.dedent()
        self.emitter.dedent()
        self.emitter.line(f'}} {loc.mlir()}')
        return _value(result, ir.BOOL)

    def _poisoned_value(self, value, loc):
        '''The returned value after an unmodelled loop with an early return.

        The loop may already have returned, so the fall-through value says
        nothing; the root gap is recorded once, at the loop.
        '''
        ssa = self.emitter.emit_ssa(
            f'vv.unsupported {{what = {ir.mlir_string(self._poisoned_return)}}} : '
            f'{value.type.text} {loc.mlir()}'
        )
        return _value(ssa, value.type)
