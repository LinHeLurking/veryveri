//===- VeryVeriTypes.td - VeryVeri type definitions --------*- tablegen -*-===//

#ifndef VERYVERI_TYPES
#define VERYVERI_TYPES

include "VeryVeriDialect.td"
include "mlir/IR/AttrTypeBase.td"

class VeryVeri_Type<string name, string typeMnemonic, list<Trait> traits = []>
    : TypeDef<VeryVeri_Dialect, name, traits> {
  let mnemonic = typeMnemonic;
}

def VeryVeri_IntType : VeryVeri_Type<"Int", "int"> {
  let summary = "Mathematical integer (unbounded)";
  let description = [{
    An integer with mathematical semantics, used for Python `int` and for
    contract expressions whose source type is unbounded.  It is deliberately
    distinct from the builtin fixed-width integer types: mixing them is a
    verification error, and operations on them never silently wrap.
  }];
}

def VeryVeri_StringType : VeryVeri_Type<"String", "string"> {
  let summary = "Immutable sequence of Unicode scalar values";
}

def VeryVeri_BytesType : VeryVeri_Type<"Bytes", "bytes"> {
  let summary = "Immutable byte sequence";
}

def VeryVeri_OpaqueType : VeryVeri_Type<"Opaque", "opaque"> {
  let summary = "Value whose representation the core does not model";
  let description = [{
    `Opaque` marks a value whose internal structure is outside the analysed
    slice.  It never implies trust: operations producing or consuming it are
    recorded as coverage gaps unless covered by a local contract.
  }];
  let parameters = (ins "::mlir::StringAttr":$tag);
  let assemblyFormat = "`<` $tag `>`";
}

def VeryVeri_UnknownType : VeryVeri_Type<"Unknown", "unknown"> {
  let summary = "Type that could not be derived";
  let description = [{
    A type inference gap.  The frontend keeps analysing the surrounding slice,
    and the affected claims report the gap instead of silently dropping it.
  }];
}

class VeryVeri_ContainerType<string name, string mnemonic>
    : VeryVeri_Type<name, mnemonic> {
  let parameters = (ins "::mlir::Type":$elementType);
  let assemblyFormat = "`<` $elementType `>`";
}

def VeryVeri_SeqType : VeryVeri_ContainerType<"Seq", "seq"> {
  let summary = "Ordered sequence";
}

def VeryVeri_SetType : VeryVeri_ContainerType<"Set", "set"> {
  let summary = "Set of distinct elements";
}

def VeryVeri_OptionType : VeryVeri_ContainerType<"Option", "option"> {
  let summary = "Optional value";
}

def VeryVeri_MapType : VeryVeri_Type<"Map", "map"> {
  let summary = "Finite map";
  let parameters = (ins "::mlir::Type":$keyType, "::mlir::Type":$valueType);
  let assemblyFormat = "`<` $keyType `,` $valueType `>`";
}

def VeryVeri_SnapshotType : VeryVeri_ContainerType<"Snapshot", "snapshot"> {
  let summary = "Entry-time capture of a value";
  let description = [{
    A snapshot is the static model of `old(expr)`.  The runtime guard path
    additionally requires the source to store an equivalent copy; capturing a
    mutable reference does not constitute a snapshot.
  }];
}

def VeryVeri_RecordType : VeryVeri_Type<"Record", "record"> {
  let summary = "Product of named fields";
  let description = [{
    A record carries its field schema inline.  `name` is set when the source
    declares a nominal type; recursive records refer to the name instead of
    expanding the schema again.
  }];
  let parameters = (ins
    "::mlir::StringAttr":$fieldNames,
    ArrayRefParameter<"::mlir::Type">:$fieldTypes
  );
  let hasCustomAssemblyFormat = 1;
}

#endif // VERYVERI_TYPES
