// Checks that js_run_devserver stops its tool, removes its sandbox and ends by
// the signal when it is sent SIGINT (Ctrl+C), SIGTERM (a supervisor stopping
// it) or SIGHUP (the terminal closing): sent to the devserver alone (the tool
// gets it from the devserver after STOP_SIGNAL_DELAY_MS), sent twice, sent to
// its whole process group as a terminal or ibazel does (the tool must get it
// once, not twice, even when it takes seconds to shut down), with a tool that
// does not exit on the signal (it is killed), and with a tool whose child does
// not (the child is killed too). Also checks how the devserver ends when the
// tool ends on its own: by SIGKILL, with 128 plus the signal's number for a
// crash's SIGABRT, and with the tool's exit code.
import * as child_process from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const devserver = path.join(
    process.env.JS_BINARY__RUNFILES,
    process.env.JS_BINARY__WORKSPACE,
    'js/private/test/js_run_devserver/signal_cleanup_devserver_/signal_cleanup_devserver'
)

// The process groups of the devserver under test and its tool, so the test can
// stop whatever is left of them however it ends.
let runningGroups = []

function stopRunning() {
    for (const group of runningGroups) {
        try {
            process.kill(-group, 'SIGKILL')
        } catch (_) {
            // Already gone.
        }
    }
}

function fail(message) {
    console.error(`ERROR: ${message}`)
    process.exit(1)
}

process.on('exit', stopRunning)
// Bazel ends a test that times out with SIGTERM, which skips 'exit'.
process.on('SIGTERM', () => fail('stopped by SIGTERM'))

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

function psField(field, pid) {
    return Number(
        child_process
            .execFileSync('ps', ['-o', `${field}=`, '-p', String(pid)])
            .toString()
            .trim()
    )
}

// Starts a devserver and waits for its tool. Returns what the checks need.
// With `inTerminal`, the devserver runs in a terminal of its own, made by
// script(1), and leads that terminal's foreground process group.
async function start(
    name,
    {
        toolIgnoresSignal = false,
        toolShutdownMs,
        toolChild = false,
        toolExitCode,
        inTerminal = false,
    } = {}
) {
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
    if (toolShutdownMs !== undefined) {
        env.SIGNAL_CLEANUP_SHUTDOWN_MS = String(toolShutdownMs)
    }
    if (toolChild) {
        env.SIGNAL_CLEANUP_CHILD = '1'
    }
    if (toolExitCode !== undefined) {
        env.SIGNAL_CLEANUP_EXIT_CODE = String(toolExitCode)
    }

    const [command, args] = !inTerminal
        ? [devserver, []]
        : os.platform() === 'darwin'
          ? ['script', ['-q', '/dev/null', devserver]]
          : ['script', ['-q', '-e', '-c', `'${devserver}'`, '/dev/null']]
    const proc = child_process.spawn(command, args, {
        detached: true,
        env,
        // script(1) fails on a stdin that is a socket, as a pipe from node is.
        stdio: [inTerminal ? 'ignore' : 'pipe', 'inherit', 'inherit'],
    })
    runningGroups = [proc.pid]
    const run = { name, dir, sandboxParent, readyFile, proc, status: null }
    proc.on('exit', (code, sig) => (run.status = { code, sig }))

    await waitFor(`${name}: the tool to start`, 60000, () => {
        if (run.status) {
            fail(`${name}: the devserver exited early with ${JSON.stringify(run.status)}`)
        }
        return fs.existsSync(readyFile)
    })
    const ready = JSON.parse(fs.readFileSync(readyFile, 'utf-8'))
    run.tool = ready.pid
    run.toolChild = ready.child
    run.group = psField('pgid', run.tool)
    // The tool's parent. In a terminal it can differ from the group leader:
    // Linux's script(1) runs the command through a shell.
    run.devserver = psField('ppid', run.tool)
    runningGroups.push(run.group)
    if (fs.readdirSync(sandboxParent).length !== 1) {
        fail(`${name}: expected one sandbox in ${sandboxParent}`)
    }
    return run
}

// Waits for the devserver to end and checks that it ended with `want`
// (`{sig}` or `{code}`), left no sandbox and no tool. Returns the signals the
// tool recorded.
async function finish(run, want) {
    await waitFor(
        `${run.name}: the devserver to exit`,
        30000,
        () => !!run.status && !isRunning(run.devserver)
    )
    // In a terminal, script(1) reports the devserver's end its own way.
    if (
        run.proc.spawnargs[0] !== 'script' &&
        (run.status.sig !== (want.sig ?? null) ||
            run.status.code !== (want.code ?? null))
    ) {
        fail(`${run.name}: expected the devserver to end with ${JSON.stringify(want)}, got ${JSON.stringify(run.status)}`)
    }
    const left = fs.readdirSync(run.sandboxParent)
    if (left.length !== 0) {
        fail(`${run.name}: sandbox not removed: ${left.join(', ')}`)
    }
    if (isRunning(run.tool)) {
        fail(`${run.name}: the tool is still running after the devserver exited`)
    }
    const signalsFile = `${run.readyFile}.signals`
    const seen = fs.existsSync(signalsFile)
        ? fs
              .readFileSync(signalsFile, 'utf-8')
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line))
        : []
    runningGroups = []
    fs.rmSync(run.dir, { force: true, recursive: true })
    return seen
}

// The delays in js_run_devserver.mjs: after the signal that starts a stop, a
// tool still running gets that signal from the devserver, then is killed.
const STOP_SIGNAL_DELAY_MS = 5000
const STOP_KILL_DELAY_MS = 10000

async function stopWith(
    signal,
    {
        toGroup = false,
        twice = false,
        toolIgnoresSignal = false,
        toolShutdownMs,
    } = {}
) {
    const name = [
        signal,
        toGroup ? 'to the process group' : 'to the devserver',
        twice ? 'twice' : '',
        toolIgnoresSignal ? 'with a tool that ignores it' : '',
        toolShutdownMs ? `with a tool that takes ${toolShutdownMs}ms to stop` : '',
    ]
        .filter(Boolean)
        .join(' ')
    const run = await start(name, { toolIgnoresSignal, toolShutdownMs })

    const signalled = Date.now()
    if (toGroup) {
        process.kill(-run.proc.pid, signal)
    } else {
        run.proc.kill(signal)
        if (twice) {
            await new Promise((resolve) => setTimeout(resolve, 100))
            run.proc.kill(signal)
        }
    }
    const seen = await finish(run, { sig: signal })
    const took = Date.now() - signalled

    if (seen.length !== 1 || seen[0].signal !== signal) {
        fail(`${name}: expected the tool to get ${signal} once, got ${JSON.stringify(seen)}`)
    }
    if (!seen[0].sandboxPresent) {
        fail(`${name}: the sandbox was removed before the tool was stopped`)
    }
    // Sent to the devserver alone, the signal reaches the tool only from the
    // devserver.
    if (!toGroup && took < STOP_SIGNAL_DELAY_MS) {
        fail(`${name}: exited after ${took}ms, before the devserver passed the signal on`)
    }
    if (toolIgnoresSignal && took < STOP_KILL_DELAY_MS) {
        fail(`${name}: exited after ${took}ms, before the tool was killed`)
    }
}

// A tool whose child ignores the signal, as the program a launcher or a wrapper
// script runs could: the tool exits, and its child is killed before the sandbox
// is removed.
async function toolChildIgnoresSignal() {
    const name = 'SIGTERM to the process group, with a tool whose child ignores it'
    const run = await start(name, { toolChild: true })
    const signalled = Date.now()
    process.kill(-run.proc.pid, 'SIGTERM')
    await finish(run, { sig: 'SIGTERM' })
    const took = Date.now() - signalled
    if (isRunning(run.toolChild)) {
        fail(`${name}: the tool's child is still running after the devserver exited`)
    }
    if (took < STOP_KILL_DELAY_MS) {
        fail(`${name}: exited after ${took}ms, before the tool's child was killed`)
    }
}

// Ctrl+C in a terminal reaches the devserver's whole process group, the tool
// included. A tool that takes seconds to shut down must not get a second
// SIGINT, which many tools take as "exit now".
async function ctrlCInTerminal() {
    const name = 'Ctrl+C in a terminal'
    const toolShutdownMs = 2000
    const run = await start(name, { toolShutdownMs, inTerminal: true })
    const signalled = Date.now()
    process.kill(-run.group, 'SIGINT')
    const seen = await finish(run, { sig: 'SIGINT' })
    const took = Date.now() - signalled
    if (seen.length !== 1 || seen[0].signal !== 'SIGINT') {
        fail(`${name}: expected the tool to get SIGINT once, got ${JSON.stringify(seen)}`)
    }
    if (!seen[0].sandboxPresent) {
        fail(`${name}: the sandbox was removed before the tool was stopped`)
    }
    if (took < toolShutdownMs) {
        fail(`${name}: exited after ${took}ms, before the tool finished`)
    }
}

// A SIGINT sent to the devserver alone in a terminal (an IDE's stop button, or
// a process manager running in a pty) reaches the tool from the devserver, and
// the devserver ends.
async function sigintToDevserverInTerminal() {
    const name = 'SIGINT to the devserver alone in a terminal'
    const run = await start(name, { inTerminal: true })
    const signalled = Date.now()
    process.kill(run.devserver, 'SIGINT')
    const seen = (await finish(run, { sig: 'SIGINT' })).map((s) => s.signal)
    const took = Date.now() - signalled
    if (JSON.stringify(seen) !== '["SIGINT"]') {
        fail(`${name}: expected the tool to get SIGINT once, got ${JSON.stringify(seen)}`)
    }
    if (took < STOP_SIGNAL_DELAY_MS) {
        fail(`${name}: exited after ${took}ms, before the devserver passed the signal on`)
    }
}

// A second Ctrl+C reaches a tool that does not exit on SIGINT from the
// terminal; the devserver passes on the first one too, then kills the tool.
async function secondCtrlCInTerminal() {
    const name = 'a second Ctrl+C in a terminal, with a tool that ignores it'
    const run = await start(name, { toolIgnoresSignal: true, inTerminal: true })
    process.kill(-run.group, 'SIGINT')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    process.kill(-run.group, 'SIGINT')
    const seen = (await finish(run, { sig: 'SIGINT' })).map((s) => s.signal)
    const want = ['SIGINT', 'SIGINT', 'SIGINT']
    if (JSON.stringify(seen) !== JSON.stringify(want)) {
        fail(`${name}: expected the tool to get ${JSON.stringify(want)}, got ${JSON.stringify(seen)}`)
    }
}

// A SIGINT that follows the terminal's Ctrl+C, as a launcher that runs node as
// a child passes it on, is ignored: a slow tool gets SIGINT once.
async function repeatedSigintInTerminal() {
    const name = 'a SIGINT repeated at once in a terminal'
    const toolShutdownMs = 2000
    const run = await start(name, { toolShutdownMs, inTerminal: true })
    process.kill(-run.group, 'SIGINT')
    await new Promise((resolve) => setTimeout(resolve, 100))
    process.kill(run.devserver, 'SIGINT')
    const seen = (await finish(run, { sig: 'SIGINT' })).map((s) => s.signal)
    if (JSON.stringify(seen) !== '["SIGINT"]') {
        fail(`${name}: expected the tool to get SIGINT once, got ${JSON.stringify(seen)}`)
    }
}

async function toolDiesBy(signal, want) {
    const name = `the tool killed by ${signal}`
    const run = await start(name)
    process.kill(run.tool, signal)
    await finish(run, want)
}

async function toolExitsWith(code) {
    const run = await start(`the tool exiting with ${code}`, {
        toolExitCode: code,
    })
    await finish(run, { code })
}

await stopWith('SIGINT')
await stopWith('SIGTERM')
await stopWith('SIGHUP')
await stopWith('SIGINT', { toGroup: true })
await stopWith('SIGTERM', { toGroup: true })
await stopWith('SIGHUP', { toGroup: true })
// ibazel signals the group, and its pipe is the devserver's stdin.
await stopWith('SIGINT', { toGroup: true, toolShutdownMs: 2000 })
await stopWith('SIGTERM', { twice: true })
await stopWith('SIGTERM', { toolIgnoresSignal: true })
await toolChildIgnoresSignal()
await toolDiesBy('SIGKILL', { sig: 'SIGKILL' })
await toolDiesBy('SIGABRT', { code: 128 + os.constants.signals.SIGABRT })
await toolExitsWith(3)
await ctrlCInTerminal()
await sigintToDevserverInTerminal()
await secondCtrlCInTerminal()
await repeatedSigintInTerminal()
