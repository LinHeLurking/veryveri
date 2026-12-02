import ts from 'typescript';
import { relative } from 'node:path';
import type { Type } from '../ir.js';

export function describeType(
  checker: ts.TypeChecker,
  type: ts.Type,
  site: ts.Node,
  seen = new Set<ts.Type>(),
  records = new Set<ts.Type>(),
  names = new Map<ts.Type, string>(),
): Type {
  const flags = type.flags;
  if (flags & ts.TypeFlags.BigIntLike) return { kind: 'Int' };
  if (flags & ts.TypeFlags.NumberLike) return { kind: 'Float64' };
  if (flags & ts.TypeFlags.BooleanLike) return { kind: 'Bool' };
  if (flags & ts.TypeFlags.StringLiteral)
    return { kind: 'Literal', values: [(type as ts.StringLiteralType).value] };
  if (flags & ts.TypeFlags.StringLike) return { kind: 'String' };
  if (flags & ts.TypeFlags.Null) return { kind: 'Null' };
  if (flags & ts.TypeFlags.Undefined) return { kind: 'Undefined' };
  if (flags & ts.TypeFlags.Never) return { kind: 'Never' };
  if (records.has(type)) {
    const declaration = type.getSymbol()?.declarations?.[0];
    if (!declaration) return { kind: 'Opaque' };
    const name = relative(process.cwd(), declaration.getSourceFile().fileName) + ':' + declaration.pos + ':' +
      checker.typeToString(type, declaration, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType);
    names.set(type, name);
    return { kind: 'RecordRef', name };
  }
  if (seen.has(type) || seen.size >= 12) return { kind: 'Opaque' };
  const visited = new Set(seen).add(type);
  const recur = (item: ts.Type) => describeType(checker, item, site, visited, records, names);
  if (type.isUnion()) {
    const defined = type.types.filter((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
    if (defined.length < type.types.length)
      return {
        kind: 'Option',
        items: defined.map(recur),
        absent: [
          ...(type.types.some((t) => t.flags & ts.TypeFlags.Null) ? ['Null' as const] : []),
          ...(type.types.some((t) => t.flags & ts.TypeFlags.Undefined) ? ['Undefined' as const] : []),
        ],
      };
    const parts = defined.map(recur);
    if (parts.every((t) => t.kind === 'Literal'))
      return { kind: 'Literal', values: parts.flatMap((t) => t.values) };
    return { kind: 'Union', items: parts };
  }
  if (!(flags & ts.TypeFlags.Object) && !type.isIntersection()) return { kind: 'Unknown' };
  if (checker.isTupleType(type)) {
    const tuple = type as ts.TupleTypeReference;
    if (!tuple.target.elementFlags.every((flag) => flag === ts.ElementFlags.Required))
      return { kind: 'Opaque' };
    const elements = checker.getTypeArguments(tuple).map(recur);
    return { kind: 'Seq', items: elements, elements, length: elements.length };
  }
  if (checker.isArrayType(type)) {
    return { kind: 'Seq', items: checker.getTypeArguments(type as ts.TypeReference).map(recur) };
  }
  const symbol = type.getSymbol();
  const generic = symbol?.name;
  if (
    generic &&
    ['Map', 'ReadonlyMap', 'Set', 'ReadonlySet', 'ReadonlyArray'].includes(generic) &&
    symbol?.declarations?.some((d) => d.getSourceFile().hasNoDefaultLib)
  ) {
    return {
      kind: generic.endsWith('Map') ? 'Map' : generic.endsWith('Set') ? 'Set' : 'Seq',
      items: checker.getTypeArguments(type as ts.TypeReference).map(recur),
    };
  }
  if (type.getCallSignatures().length) return { kind: 'RuntimeTag', tag: 'function' };
  if (type.getStringIndexType()?.flags === ts.TypeFlags.String && !type.getProperties().length &&
      !type.getConstructSignatures().length)
    return {kind:'Map',items:[{kind:'String'},{kind:'String'}],stringDictionary:true};
  if (
    (symbol?.flags && symbol.flags & ts.SymbolFlags.Class) ||
    type.getConstructSignatures().length ||
    type.getStringIndexType() ||
    type.getNumberIndexType()
  )
    return { kind: 'Opaque' };
  const properties = type.getProperties();
  if (!properties.length || properties.length > 128) return { kind: 'Opaque' };
  if (
    properties.some(
      (p) => p.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor),
    )
  )
    return { kind: 'Opaque' };
  const fields: Record<string, Type> = Object.create(null);
  // Recursive records terminate at a repeated record definition. An enclosing
  // sequence is only the route to the record, not part of its field schema.
  // Thus Node and the element of Node[] describe the same Node.children.
  const recordPath = new Set(records).add(type);
  for (const property of properties)
    fields[property.name] = describeType(
      checker, checker.getTypeOfSymbolAtLocation(property, site), site, recordPath, recordPath, names,
    );
  const mapped = symbol?.declarations?.find(ts.isMappedTypeNode)?.readonlyToken;
  const readonly = mapped
    ? mapped.kind !== ts.SyntaxKind.MinusToken
    : properties.every((property) =>
        property.declarations?.some(
          (d) =>
            ts.canHaveModifiers(d) &&
            ts.getModifiers(d)?.some((m) => m.kind === ts.SyntaxKind.ReadonlyKeyword),
        ),
      );
  return { kind: 'Record', ...(names.has(type) ? { recordName: names.get(type) } : {}), fields, mutable: !readonly };
}
