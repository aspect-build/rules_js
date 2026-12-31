#!/usr/bin/env bash
# The hub repository's <package repo>__links.bzl must stay identical to the package's
# __links//:defs.bzl, apart from how npm_package_target names the package repository.
set -o errexit -o nounset

status=0
while [ $# -gt 0 ]; do
    hub="$1"
    links="$2"
    shift 2
    if ! diff -u \
        <(grep -v '^ *npm_package_target = ' "$links") \
        <(grep -v '^ *npm_package_target = ' "$hub"); then
        echo "FAIL: $hub differs from $links" >&2
        status=1
    fi
done
exit $status
