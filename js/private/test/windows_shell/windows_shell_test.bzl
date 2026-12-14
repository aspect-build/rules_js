"""Tests that Windows .bat launchers ship the sh toolchain's shell file in their runfiles."""

load("@bazel_skylib//lib:unittest.bzl", "analysistest", "asserts")

def _shell_file_toolchain_impl(ctx):
    return [platform_common.ToolchainInfo(
        path = "",
        shell = ctx.file.shell,
        shell_runfiles = ctx.runfiles(ctx.files.shell),
    )]

# Mirrors an sh_toolchain that names its shell as a file target instead of an absolute path,
# see bazel-contrib/rules_shell#83.
shell_file_toolchain = rule(
    implementation = _shell_file_toolchain_impl,
    attrs = {
        "shell": attr.label(allow_single_file = True, mandatory = True),
    },
)

def _shell_runfiles_test_impl(ctx):
    env = analysistest.begin(ctx)
    target_under_test = analysistest.target_under_test(env)
    executable = target_under_test[DefaultInfo].files_to_run.executable
    runfiles = [f.short_path for f in target_under_test[DefaultInfo].default_runfiles.files.to_list()]

    asserts.true(
        env,
        executable.short_path.endswith(".bat"),
        "Expected a .bat launcher on Windows but got {}".format(executable.short_path),
    )
    asserts.true(
        env,
        ctx.file.shell.short_path in runfiles,
        "Expected the sh toolchain's shell {} in the runfiles of the .bat launcher, got {}".format(ctx.file.shell.short_path, runfiles),
    )
    return analysistest.end(env)

shell_runfiles_test = analysistest.make(
    _shell_runfiles_test_impl,
    attrs = {
        "shell": attr.label(allow_single_file = True, mandatory = True),
    },
    config_settings = {
        "//command_line_option:extra_toolchains": [str(Label("//js/private/test/windows_shell:shell_file_toolchain"))],
        "//command_line_option:platforms": [str(Label("//js/private/test/windows_shell:windows_x86_64"))],
        str(Label("//js:use_hermetic_launcher")): False,
    },
)
