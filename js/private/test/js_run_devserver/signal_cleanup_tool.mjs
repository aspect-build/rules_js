// The tool of signal_cleanup_devserver: reports its pid and working directory,
// which is inside the devserver's sandbox, then runs until it is stopped.
import * as fs from 'node:fs'

const readyFile = process.env.SIGNAL_CLEANUP_READY_FILE
fs.writeFileSync(`${readyFile}.tmp`, JSON.stringify({ pid: process.pid }))
fs.renameSync(`${readyFile}.tmp`, readyFile)
setInterval(() => {}, 1000)
