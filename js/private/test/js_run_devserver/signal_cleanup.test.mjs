// Checks that js_run_devserver stops its tool, removes its sandbox and ends by
// the signal when it is sent SIGINT (Ctrl+C), SIGTERM (a supervisor stopping
// it) or SIGHUP (the terminal closing): sent to the devserver alone, sent twice,
// sent to its whole process group as a terminal or ibazel does (the tool must
// get it once, not twice), and with a tool that does not exit on the signal.
// Also checks that when the tool dies by a signal on its own, the devserver
// removes its sandbox and ends by that signal, that Ctrl+C in a terminal
// leaves a slow tool to finish its own shutdown, and that a later signal ends
// that wait.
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
    { toolIgnoresSignal = false, toolShutdownMs, inTerminal = false } = {}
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
    run.tool = JSON.parse(fs.readFileSync(readyFile, 'utf-8')).pid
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

// Waits for the devserver to end and checks that it ended by `signal`, left no
// sandbox and no tool. Returns the signals the tool recorded.
async function finish(run, signal) {
    await waitFor(
        `${run.name}: the devserver to exit`,
        20000,
        () => !!run.status && !isRunning(run.devserver)
    )
    // In a terminal, script(1) reports the devserver's end its own way.
    if (run.proc.spawnargs[0] !== 'script' && run.status.sig !== signal) {
        fail(`${run.name}: expected the devserver to end by ${signal}, got ${JSON.stringify(run.status)}`)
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

async function stopWith(
    signal,
    { toGroup = false, twice = false, toolIgnoresSignal = false } = {}
) {
    const name = [
        signal,
        toGroup ? 'to the process group' : 'to the devserver',
        twice ? 'twice' : '',
        toolIgnoresSignal ? 'with a tool that ignores it' : '',
    ]
        .filter(Boolean)
        .join(' ')
    const run = await start(name, { toolIgnoresSignal })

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
    const seen = await finish(run, signal)
    const took = Date.now() - signalled

    if (seen.length !== 1 || seen[0].signal !== signal) {
        fail(`${name}: expected the tool to get ${signal} once, got ${JSON.stringify(seen)}`)
    }
    if (!seen[0].sandboxPresent) {
        fail(`${name}: the sandbox was removed before the tool was stopped`)
    }
    if (toolIgnoresSignal && took < 4000) {
        fail(`${name}: exited after ${took}ms, without waiting for the tool`)
    }
}

// Ctrl+C in a terminal reaches the devserver's whole process group, the tool
// included. A tool that takes longer than TOOL_SIGNAL_DELAY_MS to shut down
// must not get a second SIGINT, which many tools take as "exit now".
async function ctrlCInTerminal() {
    const name = 'Ctrl+C in a terminal'
    const toolShutdownMs = 2000
    const run = await start(name, { toolShutdownMs, inTerminal: true })
    const signalled = Date.now()
    process.kill(-run.group, 'SIGINT')
    const seen = await finish(run, 'SIGINT')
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

// In a terminal, a stop that waits for the tool ends once another signal comes:
// a SIGTERM after a SIGINT sent to the devserver alone (the tool never got
// one), or a second Ctrl+C for a tool that does not exit on SIGINT.
async function laterSignalInTerminal({ secondCtrlC }) {
    const name = secondCtrlC
        ? 'a second Ctrl+C in a terminal, with a tool that ignores it'
        : 'SIGTERM after a SIGINT to the devserver alone in a terminal'
    const run = await start(name, {
        toolIgnoresSignal: secondCtrlC,
        inTerminal: true,
    })
    process.kill(secondCtrlC ? -run.group : run.devserver, 'SIGINT')
    await new Promise((resolve) => setTimeout(resolve, 1000))
    if (!isRunning(run.devserver)) {
        fail(`${name}: the devserver exited without waiting for the tool`)
    }
    if (secondCtrlC) {
        process.kill(-run.group, 'SIGINT')
    } else {
        process.kill(run.devserver, 'SIGTERM')
    }
    const seen = (await finish(run, 'SIGINT')).map((s) => s.signal)
    // A tool that ignores SIGINT gets both Ctrl+Cs from the terminal and one
    // passed on by the devserver once the second bounded the stop, then it is
    // killed.
    const want = secondCtrlC ? ['SIGINT', 'SIGINT', 'SIGINT'] : ['SIGTERM']
    if (JSON.stringify(seen) !== JSON.stringify(want)) {
        fail(`${name}: expected the tool to get ${JSON.stringify(want)}, got ${JSON.stringify(seen)}`)
    }
}

// A SIGINT within REPEAT_SIGINT_MS of the Ctrl+C that started a stop in a
// terminal is that Ctrl+C passed on by a launcher, and must not bound the stop:
// a slow tool gets no SIGINT from the devserver.
async function repeatedSigintInTerminal() {
    const name = 'a SIGINT repeated at once in a terminal'
    const toolShutdownMs = 2000
    const run = await start(name, { toolShutdownMs, inTerminal: true })
    process.kill(-run.group, 'SIGINT')
    await new Promise((resolve) => setTimeout(resolve, 100))
    process.kill(run.devserver, 'SIGINT')
    const seen = (await finish(run, 'SIGINT')).map((s) => s.signal)
    if (JSON.stringify(seen) !== '["SIGINT"]') {
        fail(`${name}: expected the tool to get SIGINT once, got ${JSON.stringify(seen)}`)
    }
}

async function toolDiesBy(signal) {
    const name = `the tool killed by ${signal}`
    const run = await start(name)
    process.kill(run.tool, signal)
    await finish(run, signal)
}

await stopWith('SIGINT')
await stopWith('SIGTERM')
await stopWith('SIGHUP')
await stopWith('SIGINT', { toGroup: true })
await stopWith('SIGTERM', { toGroup: true })
await stopWith('SIGHUP', { toGroup: true })
await stopWith('SIGTERM', { twice: true })
await stopWith('SIGTERM', { toolIgnoresSignal: true })
await toolDiesBy('SIGKILL')
await ctrlCInTerminal()
await laterSignalInTerminal({ secondCtrlC: false })
await laterSignalInTerminal({ secondCtrlC: true })
await repeatedSigintInTerminal()
