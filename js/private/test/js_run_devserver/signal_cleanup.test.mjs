// Checks that js_run_devserver stops its tool, removes its sandbox and ends by
// the signal when it is sent SIGTERM (a supervisor stopping it) or SIGHUP (the
// terminal closing): sent to the devserver alone, sent to its whole process
// group as ibazel does (the tool must get it once, not twice), and with a tool
// that does not exit on the signal.
import * as child_process from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const devserver = path.join(
    process.env.JS_BINARY__RUNFILES,
    process.env.JS_BINARY__WORKSPACE,
    'js/private/test/js_run_devserver/signal_cleanup_devserver_/signal_cleanup_devserver'
)

// The devserver under test. It leads its own process group, which its tool
// shares, so the test can stop whatever is left of both however it ends.
let running

function fail(message) {
    console.error(`ERROR: ${message}`)
    process.exit(1)
}

process.on('exit', () => {
    if (running) {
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

async function stopWith(
    signal,
    { toGroup = false, toolIgnoresSignal = false } = {}
) {
    const name = [
        signal,
        toGroup ? 'to the process group' : 'to the devserver',
        toolIgnoresSignal ? 'with a tool that ignores it' : '',
    ]
        .filter(Boolean)
        .join(' ')
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal_cleanup-'))
    const sandboxParent = path.join(dir, 'sandboxes')
    const readyFile = path.join(dir, 'ready.json')
    const signalsFile = `${readyFile}.signals`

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
    proc.on('exit', (code, sig) => (status = { code, sig }))

    await waitFor(`${name}: the tool to start`, 60000, () => {
        if (status) {
            fail(`${name}: the devserver exited early with ${JSON.stringify(status)}`)
        }
        return fs.existsSync(readyFile)
    })
    const tool = JSON.parse(fs.readFileSync(readyFile, 'utf-8')).pid
    if (fs.readdirSync(sandboxParent).length !== 1) {
        fail(`${name}: expected one sandbox in ${sandboxParent}`)
    }

    const signalled = Date.now()
    if (toGroup) {
        process.kill(-proc.pid, signal)
    } else {
        proc.kill(signal)
    }
    await waitFor(`${name}: the devserver to exit`, 20000, () => !!status)
    const took = Date.now() - signalled

    if (status.sig !== signal) {
        fail(`${name}: expected the devserver to end by ${signal}, got ${JSON.stringify(status)}`)
    }
    const seen = fs.existsSync(signalsFile)
        ? fs
              .readFileSync(signalsFile, 'utf-8')
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line))
        : []
    if (seen.length !== 1 || seen[0].signal !== signal) {
        fail(`${name}: expected the tool to get ${signal} once, got ${JSON.stringify(seen)}`)
    }
    if (!seen[0].sandboxPresent) {
        fail(`${name}: the sandbox was removed before the tool was stopped`)
    }
    const left = fs.readdirSync(sandboxParent)
    if (left.length !== 0) {
        fail(`${name}: sandbox not removed: ${left.join(', ')}`)
    }
    if (isRunning(tool)) {
        fail(`${name}: the tool is still running after the devserver exited`)
    }
    if (toolIgnoresSignal && took < 4000) {
        fail(`${name}: exited after ${took}ms, without waiting for the tool`)
    }
    running = undefined
    fs.rmSync(dir, { force: true, recursive: true })
}

await stopWith('SIGTERM')
await stopWith('SIGHUP')
await stopWith('SIGTERM', { toGroup: true })
await stopWith('SIGHUP', { toGroup: true })
await stopWith('SIGTERM', { toolIgnoresSignal: true })
