// Runs the report generator below a package.json with "type": "module", as when the
// runfiles tree holds copies and the root package.json is in the bindir above it.
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// The generator is in the runfiles only in a coverage run.
if (process.env.COVERAGE_DIR) {
    const dir = path.join(
        process.env.JS_BINARY__RUNFILES,
        process.env.JS_BINARY__WORKSPACE,
        'js/private/coverage'
    )
    const generators = fs.readdirSync(dir)
    assert.strictEqual(generators.length, 1, `generators: ${generators}`)

    const tmp = fs.mkdtempSync(path.join(process.env.TEST_TMPDIR, 'module-'))
    const generator = path.join(tmp, generators[0])
    const manifest = path.join(tmp, 'manifest.txt')
    fs.copyFileSync(path.join(dir, generators[0]), generator)
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"type": "module"}')
    fs.writeFileSync(manifest, '')
    fs.mkdirSync(path.join(tmp, 'coverage'))

    const { status, error } = spawnSync(
        process.env.JS_BINARY__NODE_BINARY,
        [generator],
        {
            env: {
                ...process.env,
                COVERAGE_DIR: path.join(tmp, 'coverage'),
                COVERAGE_MANIFEST: manifest,
                JS_COVERAGE__RUNFILES: process.env.JS_BINARY__RUNFILES,
                NODE_V8_COVERAGE: '',
            },
            stdio: 'inherit',
        }
    )
    assert.ifError(error)
    assert.strictEqual(status, 0, 'the report generator failed')
}

if (false) {
    console.log('unexecuted line, which pass_merger expects')
}
