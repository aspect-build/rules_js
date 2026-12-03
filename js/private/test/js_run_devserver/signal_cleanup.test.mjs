// Checks that js_run_devserver removes its sandbox and stops its tool when it is
// sent SIGTERM (a supervisor such as ibazel stopping it) or SIGHUP (the terminal
// closing). Only the devserver gets the signal, not its process group.
import * as child_process from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const devserver = path.join(
    process.env.JS_BINARY__RUNFILES,
    process.env.JS_BINARY__WORKSPACE,
    'js/private/test/js_run_devserver/signal_cleanup_devserver_/signal_cleanup_devserver'
)

function fail(message) {
    console.error(`ERROR: ${message}`)
    process.exit(1)
}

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

async function stopWith(signal) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signal_cleanup-'))
    const sandboxParent = path.join(dir, 'sandboxes')
    const readyFile = path.join(dir, 'ready.json')

    // The devserver runs as `bazel run` would start it, not as a child of this
    // test's js_binary launcher.
    const env = Object.fromEntries(
        Object.entries(process.env).filter(
            ([k]) => !k.startsWith('JS_BINARY__') && k !== 'RUNFILES_DIR'
        )
    )
    env.JS_RUN_DEVSERVER_SANDBOX_DIR = sandboxParent
    env.SIGNAL_CLEANUP_READY_FILE = readyFile

    const proc = child_process.spawn(devserver, [], {
        env,
        stdio: ['pipe', 'inherit', 'inherit'],
    })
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
    process.on('exit', () => isRunning(tool) && process.kill(tool, 'SIGKILL'))
    if (fs.readdirSync(sandboxParent).length !== 1) {
        fail(`expected one sandbox in ${sandboxParent}`)
    }

    proc.kill(signal)
    const { code, sig } = await exited
    const want = 128 + os.constants.signals[signal]
    if (code !== want) {
        fail(`${signal}: expected exit code ${want}, got ${code} (signal ${sig})`)
    }
    const left = fs.readdirSync(sandboxParent)
    if (left.length !== 0) {
        fail(`${signal}: sandbox not removed: ${left.join(', ')}`)
    }
    await waitFor(`the tool to stop after ${signal}`, 10000, () => !isRunning(tool))
    fs.rmSync(dir, { force: true, recursive: true })
}

await stopWith('SIGTERM')
await stopWith('SIGHUP')
