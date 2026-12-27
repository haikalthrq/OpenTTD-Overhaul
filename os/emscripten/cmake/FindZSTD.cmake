# zstd is a custom addition to the emscripten SDK, so it is possible
# someone has not patched their SDK. Test out if the SDK supports zstd.
include(CheckCXXSourceCompiles)
set(OLD_CMAKE_REQUIRED_FLAGS "${CMAKE_REQUIRED_FLAGS}")
set(CMAKE_REQUIRED_FLAGS "--use-port=contrib.zstd")

check_cxx_source_compiles("
    #include <zstd.h>
    #if !defined(ZSTD_VERSION_NUMBER) || ZSTD_VERSION_NUMBER < 10400
    #error \"ZSTD version 1.4 or newer is required\"
    #endif
    int main() {
        return (ZSTD_versionString() && ZSTD_versionNumber() >= 10400) ? 0 : 1;
    }"
    ZSTD_FOUND
)

unset(ZSTD_VERSION)
if (ZSTD_FOUND)
    # Match os/emscripten/ports/zstd.py (VERSION = 1.5.7 -> ZSTD_VERSION_NUMBER == 10507).
    check_cxx_source_compiles("
        #include <zstd.h>
        #if !defined(ZSTD_VERSION_NUMBER) || ZSTD_VERSION_NUMBER != 10507
        #error \"ZSTD version is not 1.5.7\"
        #endif
        int main() {
            return 0;
        }"
        ZSTD_VERSION_IS_1_5_7
    )
    if (ZSTD_VERSION_IS_1_5_7)
        set(ZSTD_VERSION "1.5.7")
    else()
        set(_ZSTD_VER_PROBE "${CMAKE_BINARY_DIR}${CMAKE_FILES_DIRECTORY}/zstd_version_probe.cpp")
        file(WRITE "${_ZSTD_VER_PROBE}" "#include <zstd.h>\nOPENTTD_ZSTD_VER = ZSTD_VERSION_MAJOR.ZSTD_VERSION_MINOR.ZSTD_VERSION_RELEASE\n")
        execute_process(
            COMMAND "${CMAKE_CXX_COMPILER}" --use-port=contrib.zstd -E -P "${_ZSTD_VER_PROBE}"
            OUTPUT_VARIABLE _ZSTD_PREPROC_OUT
            ERROR_QUIET
            RESULT_VARIABLE _ZSTD_PREPROC_RC
        )
        file(REMOVE "${_ZSTD_VER_PROBE}")
        if (_ZSTD_PREPROC_RC EQUAL 0 AND _ZSTD_PREPROC_OUT MATCHES "OPENTTD_ZSTD_VER = ([0-9]+)[ \t]*\\.[ \t]*([0-9]+)[ \t]*\\.[ \t]*([0-9]+)")
            set(ZSTD_VERSION "${CMAKE_MATCH_1}.${CMAKE_MATCH_2}.${CMAKE_MATCH_3}")
        else()
            message(STATUS "Found ZSTD >= 1.4, but could not determine exact patch version from <zstd.h>.")
        endif()
    endif()
endif()

set(CMAKE_REQUIRED_FLAGS "${OLD_CMAKE_REQUIRED_FLAGS}")

include(FindPackageHandleStandardArgs)
if (ZSTD_VERSION)
    find_package_handle_standard_args(ZSTD
        FOUND_VAR ZSTD_FOUND
        REQUIRED_VARS ZSTD_FOUND
        VERSION_VAR ZSTD_VERSION
    )
else()
    find_package_handle_standard_args(ZSTD
        FOUND_VAR ZSTD_FOUND
        REQUIRED_VARS ZSTD_FOUND
    )
endif()

if (ZSTD_FOUND)
    add_library(ZSTD::ZSTD INTERFACE IMPORTED)
    set_target_properties(ZSTD::ZSTD PROPERTIES
        INTERFACE_COMPILE_OPTIONS "--use-port=contrib.zstd"
        INTERFACE_LINK_LIBRARIES "--use-port=contrib.zstd"
    )
else()
    message(WARNING "You are using an emscripten SDK without zstd support. Zstd savegames and compressed multiplayer map transfers won't be available. Please copy zstd.py to your ports/contrib folder in your local emsdk installation.")
endif()
