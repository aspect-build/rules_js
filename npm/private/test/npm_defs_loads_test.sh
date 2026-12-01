#!/usr/bin/env bash
# Loading @npm//:defs.bzl must not fetch one __links repository per npm package,
# so it loads each package's links code from the hub repository instead.
set -o errexit -o nounset

defs_bzl="$1"

if grep -n '^load("@[^"]*__links//' "$defs_bzl"; then
    echo "FAIL: $defs_bzl loads from __links repositories" >&2
    exit 1
fi

if ! grep -q '^load("//:[^"]*__links\.bzl"' "$defs_bzl"; then
    echo "FAIL: $defs_bzl does not load any links code from the hub repository" >&2
    exit 1
fi
