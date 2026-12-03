// The tool of signal_cleanup_devserver: reports its pid, then runs until it is
// stopped. When the devserver passes SIGTERM or SIGHUP on, it records whether its
// working directory, which is inside the devserver's sandbox, still exists, then
// exits, or keeps running when SIGNAL_CLEANUP_IGNORE_SIGNALS is set.
import * as fs from 'node:fs'

const readyFile = process.env.SIGNAL_CLEANUP_READY_FILE
const cwd = process.cwd()

function writeAtomically(file, data) {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data))
    fs.renameSync(`${file}.tmp`, file)
}

for (const signal of ['SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
        writeAtomically(`${readyFile}.${signal}`, {
            sandboxPresent: fs.existsSync(cwd),
        })
        if (!process.env.SIGNAL_CLEANUP_IGNORE_SIGNALS) {
            process.exit(0)
        }
    })
}

writeAtomically(readyFile, { pid: process.pid })
setInterval(() => {}, 1000)
