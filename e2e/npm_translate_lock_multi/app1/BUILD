load("@app1_npm//:defs.bzl", "npm_link_all_packages")
load("@app1_npm//app1:mkdirp/package_json.bzl", mkdirp = "bin")
load("@bazel_skylib//rules:build_test.bzl", "build_test")
load("@bazel_skylib//rules:diff_test.bzl", "diff_test")
load("@bazel_skylib//rules:write_file.bzl", "write_file")

npm_link_all_packages()

build_test(
    name = "test",
    targets = [":node_modules"],
)

mkdirp.mkdirp_binary(name = "mkdirp")

# app1_npm and app2_npm share the package repository of mkdirp, but each hub's `bin` must run it
# from the package store of its own app.
genquery(
    name = "mkdirp_data",
    expression = "labels(data, //app1:mkdirp)",
    scope = [":mkdirp"],
)

write_file(
    name = "mkdirp_data_expected",
    out = "mkdirp_data_expected.txt",
    content = [
        "//app1:.aspect_rules_js/node_modules/mkdirp@1.0.4",
        "",
    ],
)

diff_test(
    name = "mkdirp_store_test",
    file1 = ":mkdirp_data",
    file2 = ":mkdirp_data_expected",
)
