# A downstream C++ project: it links production code and the installed VeryVeri
# test library, exactly as it would link any other test library, and registers
# its verification program with CTest.
cmake_minimum_required(VERSION 3.20)
project(ledger_verify LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)

find_package(MLIR REQUIRED CONFIG)
find_package(VeryVeri REQUIRED CONFIG)

add_library(ledger STATIC ledger.cpp)
target_include_directories(ledger PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})

add_executable(ledger_verify ledger.verify.cpp)
target_link_libraries(ledger_verify PRIVATE ledger VeryVeri::VeryVeriTestLib)

enable_testing()
add_test(NAME ledger_verify COMMAND ledger_verify)
