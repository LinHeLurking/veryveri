//===- VeryVeriDialect.td - VeryVeri dialect definition ----*- tablegen -*-===//
//
// The VeryVeri dialect is the shared IR of the native core.  Every frontend
// (C++ via Clang, Python via AST) lowers into exactly this dialect, and every
// backend (Lean, TLC) reads it.  Operation definitions in this file are the
// single source of truth for both frontends.
//
//===----------------------------------------------------------------------===//

#ifndef VERYVERI_DIALECT
#define VERYVERI_DIALECT

include "mlir/IR/OpBase.td"

def VeryVeri_Dialect : Dialect {
  let name = "vv";
  let cppNamespace = "::veryveri::vv";
  let summary = "Shared verification IR for VeryVeri";
  let description = [{
    Core IR of the VeryVeri native verification core.

    The dialect separates three concerns that the design keeps distinct:

    * computation over mathematical values (`vv.int`, `vv.seq`, ...),
    * contract and observation points (`vv.require`, `vv.ensure`,
      `vv.snapshot`, `vv.observe`, `vv.trust_scope`),
    * finite-state models (`vv.model`, `vv.operation`, `vv.invariant`,
      `vv.temporal`).

    Fixed-width integer, floating point and control flow operations are taken
    from `builtin`, `arith`, `scf` and `cf` where their semantics match the
    source language.  Operations here only exist where a standard op would
    lose a semantic distinction the design requires, for example the
    difference between a mathematical integer and a machine integer.
  }];

  let useDefaultTypePrinterParser = 1;
  // Registration is defined next to the generated type and op definitions so
  // that the storage classes are complete in the registering translation unit.
  let extraClassDeclaration = [{
    void registerTypes();
    void registerOperations();
  }];
  let dependentDialects = [
    "::mlir::arith::ArithDialect",
    "::mlir::func::FuncDialect",
    "::mlir::scf::SCFDialect",
    "::mlir::cf::ControlFlowDialect"
  ];
}

#endif // VERYVERI_DIALECT
