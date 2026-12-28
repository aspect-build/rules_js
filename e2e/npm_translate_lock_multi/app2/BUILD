load("@app2_npm//:defs.bzl", "npm_link_all_packages")
load("@app2_npm//app2:mkdirp/package_json.bzl", mkdirp = "bin")
load("@app2_npm//app2:semver/package_json.bzl", semver = "bin")
load("@bazel_skylib//rules:build_test.bzl", "build_test")
load("@bazel_skylib//rules:diff_test.bzl", "diff_test")
load("@bazel_skylib//rules:write_file.bzl", "write_file")

npm_link_all_packages()

build_test(
    name = "test",
    targets = [
        ":node_modules",
        ":semver",
    ],
)

# app2_npm uses app1_npm's package repository of semver, which app1 has only as a dependency of make-dir.
semver.semver_binary(name = "semver")

mkdirp.mkdirp_binary(name = "mkdirp")

genquery(
    name = "mkdirp_data",
    expression = "labels(data, //app2:mkdirp)",
    scope = [":mkdirp"],
)

write_file(
    name = "mkdirp_data_expected",
    out = "mkdirp_data_expected.txt",
    content = [
        "//app2:.aspect_rules_js/node_modules/mkdirp@1.0.4",
        "",
    ],
)

diff_test(
    name = "mkdirp_store_test",
    file1 = ":mkdirp_data",
    file2 = ":mkdirp_data_expected",
)
