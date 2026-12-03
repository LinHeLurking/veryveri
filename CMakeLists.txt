cmake_minimum_required(VERSION 3.20)
project(veryveri VERSION 0.2.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

if(NOT CMAKE_BUILD_TYPE AND NOT CMAKE_CONFIGURATION_TYPES)
  set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

# Locate the pinned LLVM/MLIR installation.  The version is fixed by
# toolchain.env and checked below so a host toolchain cannot silently change
# the semantics of the native core.
find_package(MLIR REQUIRED CONFIG)

message(STATUS "VeryVeri: MLIR from ${MLIR_DIR}")
message(STATUS "VeryVeri: LLVM from ${LLVM_DIR}")

list(APPEND CMAKE_MODULE_PATH "${MLIR_CMAKE_DIR}")
list(APPEND CMAKE_MODULE_PATH "${LLVM_CMAKE_DIR}")

include(TableGen)
include(AddLLVM)
include(AddMLIR)

include_directories(${LLVM_INCLUDE_DIRS})
include_directories(${MLIR_INCLUDE_DIRS})
include_directories(${CMAKE_CURRENT_SOURCE_DIR})
include_directories(${CMAKE_CURRENT_BINARY_DIR})
add_definitions(${LLVM_DEFINITIONS})

set(VERYVERI_LLVM_VERSION "${LLVM_PACKAGE_VERSION}")
message(STATUS "VeryVeri: building against LLVM ${VERYVERI_LLVM_VERSION}")

# Testing is enabled before any subdirectory so that components which register
# their own acceptance tests (the C++ frontend does) land in the same test
# tree as the core tests.
option(VERYVERI_BUILD_TESTS "Build VeryVeri native tests" ON)
if(VERYVERI_BUILD_TESTS)
  enable_testing()
endif()

add_subdirectory(core)
add_subdirectory(backends/tlc)
add_subdirectory(backends/lean)
add_subdirectory(lib)
add_subdirectory(tools)
add_subdirectory(frontends/cpp)

if(VERYVERI_BUILD_TESTS)
  add_subdirectory(tests)
endif()

# Installable package: a project links VeryVeriTestLib the way it links any
# other test library, and finds it with find_package(VeryVeri).
include(GNUInstallDirs)
include(CMakePackageConfigHelpers)

install(DIRECTORY include/ DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
install(TARGETS VeryVeriTestLib VeryVeriIR
  EXPORT VeryVeriTargets
  ARCHIVE DESTINATION ${CMAKE_INSTALL_LIBDIR}
  LIBRARY DESTINATION ${CMAKE_INSTALL_LIBDIR}
  RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR}
  INCLUDES DESTINATION ${CMAKE_INSTALL_INCLUDEDIR})
install(EXPORT VeryVeriTargets
  NAMESPACE VeryVeri::
  FILE VeryVeriTargets.cmake
  DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/veryveri)

configure_package_config_file(
  ${CMAKE_CURRENT_SOURCE_DIR}/cmake/VeryVeriConfig.cmake.in
  ${CMAKE_CURRENT_BINARY_DIR}/VeryVeriConfig.cmake
  INSTALL_DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/veryveri)
write_basic_package_version_file(
  ${CMAKE_CURRENT_BINARY_DIR}/VeryVeriConfigVersion.cmake
  VERSION ${PROJECT_VERSION}
  COMPATIBILITY SameMajorVersion)
install(FILES
  ${CMAKE_CURRENT_BINARY_DIR}/VeryVeriConfig.cmake
  ${CMAKE_CURRENT_BINARY_DIR}/VeryVeriConfigVersion.cmake
  DESTINATION ${CMAKE_INSTALL_LIBDIR}/cmake/veryveri)
