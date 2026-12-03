// Emitted into every standalone proof. All collection facts are kernel checked with that proof.
export const prelude = `import Std
set_option autoImplicit false
set_option maxHeartbeats 1000000
set_option linter.unusedSimpArgs false

-- Counting distinct keys discards an occurrence exactly when a later equal key exists.
def vvCard {α : Type} [DecidableEq α] : List α → Nat
  | [] => 0
  | x :: xs => if x ∈ xs then vvCard xs else vvCard xs + 1

theorem vvCardLe {α : Type} [DecidableEq α] (xs : List α) : vvCard xs ≤ xs.length := by
  induction xs with
  | nil => simp [vvCard]
  | cons x xs ih => simp only [vvCard, List.length_cons]; split <;> omega

@[simp] theorem vvCardEq {α : Type} [DecidableEq α] (xs : List α) :
    vvCard xs = xs.length ↔ xs.Nodup := by
  induction xs with
  | nil => simp [vvCard]
  | cons x xs ih =>
    have h := vvCardLe xs
    by_cases hx : x ∈ xs
    · simp [vvCard, hx, List.nodup_cons]; omega
    · simp [vvCard, hx, List.nodup_cons, ih]

@[simp] theorem vvCardMapEq {α β : Type} [DecidableEq β] (key : α → β) (xs : List α) :
    vvCard (xs.map key) = xs.length ↔ (xs.map key).Nodup := by
  simpa only [List.length_map] using vvCardEq (xs.map key)

-- Map and dict insertion preserve the first insertion position and replace the stored value.
def vvPut {α β : Type} [DecidableEq β] (key : α → β) (x : α) : List α → List α
  | [] => [x]
  | y :: ys => if key x = key y then x :: ys else y :: vvPut key x ys

theorem vvPutKeys {α β : Type} [DecidableEq β] (key : α → β) (x : α) (xs : List α) :
    (vvPut key x xs).map key =
      (if key x ∈ xs.map key then xs.map key else xs.map key ++ [key x]) := by
  induction xs with
  | nil => simp [vvPut]
  | cons y ys ih =>
    by_cases h : key x = key y
    · simp [vvPut, h]
    · simp only [vvPut, h, ite_false, List.map_cons, List.mem_cons, false_or, ih]
      split <;> simp_all

theorem vvPutNodup {α β : Type} [DecidableEq β] (key : α → β) (x : α) (xs : List α)
    (h : (xs.map key).Nodup) : ((vvPut key x xs).map key).Nodup := by
  rw [vvPutKeys]; split
  · exact h
  · rename_i hn
    apply List.nodup_append.mpr
    refine ⟨h, by simp, ?_⟩
    intro a ha b hb eq
    have hbx : b = key x := by simpa using hb
    exact hn ((eq.trans hbx) ▸ ha)

def vvTable {α β : Type} [DecidableEq β] (key : α → β) (xs : List α) : List α :=
  xs.foldl (fun acc x => vvPut key x acc) []

@[simp] theorem vvTableKeysNodup {α β : Type} [DecidableEq β] (key : α → β) (xs : List α) :
    ((vvTable key xs).map key).Nodup := by
  have fold (ys acc : List α) (h : (acc.map key).Nodup) :
      ((ys.foldl (fun a x => vvPut key x a) acc).map key).Nodup := by
    induction ys generalizing acc with
    | nil => exact h
    | cons y ys ih => exact ih _ (vvPutNodup key y acc h)
  exact fold xs [] (by simp)

theorem vvPutFresh {α β : Type} [DecidableEq β] (key : α → β) (x : α) (xs : List α)
    (h : key x ∉ xs.map key) : vvPut key x xs = xs ++ [x] := by
  induction xs with
  | nil => rfl
  | cons y ys ih =>
    simp only [List.map_cons, List.mem_cons, not_or] at h
    simp [vvPut, h.1, ih h.2]

@[simp] theorem vvTableFresh {α β : Type} [DecidableEq β] (key : α → β) (xs : List α)
    (h : (xs.map key).Nodup) : vvTable key xs = xs := by
  have fold (ys acc : List α) (hn : ((acc ++ ys).map key).Nodup) :
      ys.foldl (fun a x => vvPut key x a) acc = acc ++ ys := by
    induction ys generalizing acc with
    | nil => simp
    | cons y ys ih =>
      have fresh : key y ∉ acc.map key := by
        rw [List.map_append, List.nodup_append] at hn
        intro hm
        exact hn.2.2 _ hm _ (by simp) rfl
      simp only [List.foldl_cons, vvPutFresh key y acc fresh]
      simpa using ih (acc ++ [y]) (by simpa using hn)
  simpa [vvTable] using fold xs [] (by simpa using h)
`;
