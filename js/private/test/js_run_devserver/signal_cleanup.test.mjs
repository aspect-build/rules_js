// Checks that js_run_devserver stops its tool, removes its sandbox and exits
// with 128 + the signal when it is sent SIGTERM (a supervisor such as ibazel
// stopping it) or SIGHUP (the terminal closing), including when the tool does
// not exit on the signal. Only the devserver gets the signal, not its process
// group.
import * as child_process from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const devserver = path.join(
    process.env.JS_BINARY__RUNFILES,
    process.env.JS_BINARY__WORKSPACE,
    'js/private/test/js_run_devserver/signal_cleanup_devserver_/signal_cleanup_devserver'
)

// The devserver under test. It leads its own process group, so a failed check
// can stop it and its tool together.
let running

function fail(message) {
    console.error(`ERROR: ${message}`)
    process.exit(1)
}

process.on('exit', () => {
    if (running && running.exitCode === null && running.signalCode === null) {
        try {
            process.kill(-running.pid, 'SIGKILL')
        } catch (_) {
            // Already gone.
        }
    }
})

function isRunning(pid) {
    try {
        process.kill(pid, 0)
        return true
    } catch (e) {
        return e.code === 'EPERM'
    }
}

async function waitFor(what, timeoutMs, check) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (check()) {
            return
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
    fail(`timed out after ${timeoutMs}ms waiting for ${what}`)
}

async function stopWith(signal, { toolIgnoresSignal = false } = {}) {
    const name = `${signal}${toolIgnoresSignal ? ' (tool ignores it)' : ''}`
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal_cleanup-'))
    const sandboxParent = path.join(dir, 'sandboxes')
    const readyFile = path.join(dir, 'ready.json')

    // The devserver runs as `bazel run` would start it, not as a child of this
    // test's js_binary launcher. Its runfiles are part of this test's.
    const env = Object.fromEntries(
        Object.entries(process.env).filter(
            ([k]) => !k.startsWith('JS_BINARY__') && k !== 'RUNFILES_DIR'
        )
    )
    env.RUNFILES_DIR = process.env.JS_BINARY__RUNFILES
    env.JS_RUN_DEVSERVER_SANDBOX_DIR = sandboxParent
    env.SIGNAL_CLEANUP_READY_FILE = readyFile
    if (toolIgnoresSignal) {
        env.SIGNAL_CLEANUP_IGNORE_SIGNALS = '1'
    }

    const proc = child_process.spawn(devserver, [], {
        detached: true,
        env,
        stdio: ['pipe', 'inherit', 'inherit'],
    })
    running = proc
    let status
    const exited = new Promise((resolve) =>
        proc.on('exit', (code, sig) => resolve((status = { code, sig })))
    )

    await waitFor('the tool to start', 60000, () => {
        if (status) {
            fail(`the devserver exited early with ${JSON.stringify(status)}`)
        }
        return fs.existsSync(readyFile)
    })
    const tool = JSON.parse(fs.readFileSync(readyFile, 'utf-8')).pid
    if (fs.readdirSync(sandboxParent).length !== 1) {
        fail(`expected one sandbox in ${sandboxParent}`)
    }

    const signalled = Date.now()
    proc.kill(signal)
    const { code, sig } = await exited
    const took = Date.now() - signalled
    const want = 128 + os.constants.signals[signal]
    if (code !== want) {
        fail(`${name}: expected exit code ${want}, got ${code} (signal ${sig})`)
    }
    const seen = `${readyFile}.${signal}`
    if (!fs.existsSync(seen)) {
        fail(`${name}: the tool was not passed the signal`)
    }
    if (!JSON.parse(fs.readFileSync(seen, 'utf-8')).sandboxPresent) {
        fail(`${name}: the sandbox was removed before the tool was stopped`)
    }
    const left = fs.readdirSync(sandboxParent)
    if (left.length !== 0) {
        fail(`${name}: sandbox not removed: ${left.join(', ')}`)
    }
    if (isRunning(tool)) {
        fail(`${name}: the tool is still running after the devserver exited`)
    }
    if (toolIgnoresSignal && took < 2000) {
        fail(`${name}: exited after ${took}ms, without waiting for the tool`)
    }
    running = undefined
    fs.rmSync(dir, { force: true, recursive: true })
}

await stopWith('SIGTERM')
await stopWith('SIGHUP')
await stopWith('SIGTERM', { toolIgnoresSignal: true })
