/- A finite DAG can be numbered so that each edge points to a smaller
   natural number. Restricting nodes to an initial segment gives any such
   finite graph. The fold processes the children in their supplied order. -/
namespace EvidenceDag

inductive Reaches (deps : Nat → List Nat) : Nat → Nat → Prop where
  | here (n) : Reaches deps n n
  | step {n c k} : c ∈ deps n → Reaches deps c k → Reaches deps n k

/-- This update is also checked against the production rank comparison. -/
def weaker (parent child : Nat) := if child < parent then child else parent

theorem weaker_eq_min (p c : Nat) : weaker p c = min p c := by
  unfold weaker
  split <;> omega

/-- Visiting any list of children gives a lower bound on every visited grade
    and attains one of the grades in the list or the initial grade. -/
theorem fold_spec (xs : List Nat) (a : Nat) :
    let m := xs.foldl weaker a
    m ≤ a ∧ (∀ x ∈ xs, m ≤ x) ∧ (m = a ∨ m ∈ xs) := by
  induction xs generalizing a with
  | nil => simp
  | cons x xs ih =>
    simp only [List.foldl_cons, List.mem_cons]
    obtain ⟨hle, hxs, hat⟩ := ih (weaker a x)
    have hmin := weaker_eq_min a x
    refine ⟨by omega, ?_, ?_⟩
    · intro y hy
      rcases hy with rfl | htail
      · omega
      · exact hxs y htail
    · rcases hat with h | h
      · by_cases hax : a ≤ x
        · exact Or.inl (by omega)
        · exact Or.inr (Or.inl (by omega))
      · exact Or.inr (Or.inr h)

/-- The rank calculation uses well-founded recursion on a topological index.
    The attached membership proof justifies every recursive call. -/
def rank (deps : Nat → List Nat) (own : Nat → Nat)
    (earlier : ∀ n c, c ∈ deps n → c < n) (n : Nat) : Nat :=
  ((deps n).attach.map fun child =>
    rank deps own earlier child.val).foldl weaker (own n)
termination_by n
decreasing_by exact earlier n _ child.property

theorem rank_step (deps : Nat → List Nat) (own : Nat → Nat)
    (earlier : ∀ n c, c ∈ deps n → c < n) (n : Nat) :
    rank deps own earlier n = ((deps n).map (rank deps own earlier)).foldl weaker (own n) := by
  rw [rank.eq_1]
  simp

/-- The result is both a lower bound on all reachable grades and the grade
    of an actual reachable node. This characterizes the minimum even for an
    isolated node, diamonds with shared descendants, or repeated edges. -/
theorem rank_is_reachable_min (deps : Nat → List Nat) (own : Nat → Nat)
    (earlier : ∀ n c, c ∈ deps n → c < n) (n : Nat) :
    (∀ k, Reaches deps n k → rank deps own earlier n ≤ own k) ∧
    (∃ k, Reaches deps n k ∧ rank deps own earlier n = own k) := by
  induction n using Nat.strongRecOn with
  | ind n ih =>
    let r := rank deps own earlier
    have spec := fold_spec ((deps n).map r) (own n)
    change ((deps n).map r).foldl weaker (own n) ≤ own n ∧ _ at spec
    rw [← rank_step] at spec
    obtain ⟨self, children, attained⟩ := spec
    constructor
    · intro k path
      cases path with
      | here => exact self
      | step edge tail =>
        exact Nat.le_trans (children _ (List.mem_map.mpr ⟨_, edge, rfl⟩))
          ((ih _ (earlier _ _ edge)).1 _ tail)
    · rcases attained with here | below
      · exact ⟨n, .here n, here⟩
      · obtain ⟨c, edge, eq⟩ := List.mem_map.mp below
        obtain ⟨k, path, grade⟩ := (ih c (earlier n c edge)).2
        exact ⟨k, .step edge path, eq.symm.trans grade⟩

end EvidenceDag
