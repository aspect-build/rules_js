// Runs nested_test_child, a js_test whose launcher enables the reporter again. It shares
// this test's COVERAGE_DIR, so only this outermost process may report.
const assert = require('node:assert')
const path = require('node:path')

const child = path.join(
    process.env.JS_BINARY__RUNFILES,
    process.env.JS_BINARY__WORKSPACE,
    process.env.NESTED_TEST
)
const { status, error } = require('node:child_process').spawnSync(child, [], {
    stdio: 'inherit',
})

assert.ifError(error)
assert.strictEqual(status, 0, 'nested_test_child failed')
