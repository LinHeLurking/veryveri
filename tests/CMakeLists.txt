# TLC backend acceptance tests; they guard on the veryveri-tlc target.
add_subdirectory(tlc)

# Round-trip and verifier tests for the shared IR.
add_test(NAME vv-ir-roundtrip
  COMMAND bash -c "$<TARGET_FILE:veryveri-opt> ${CMAKE_CURRENT_SOURCE_DIR}/ir/contracts.mlir | $<TARGET_FILE:veryveri-opt> -o /dev/null")

add_test(NAME vv-ir-invalid-old
  COMMAND veryveri-opt --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-old.mlir)

add_test(NAME vv-ir-invalid-ensure
  COMMAND veryveri-opt --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-ensure.mlir)

add_test(NAME vv-ir-invalid-seq
  COMMAND veryveri-opt --split-input-file --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-seq.mlir)

add_test(NAME vv-ir-invalid-bounds
  COMMAND veryveri-opt --split-input-file --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-bounds.mlir)

add_test(NAME vv-ir-invalid-string
  COMMAND veryveri-opt --split-input-file --verify-diagnostics ${CMAKE_CURRENT_SOURCE_DIR}/ir/invalid-string.mlir)

# Protocol checks: task/result JSON is the contract with every backend process.
add_executable(vv-protocol-test unit/protocol-test.cpp)
target_link_libraries(vv-protocol-test PRIVATE VeryVeriVerification)
add_test(NAME vv-protocol COMMAND vv-protocol-test)

# Gating checks: strength, downgrade budget and trust are separate judgments.
add_executable(vv-evidence-test unit/evidence-test.cpp)
target_link_libraries(vv-evidence-test PRIVATE VeryVeriEvidence)
add_test(NAME vv-evidence COMMAND vv-evidence-test)

# The C++ entry maps judgments onto a test program's exit code and streams.
add_executable(vv-library-test unit/library-test.cpp)
target_link_libraries(vv-library-test PRIVATE VeryVeriTestLib)
add_test(NAME vv-library COMMAND vv-library-test)

# End-to-end driver check with a scripted backend: task derivation, per-claim
# results, evidence composition and exit codes.
add_test(NAME vv-driver-e2e
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/driver-check.sh $<TARGET_FILE:veryveri-verify>)

# Model claims: invariants and temporal goals become bounded tasks that name
# the declared operations.
add_test(NAME vv-model-e2e
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/model-check.sh $<TARGET_FILE:veryveri-verify>)

# The temporal path end to end: driver -> TLC backend -> report with premises.
if(TARGET veryveri-tlc AND EXISTS "${CMAKE_SOURCE_DIR}/.tools/tla2tools.jar")
  find_program(VERYVERI_JAVA_EXECUTABLE java)
  if(VERYVERI_JAVA_EXECUTABLE)
    add_test(NAME vv-tlc-integration
      COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/tlc-integration.sh
              $<TARGET_FILE:veryveri-verify> $<TARGET_FILE:veryveri-tlc>)
    set_tests_properties(vv-tlc-integration PROPERTIES TIMEOUT 300)
  endif()
endif()


# Bootstrap: the core is checked with the project's own frontend and backend.
# The expected verdict is `unknown` while the frontend cannot model the switch
# in `strengthRank`; the assertions require the gaps to be explicit and
# located, never silent.
if(TARGET veryveri-cc AND TARGET veryveri-lean)
  add_test(NAME vv-bootstrap
    COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/bootstrap-check.sh
            $<TARGET_FILE:veryveri-cc> $<TARGET_FILE:veryveri-verify>
            $<TARGET_FILE:veryveri-lean>)
  set_tests_properties(vv-bootstrap PROPERTIES TIMEOUT 600)
endif()

# Installed-package acceptance: a downstream CMake project and a downstream
# pytest project use the installed artifacts only.
if(TARGET veryveri-cc AND TARGET veryveri-lean AND TARGET veryveri-verify)
  add_test(NAME vv-install-cmake
    COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/install-check.sh)
  set_tests_properties(vv-install-cmake PROPERTIES TIMEOUT 900)

  find_package(Python3 COMPONENTS Interpreter)
  if(Python3_Interpreter_FOUND)
    add_test(NAME vv-install-python
      COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/install-python-check.sh)
    set_tests_properties(vv-install-python PROPERTIES TIMEOUT 900)
  endif()
endif()

# Declared domains: a bounded conclusion covers the range it states.
add_executable(vv-bounds-test unit/bounds-test.cpp)
target_link_libraries(vv-bounds-test PRIVATE VeryVeriProofs)
add_test(NAME vv-bounds COMMAND vv-bounds-test)

# Published facts: only checked conclusions, and a contradictory pair stops the run.
add_executable(vv-proofs-test unit/proofs-test.cpp)
target_link_libraries(vv-proofs-test PRIVATE VeryVeriProofs)
add_test(NAME vv-proofs COMMAND vv-proofs-test)

# Guard analysis: what makes a source check count as runtime_checked evidence.
add_executable(vv-guards-test unit/guards-test.cpp)
target_link_libraries(vv-guards-test PRIVATE VeryVeriAnalysis MLIRParser MLIRFuncDialect MLIRArithDialect MLIRControlFlowDialect MLIRSCFDialect)
add_test(NAME vv-guards COMMAND vv-guards-test)

# runtime_checked: the source's own guards, confirmed or refused.
add_test(NAME vv-runtime-checked
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/runtime-check.sh $<TARGET_FILE:veryveri-verify>)

# Target proved, evidence runtime_checked, and a declaration in the chain.
add_test(NAME vv-downgrade-trust
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/downgrade-trust-check.sh $<TARGET_FILE:veryveri-verify>)

# Composition: a caller decided from a proved summary, and one that must not
# inherit from a refuted callee.
if(TARGET veryveri-lean)
  add_test(NAME vv-composition
    COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/composition-check.sh
            $<TARGET_FILE:veryveri-verify> $<TARGET_FILE:veryveri-lean>)
  set_tests_properties(vv-composition PROPERTIES TIMEOUT 600)
endif()

# A claim left open is retried once its callee's summary is published.
add_test(NAME vv-retry
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/retry-check.sh $<TARGET_FILE:veryveri-verify>)

# The acceptance map must point at checks that exist.
add_test(NAME vv-acceptance-map
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/acceptance-map.sh)

# A rejection leaves the state its contract says it leaves.
if(TARGET veryveri-lean)
  add_test(NAME vv-reject-state
    COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/reject-state-check.sh
            $<TARGET_FILE:veryveri-verify> $<TARGET_FILE:veryveri-lean>)
endif()

# A call site's premise: the callee's clause with the actual arguments.
add_test(NAME vv-callsites
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/callsite-check.sh $<TARGET_FILE:veryveri-verify>)

# A bounded conclusion is inherited only inside the range it states.
add_test(NAME vv-bounded-scope
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/bounded-scope-check.sh $<TARGET_FILE:veryveri-verify>)

# Published facts: a contradictory pair stops the run instead of reading as two verdicts.
add_test(NAME vv-conflict
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/conflict-check.sh $<TARGET_FILE:veryveri-verify>)

# Trust policy: a trusted declaration is gated separately from its strength.
add_test(NAME vv-trust
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/trust-check.sh $<TARGET_FILE:veryveri-verify>)

# Entry-clause consistency: a contradictory contract is a violation.
add_executable(vv-preconditions-test unit/preconditions-test.cpp)
target_link_libraries(vv-preconditions-test PRIVATE VeryVeriAnalysis MLIRParser MLIRFuncDialect MLIRArithDialect MLIRControlFlowDialect MLIRSCFDialect)
add_test(NAME vv-preconditions COMMAND vv-preconditions-test)

# Contradictory entry clauses are a violation of the specification.
add_test(NAME vv-contradiction
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/contradiction-check.sh $<TARGET_FILE:veryveri-verify>)

# Trusted declarations are premises, not proofs.
add_test(NAME vv-declaration
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/declaration-check.sh $<TARGET_FILE:veryveri-verify>)

# A downgrade accumulates along the dependency chain.
add_test(NAME vv-dependencies
  COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/dependency-check.sh $<TARGET_FILE:veryveri-verify>)

# A property that branches: one claim per branch, each with its own verdict.
if(TARGET veryveri-cc AND TARGET veryveri-lean AND TARGET veryveri-verify)
  add_test(NAME vv-branches
    COMMAND bash ${CMAKE_CURRENT_SOURCE_DIR}/e2e/branch-check.sh
            $<TARGET_FILE:veryveri-cc> $<TARGET_FILE:veryveri-verify>
            $<TARGET_FILE:veryveri-lean>)
  set_tests_properties(vv-branches PROPERTIES TIMEOUT 600)
endif()
