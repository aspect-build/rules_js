"""Tests that an optional package with `os` or `cpu` fields only references its sources on matching platforms."""

load("@bazel_skylib//lib:unittest.bzl", "analysistest", "asserts")
load("//npm:providers.bzl", "NpmPackageStoreInfo")

_FSEVENTS = "//:.aspect_rules_js/node_modules/fsevents@2.3.3/pkg"

def _installed_impl(ctx):
    env = analysistest.begin(ctx)
    store = analysistest.target_under_test(env)[NpmPackageStoreInfo]
    asserts.true(env, store.package_store_directory != None, "fsevents should be installed on macOS")
    return analysistest.end(env)

def _absent_impl(ctx):
    env = analysistest.begin(ctx)
    store = analysistest.target_under_test(env)[NpmPackageStoreInfo]
    asserts.equals(env, None, store.package_store_directory)
    return analysistest.end(env)

_installed_on_macos_test = analysistest.make(
    _installed_impl,
    config_settings = {"//command_line_option:platforms": str(Label("//npm/private/test:macos_arm64"))},
)

_absent_on_linux_test = analysistest.make(
    _absent_impl,
    config_settings = {"//command_line_option:platforms": str(Label("//npm/private/test:linux_amd64"))},
)

def optional_platform_package_tests(name):
    _installed_on_macos_test(name = name + "_macos", target_under_test = _FSEVENTS)
    _absent_on_linux_test(name = name + "_linux", target_under_test = _FSEVENTS)
    native.test_suite(name = name, tests = [name + "_macos", name + "_linux"])
