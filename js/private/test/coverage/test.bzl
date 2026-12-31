"Helper rule for checking coverage"

load("//js/private:js_binary.bzl", "js_binary_lib")
load("//js/private/coverage:merger.bzl", "coverage_merger")

# _lcov_merger must be a private attribute, so each merger needs its own rule.
def _coverage_test(merger, coverage_report = True):
    attrs = {
        "_lcov_merger": attr.label(
            executable = True,
            default = Label("//js/private/test/coverage:" + merger),
            cfg = "exec",
        ),
    }
    if coverage_report:
        # Generate + stash the report in the test action, the same as js_test.
        attrs["_coverage_report"] = attr.label(
            default = Label("//js/private/coverage:coverage.js"),
            allow_single_file = [".js"],
        )
    return rule(
        implementation = js_binary_lib.implementation,
        attrs = dict(js_binary_lib.attrs, **attrs),
        test = True,
        toolchains = js_binary_lib.toolchains,
    )

coverage_preexisting_test = _coverage_test("preexisting_merger")
coverage_pass_test = _coverage_test("pass_merger")
coverage_keep_profiles_test = _coverage_test("keep_profiles_merger")
coverage_own_files_test = _coverage_test("own_files_merger")
coverage_child_test = _coverage_test("child_merger")
coverage_nested_bin_test = _coverage_test("nested_bin_merger")
coverage_nested_test_test = _coverage_test("nested_test_merger")
coverage_source_map_test = _coverage_test("source_map_merger")
coverage_uncalled_test = _coverage_test("uncalled_merger")
coverage_multi_line_test = _coverage_test("multi_line_merger")
coverage_downleveled_test = _coverage_test("downleveled_merger")
coverage_shared_line_test = _coverage_test("shared_line_merger")
coverage_byte_order_mark_test = _coverage_test("byte_order_mark_merger")
coverage_bundle_test = _coverage_test("bundle_merger")
coverage_checked_in_test = _coverage_test("checked_in_merger")
coverage_transpiled_test = _coverage_test("transpiled_merger")
coverage_extensions_test = _coverage_test("extensions_merger")
coverage_no_report_test = _coverage_test("no_report_merger", coverage_report = False)

def report_merger(name, expected, unexpected = None):
    """A coverage_merger that checks the lines of the report.

    Args:
        name: name of the target
        expected: lines that the report must have
        unexpected: regular expression that no line of the report may match
    """
    assertions = """\
for expected in {}; do
    grep -qxF "$expected" "$COVERAGE_OUTPUT_FILE" || {{
        echo "expected '$expected' in the report, got:" >&2
        cat "$COVERAGE_OUTPUT_FILE" >&2
        exit 1
    }}
done
""".format(" ".join(["'{}'".format(line) for line in expected]))
    if unexpected:
        assertions += """\
! grep -E '{0}' "$COVERAGE_OUTPUT_FILE" >&2 || {{
    echo "expected no line that matches '{0}' in the report, got:" >&2
    cat "$COVERAGE_OUTPUT_FILE" >&2
    exit 1
}}
""".format(unexpected)
    coverage_merger(
        name = name,
        merge_assertions = assertions,
        visibility = ["//visibility:public"],
    )

def _compiled_files_impl(ctx):
    outs = depset(ctx.files.outs)
    return [
        DefaultInfo(files = outs, runfiles = ctx.runfiles(transitive_files = outs)),
        coverage_common.instrumented_files_info(ctx, source_attributes = ["srcs"], extensions = ["ts"]),
    ]

# Like ts_project: the sources are in the coverage manifest but not in the runfiles.
compiled_files = rule(
    implementation = _compiled_files_impl,
    attrs = {
        "srcs": attr.label_list(allow_files = True),
        "outs": attr.label_list(allow_files = True),
    },
)
