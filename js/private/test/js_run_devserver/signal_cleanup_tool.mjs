// The tool of signal_cleanup_devserver: reports its pid, then runs until it is
// stopped. It records each SIGINT, SIGTERM or SIGHUP it gets, with whether its
// working directory, which is inside the devserver's sandbox, still exists.
// Like a server closing its connections, it takes a moment to shut down after
// the first one (SIGNAL_CLEANUP_SHUTDOWN_MS, default 300ms), then ends by that
// signal; with SIGNAL_CLEANUP_IGNORE_SIGNALS set it keeps running.
//
// With SIGNAL_CLEANUP_CHILD set, it first starts a child that ignores those
// signals, as a program a launcher runs could, and reports the child's pid too.
// With SIGNAL_CLEANUP_EXIT_CODE set, it exits with that code a second after
// reporting.
import * as child_process from 'node:child_process'
import * as fs from 'node:fs'

const readyFile = process.env.SIGNAL_CLEANUP_READY_FILE
const cwd = process.cwd()
const SHUTDOWN_MS = Number(process.env.SIGNAL_CLEANUP_SHUTDOWN_MS || 300)
let stopping = false

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
        fs.appendFileSync(
            `${readyFile}.signals`,
            JSON.stringify({ signal, sandboxPresent: fs.existsSync(cwd) }) +
                '\n'
        )
        if (stopping || process.env.SIGNAL_CLEANUP_IGNORE_SIGNALS) {
            return
        }
        stopping = true
        setTimeout(() => {
            process.removeAllListeners(signal)
            process.kill(process.pid, signal)
        }, SHUTDOWN_MS)
    })
}

const ready = { pid: process.pid }
if (process.env.SIGNAL_CLEANUP_CHILD) {
    const childReady = `${readyFile}.child`
    const child = child_process.spawn(
        process.execPath,
        [
            '-e',
            `for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => {})
require('node:fs').writeFileSync(${JSON.stringify(childReady)}, '')
setInterval(() => {}, 1000)`,
        ],
        { stdio: 'ignore' }
    )
    while (!fs.existsSync(childReady)) {
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
    ready.child = child.pid
}

fs.writeFileSync(`${readyFile}.tmp`, JSON.stringify(ready))
fs.renameSync(`${readyFile}.tmp`, readyFile)
if (process.env.SIGNAL_CLEANUP_EXIT_CODE) {
    setTimeout(
        () => process.exit(Number(process.env.SIGNAL_CLEANUP_EXIT_CODE)),
        1000
    )
}
setInterval(() => {}, 1000)
