#!/usr/bin/env bash
set -o errexit -o nounset -o pipefail

# Runs the js_binary $1 with only RUNFILES_MANIFEST_FILE set, pointing at a
# manifest that is not next to a runfiles tree, so the launcher has to build one.
binary="$PWD/$1"
manifest="$TEST_TMPDIR/custom_manifest"
# The sandbox does not stage the test's own manifest, so write one from its
# runfiles tree.
(cd "$TEST_SRCDIR" && find . \( -type l -o -type f \) -print) | while IFS= read -r path; do
    printf '%s %s\n' "${path#./}" "$(readlink -f "$TEST_SRCDIR/$path")"
done >"$manifest"
relative_manifest="$TEST_TMPDIR/relative_manifest"
cp "$manifest" "$relative_manifest"
# An empty file, a symlink whose relative target is not in the manifest, and a
# line Bazel escapes because its key has a space and its target a backslash.
printf '%s\n' '_main/runfiles/empty_file ' '_main/runfiles/dangling missing' ' _main/runfiles/with\sspace /nonexistent/back\bslash' >>"$manifest"

unset TEST_SRCDIR RUNFILES_DIR RUNFILES_MANIFEST_FILE

fail() {
    echo "FAIL: $1" >&2
    exit 1
}

# Without arguments the binary only loads @bazel/runfiles from the tree. With
# arguments it would resolve them through RUNFILES_MANIFEST_FILE, which
# @bazel/runfiles does without the repository mapping, so `examples/...` paths
# cannot resolve from any manifest.
run() {
    local out
    out=$(RUNFILES_MANIFEST_FILE="$1" "$binary")
    [ "$out" = "[]" ] || fail "unexpected output: $out"
}

# Prints the runfiles trees and fails unless there are $1 of them.
trees() {
    local trees=("$TEST_TMPDIR"/js_binary_runfiles.*/*)
    [ ${#trees[@]} -eq "$1" ] && [ -d "${trees[0]}" ] || fail "expected $1 runfiles trees, found: ${trees[*]}"
    printf '%s\n' "${trees[@]}"
}

run "$manifest"
tree=$(trees 1)
[ "$(cat "$tree/_main/runfiles/test_fixture.md")" = "$(cat "$PWD/runfiles/test_fixture.md")" ] ||
    fail "test_fixture.md is missing from the runfiles tree"
[ -f "$tree/_main/runfiles/empty_file" ] && [ ! -L "$tree/_main/runfiles/empty_file" ] && [ ! -s "$tree/_main/runfiles/empty_file" ] ||
    fail "empty_file is not an empty regular file"
[ "$(readlink "$tree/_main/runfiles/with space")" = '/nonexistent/back\slash' ] ||
    fail "escaped entry was not unescaped"
[ "$(readlink "$tree/_main/runfiles/dangling")" = 'missing' ] || fail "dangling symlink was not made"

# A second launch with the same manifest reuses the tree.
touch "$tree/reused"
run "$manifest"
[ "$(trees 1)" = "$tree" ] && [ -e "$tree/reused" ] || fail "runfiles tree was not reused"

# A tree that lost files and its completion mark, as to a cleaner of temporary
# files, is rebuilt.
rm -rf "${tree:?}/_main" "$tree/.js_binary_runfiles_complete"
run "$manifest"
[ "$(trees 1)" = "$tree" ] && [ -f "$tree/_main/runfiles/empty_file" ] && [ ! -e "$tree/reused" ] ||
    fail "partial runfiles tree was not rebuilt"

# A changed manifest at the same path gets a new tree, and the old one is kept
# for processes that may still use it.
printf '%s\n' '_main/runfiles/other_empty_file ' >>"$manifest"
run "$manifest"
all_trees=$(trees 2)
new_tree=$(grep -vxF "$tree" <<<"$all_trees")
[ -f "$new_tree/_main/runfiles/other_empty_file" ] && [ -d "$tree/_main" ] ||
    fail "runfiles tree was not rebuilt for a changed manifest"

# A line whose key unescapes to nothing is rejected, and leaves nothing behind.
bad_manifest="$TEST_TMPDIR/bad_manifest"
printf '%s\n' '  /nonexistent/target' >"$bad_manifest"
if RUNFILES_MANIFEST_FILE="$bad_manifest" "$binary"; then
    fail "a manifest line with an empty key was accepted"
fi
[ "$(trees 2)" = "$all_trees" ] || fail "a failed launch left a runfiles tree behind"

# Bazel writes the relative target of an unresolved symlink as it is, and may
# list the symlink before its target. Windows does not make a symlink to a path
# that does not exist, so run with an ln that refuses one too.
relative_tmp="$TEST_TMPDIR/relative"
mkdir -p "$relative_tmp/bin"
cat >"$relative_tmp/bin/ln" <<EOF
#!/usr/bin/env bash
# Called as \`ln -s target link\` or \`ln -s target... dir/\`.
link="\${!#}"
dir=.
[[ "\$link" != */* ]] || dir="\${link%/*}"
for target in "\${@:2:\$#-2}"; do
    [[ "\$target" == /* ]] || target="\$dir/\$target"
    if [ ! -e "\$target" ]; then
        echo "ln: \$target does not exist" >&2
        exit 1
    fi
done
exec "$(command -v ln)" "\$@"
EOF
chmod +x "$relative_tmp/bin/ln"
# `a` leads to a file through a later symlink, and `cli` through a later symlink
# to a directory.
printf '%s\n' '_main/runfiles/a/fixture ../b/fixture' '_main/runfiles/b/fixture ../c' \
    '_main/runfiles/bin/cli ../dep/test_fixture.md' \
    "_main/runfiles/c $PWD/runfiles/test_fixture.md" "_main/runfiles/dep $PWD/runfiles" >>"$relative_manifest"
PATH="$relative_tmp/bin:$PATH" TEST_TMPDIR="$relative_tmp" run "$relative_manifest"
relative_tree=$(echo "$relative_tmp"/js_binary_runfiles.*/*)
[ "$(readlink "$relative_tree/_main/runfiles/a/fixture")" = '../b/fixture' ] || fail "a relative target was changed"
for link in a/fixture bin/cli; do
    [ "$(cat "$relative_tree/_main/runfiles/$link")" = "$(cat "$PWD/runfiles/test_fixture.md")" ] ||
        fail "$link does not lead to its file in the runfiles tree"
done
