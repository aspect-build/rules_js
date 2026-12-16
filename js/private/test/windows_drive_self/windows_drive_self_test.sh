#!/usr/bin/env bash

# Runs the launcher's runfiles lookup as Git Bash runs it on Windows, with neither
# TEST_SRCDIR nor RUNFILES_MANIFEST_FILE set, so that it falls back to $0. A bazel_lib
# .bat launcher passes $0 as a drive path such as D:/a/b/app.sh.

set -o errexit -o nounset -o pipefail

snippet="$PWD/$1"

# The lookup runs in a scratch directory: the test's own working directory is in a
# runfiles tree, which the launcher would pick for a relative $0.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir "$work/bin" "$work/cwd"
printf '#!/bin/sh\necho MINGW64_NT-10.0-26100\n' >"$work/bin/uname"
chmod +x "$work/bin/uname"

# Prints the RUNFILES the launcher finds when it runs as $1.
runfiles_for() {
    (
        cd "$work/cwd"
        env -u TEST_SRCDIR -u RUNFILES_DIR -u RUNFILES_MANIFEST_FILE PATH="$work/bin:$PATH" \
            bash -c 'log_fatal() { echo "$@" >&2; }; source "$1"; echo "$RUNFILES"' "$1" "$snippet"
    )
}

expect() {
    local got
    got="$(runfiles_for "$1")"
    if [ "$got" != "$2" ]; then
        printf 'FAIL: with $0=%s, RUNFILES is %s, want %s\n' "$1" "$got" "$2" >&2
        exit 1
    fi
}

expect "D:/a/b/app.runfiles/_main/app.sh" "/d/a/b/app.runfiles"
expect "/d/a/b/app.runfiles/_main/app.sh" "/d/a/b/app.runfiles"
expect "a/b/app.runfiles/_main/app.sh" "$work/cwd/a/b/app.runfiles"
