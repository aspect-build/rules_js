// The tool of signal_cleanup_devserver: reports its pid, then runs until it is
// stopped. It records each SIGINT, SIGTERM or SIGHUP it gets, with whether its
// working directory, which is inside the devserver's sandbox, still exists.
// Like a server closing its connections, it takes a moment to shut down after
// the first one (SIGNAL_CLEANUP_SHUTDOWN_MS, default 300ms), then ends by that
// signal; with SIGNAL_CLEANUP_IGNORE_SIGNALS set it keeps running.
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

fs.writeFileSync(`${readyFile}.tmp`, JSON.stringify({ pid: process.pid }))
fs.renameSync(`${readyFile}.tmp`, readyFile)
setInterval(() => {}, 1000)
