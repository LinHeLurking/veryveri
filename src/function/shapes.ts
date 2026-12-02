// Each alternative is a disjoint input shape. Scalar elements remain symbolic in Z3.
import ts from 'typescript';
import type { Bounds, Expr, Fn, Stmt, Type } from '../ir.js';

export interface InputShape {
  types: Map<string, Type>;
  descriptions: string[];
  lengths: Bounds;
}

function inspectedInputs(fn: Fn, nodeKinds: Map<string, Set<number>>): Set<string> {
  const names = new Set<string>();
  function expression(e: Expr) {
    if (e.op === 'tsKind' && e.args[0]?.op === 'var') {
      const name = String(e.args[0].value);
      const kinds = nodeKinds.get(name) ?? new Set<number>();
      for (const k of String(e.value).split(',')) kinds.add(Number(k));
      nodeKinds.set(name, kinds);
    }
    if (['typeof', 'isArray', 'safeInteger'].includes(e.op) && e.args[0]?.op === 'var')
      names.add(String(e.args[0].value));
    e.args.forEach(expression);
  }
  function statement(s: Stmt) {
    if (s.expr) expression(s.expr);
    [
      ...(s.body ?? []),
      ...(s.otherwise ?? []),
      ...(s.final ?? []),
      ...(s.handlers ?? []).flatMap((h) => h.body),
    ].forEach(statement);
  }
  fn.body.forEach(statement);
  fn.clauses.forEach((c) => expression(c.expr));
  return names;
}

export function inputShapes(fn: Fn, bounds: Bounds, limit: number): InputShape[] | string {
  let shapes: InputShape[] = [{ types: new Map(), descriptions: [], lengths: {} }];
  const nodeKinds = new Map<string, Set<number>>();
  const inspected = inspectedInputs(fn, nodeKinds);
  for (const param of fn.params) {
    const key = param.name + '.length';
    const alternatives: Type[] = [];
    const visit = (type: Type): boolean => {
      if (type.kind === 'TypeScriptNode') {
        const kinds = type.kinds.length ? type.kinds : [...(nodeKinds.get(param.name) ?? [])];
        for (const k of kinds) {
          const fields: Record<string, Type> = {};
          if (k === ts.SyntaxKind.Identifier || k === ts.SyntaxKind.StringLiteral)
            fields.text = { kind: 'String' };
          alternatives.push({ kind: 'Record', mutable: false, syntaxKind: k, fields });
        }
        if (!type.kinds.length)
          alternatives.push({
            kind: 'Record',
            mutable: false,
            syntaxKind: 'other',
            excludedKinds: kinds,
            fields: {},
          });
        return true;
      }
      const depth = bounds[param.name + '.attributeDepth'];
      if (type.kind === 'PythonAST' && depth) {
        const [lo, hi] = depth;
        if (lo < 0 || hi > Math.min(16, limit)) return false;
        let layer: Type[] = [
          { kind: 'Record', astClass: 'Name', mutable: false, fields: { id: { kind: 'String' } } },
          { kind: 'Record', astClass: 'Other', mutable: false, fields: {} },
        ];
        for (let i = 0; i <= hi; i++) {
          if (i >= lo) alternatives.push(...layer);
          layer = layer.map((value) => ({
            kind: 'Record',
            astClass: 'Attribute',
            mutable: false,
            fields: { value, attr: { kind: 'String' } },
          }));
        }
        return true;
      }
      if (type.kind === 'Unknown' && fn.language === 'typescript' && inspected.has(param.name)) {
        for (const kind of ['Null', 'Undefined', 'Bool', 'Int', 'Float64', 'String'] as const)
          alternatives.push({ kind });
        for (const tag of ['function', 'symbol', 'object'] as const)
          alternatives.push({ kind: 'RuntimeTag', tag });
        return visit({ kind: 'Seq', items: [{ kind: 'Unknown' }] });
      }
      if (type.kind === 'Option' || type.kind === 'Union') {
        for (const item of type.items) if (!visit(item)) return false;
        if (type.kind === 'Option') for (const kind of type.absent ?? ['Null']) alternatives.push({ kind });
      } else if (type.kind === 'Seq' && bounds[key]) {
        const [lo, hi] = bounds[key];
        if (type.length !== undefined) {
          if (type.length >= lo && type.length <= hi) alternatives.push({ ...type });
          return true;
        }
        if (lo < 0 || hi > Math.min(limit, 256) || hi - lo + 1 > limit) return false;
        for (let length = lo; length <= hi; length++) {
          if (
            type.items[0]?.kind === 'Unknown' &&
            param.type.kind === 'Unknown' &&
            fn.language === 'typescript'
          ) {
            if (length > 3) return false;
            for (let mask = 0; mask < 3 ** length; mask++)
              alternatives.push({
                ...type,
                length,
                elements: Array.from({ length }, (_, i) => ({
                  kind: (['Float64', 'NonNumber', 'Hole'] as const)[Math.floor(mask / 3 ** i) % 3],
                })),
              });
          } else alternatives.push({ ...type, length });
        }
      } else alternatives.push(type);
      return true;
    };
    const supported = visit(param.type);
    const distinct = new Map(alternatives.map((type) => [JSON.stringify(type), type]));
    alternatives.splice(0, alternatives.length, ...distinct.values());
    if (!supported || (alternatives.length > 1 && shapes.length * alternatives.length > Math.min(limit, 64)))
      return `Input shape budget exceeded at ${param.name}`;
    if (!alternatives.length) return `No supported input shape for ${param.name}`;
    if (alternatives.length === 1 && alternatives[0] === param.type) continue;
    shapes = shapes.flatMap((shape) =>
      alternatives.map((type) => {
        const length = type.kind === 'Seq' ? type.length : undefined;
        const depth = type.kind === 'Record' && type.astClass && bounds[param.name + '.attributeDepth'];
        return {
          types: new Map(shape.types).set(param.name, type),
          descriptions: [
            ...shape.descriptions,
            length === undefined
              ? `${param.name}: ${JSON.stringify(type)}`
              : `${key} = ${length}` +
                (type.kind === 'Seq' && type.elements
                  ? ' (' + type.elements.map((e) => e.kind).join(', ') + ')'
                  : ''),
          ],
          lengths: depth
            ? { ...shape.lengths, [param.name + '.attributeDepth']: depth }
            : length === undefined
              ? shape.lengths
              : { ...shape.lengths, [key]: [length, length] as [number, number] },
        };
      }),
    );
  }
  return shapes;
}
