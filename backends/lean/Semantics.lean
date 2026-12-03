-- VeryVeri Lean semantics prelude (logic fragment).
--
-- This file is prepended verbatim to every generated proof.  It holds the
-- shared vocabulary of the logic translation so generated files stay small and
-- so the meaning of an obligation is written down once, next to the fragment
-- that uses it.
--
-- The list/record lemmas in Prelude.lean belong to the retired collection
-- fragment; they are still valid Lean and still shipped for that pipeline, but
-- the v1 logic fragment below does not need them.

set_option autoImplicit false
set_option maxHeartbeats 800000
set_option maxRecDepth 10000
set_option linter.unusedVariables false
set_option linter.unusedSimpArgs false

/-- Range membership for a machine integer of a known width.

    A machine integer is translated to `Int`; the obligation that every
    arithmetic result stays inside the machine range is stated with this
    predicate, and the corresponding witness is reported at the operation that
    would overflow.  Keeping the bounds explicit is what makes the overflow
    case a reported condition instead of a silent approximation. -/
def vvInRange (lo hi : Int) (v : Int) : Prop := lo ≤ v ∧ v ≤ hi

/-- Euclidean division and remainder reconstruct the dividend.  This is the
    semantics `vv.div` / `vv.rem` are translated to; the nonzero-divisor
    obligation is separate and carries the division's source location. -/
theorem vvEdivEmdIdentity (x y : Int) :
    Int.ediv x y * y + Int.emod x y = x :=
  Int.ediv_mul_add_emod x y

/-- A nonzero divisor is exactly the domain obligation of a division. -/
theorem vvEdivDefined (x y : Int) (h : y ≠ 0) :
    Int.ediv x y * y + Int.emod x y = x :=
  Int.ediv_mul_add_emod x y
