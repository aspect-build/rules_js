import * as path from 'node:path';
import * as perf_hooks from 'node:perf_hooks';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as child_process from 'node:child_process';
import * as crypto from 'node:crypto';
import * as readline from 'node:readline';
import * as net from 'node:net';

/**
 * An implementation of the aspect watch protocol for communicating with a host
 * such as aspect-cli.
 */
var MessageType;
(function (MessageType) {
    MessageType["CYCLE"] = "CYCLE";
    MessageType["CYCLE_RESET"] = "CYCLE_RESET";
    MessageType["CYCLE_FAILED"] = "CYCLE_FAILED";
    MessageType["CYCLE_COMPLETED"] = "CYCLE_COMPLETED";
    MessageType["NEGOTIATE"] = "NEGOTIATE";
    MessageType["NEGOTIATE_RESPONSE"] = "NEGOTIATE_RESPONSE";
    MessageType["CAPS"] = "CAPS";
    MessageType["CAPS_RESPONSE"] = "CAPS_RESPONSE";
    MessageType["EXIT"] = "EXIT";
})(MessageType || (MessageType = {}));
// Environment constants
const { JS_BINARY__LOG_DEBUG: JS_BINARY__LOG_DEBUG$1 } = process.env;
// The message framing delimiter byte.
const NEWLINE = '\n'.charCodeAt(0);
function selectVersion(versions) {
    if (versions.includes(3)) {
        return 3;
    }
    if (versions.includes(1)) {
        return 1;
    }
    if (versions.includes(0)) {
        return 0;
    }
    throw new Error(`No supported protocol versions: ${versions.join(', ')}`);
}
class AspectWatchProtocol {
    constructor(socketFile) {
        this._version = -1;
        // Single persistent reader state: partial trailing line, parsed but
        // unconsumed messages, the pending _receive() and the terminal error.
        this._readTail = Buffer.alloc(0);
        this._received = [];
        this._receiver = null;
        this._terminated = null;
        this.socketFile = socketFile;
        this.connection = new net.Socket({});
        // Propagate connection errors to a configurable callback
        this._error = console.error;
        // A single persistent reader for the lifetime of the connection so
        // messages are framed correctly and never dropped between receives.
        this.connection.on('data', (data) => this._dataReceived(data));
        this.connection.on('error', (err) => this._terminate(err));
        this.connection.on('close', () => this._terminate(new Error('watch protocol connection closed')));
    }
    /**
     * Establish a connection to the Aspect Watcher server and complete the initial
     * handshake + negotiation.
     */
    async connect(requestedCaps = {}) {
        await new Promise((resolve, reject) => {
            // Initial connection + success vs failure
            this.connection.once('error', reject);
            try {
                this.connection.connect(this.socketFile, () => {
                    this.connection.off('error', reject);
                    resolve();
                });
            }
            catch (err) {
                this.connection.off('error', reject);
                reject(err);
            }
        });
        const { versions } = await this._receive(MessageType.NEGOTIATE);
        const version = selectVersion(versions);
        await this._send(MessageType.NEGOTIATE_RESPONSE, { version });
        this._version = version;
        if (version >= 1) {
            await this._send(MessageType.CAPS, {
                caps: requestedCaps,
            });
            const { caps: actualCaps } = await this._receive(MessageType.CAPS_RESPONSE);
            if (JS_BINARY__LOG_DEBUG$1) {
                console.log('AspectWatchProtocol[connect]: negotiated capabilities:', actualCaps);
            }
        }
        return this;
    }
    /**
     * Disconnect and close all connections from the Aspect Watcher server.
     */
    async disconnect() {
        if (this.connection.writable) {
            try {
                await this._send(MessageType.EXIT, {});
            }
            catch (e) {
                if (JS_BINARY__LOG_DEBUG$1) {
                    console.log('AspectWatchProtocol[disconnect]: failed to send EXIT message:', e);
                }
            }
            await new Promise((resolve) => this.connection.end(resolve));
            this.connection.destroy();
        }
        return this;
    }
    /**
     * @param callback Callback to be invoked on error.
     */
    onError(callback) {
        this._error = callback;
    }
    /**
     * @param callback Callback to be invoked on each cycle message.
     */
    onCycle(callback) {
        this._cycle = callback;
    }
    /**
     * Wait for the first cycle to complete. This is useful to ensure that the initial
     * build has completed before proceeding.
     */
    async awaitFirstCycle() {
        await this.cycle(true);
    }
    /**
     * Continue to listen for cycle messages and invoke the registered callback until
     * the connection is closed or an error occurs.
     */
    async cycle(once) {
        do {
            // Only receive cycle messages, forever up until the connection is closed.
            // Connection errors will propagate.
            const msg = await this._receive();
            // The server is shutting down; end the cycle loop cleanly.
            if (msg.kind === MessageType.EXIT) {
                return;
            }
            if (msg.kind !== MessageType.CYCLE &&
                msg.kind !== MessageType.CYCLE_RESET) {
                throw new Error(`Expected CYCLE or CYCLE_RESET, got ${msg.kind}`);
            }
            const cycleMsg = msg;
            // Invoke the cycle callback while recording+logging errors
            let cycleError = null;
            try {
                await this._cycle(cycleMsg);
            }
            catch (e) {
                this._error((cycleError = e));
            }
            // Respond with COMPLETE or FAILED for this cycle.
            // Connection errors will propagate.
            if (cycleError) {
                await this._send(MessageType.CYCLE_FAILED, {
                    cycle_id: cycleMsg.cycle_id,
                    description: cycleError.message,
                });
            }
            else {
                await this._send(MessageType.CYCLE_COMPLETED, {
                    cycle_id: cycleMsg.cycle_id,
                });
            }
        } while (!once && this.connection.readable && this.connection.writable);
    }
    // Split the byte stream into newline-delimited JSON messages, delivering
    // them to the pending _receive() or queueing them until one arrives.
    _dataReceived(data) {
        const buf = this._readTail.length
            ? Buffer.concat([this._readTail, data])
            : data;
        let start = 0;
        for (let nl = buf.indexOf(NEWLINE, start); nl !== -1; nl = buf.indexOf(NEWLINE, start)) {
            const line = buf.subarray(start, nl).toString().trim();
            start = nl + 1;
            if (!line) {
                continue;
            }
            let msg;
            try {
                msg = JSON.parse(line);
            }
            catch (e) {
                this._terminate(new Error(`Failed to parse watch protocol message: ${e}`));
                this.connection.destroy();
                return;
            }
            if (this._receiver) {
                const receiver = this._receiver;
                this._receiver = null;
                receiver.resolve(msg);
            }
            else {
                this._received.push(msg);
            }
        }
        // Copy the partial trailing line so the full chunk can be released.
        this._readTail =
            start < buf.length
                ? Buffer.from(buf.subarray(start))
                : Buffer.alloc(0);
    }
    // Fail the pending _receive() and all future receives, e.g. on socket error or close.
    _terminate(err) {
        if (this._terminated) {
            return;
        }
        this._terminated = err;
        if (this._receiver) {
            const receiver = this._receiver;
            this._receiver = null;
            receiver.reject(err);
        }
    }
    async _receive(type = null) {
        let msg;
        if (this._received.length > 0) {
            msg = this._received.shift();
        }
        else if (this._terminated) {
            throw this._terminated;
        }
        else if (this._receiver) {
            throw new Error('Concurrent _receive() calls are not supported');
        }
        else {
            msg = await new Promise((resolve, reject) => {
                this._receiver = { resolve, reject };
            });
        }
        if (type && msg.kind !== type) {
            throw new Error(`Expected message kind ${type}, got ${msg.kind}`);
        }
        return msg;
    }
    async _send(type, data) {
        await new Promise((resolve, reject) => {
            try {
                this.connection.write(JSON.stringify(Object.assign({ kind: type }, data)) + '\n', function (err) {
                    if (err) {
                        reject(err);
                    }
                    else {
                        resolve();
                    }
                });
            }
            catch (err) {
                reject(err);
            }
        });
    }
}

// Environment constants
const {
    JS_BINARY__EXECROOT,
    JS_BINARY__BINDIR,
    JS_BINARY__WORKSPACE,
    JS_BINARY__RUNFILES,
    JS_BINARY__LOG_DEBUG,
    JS_BINARY__PATCH_NODE_FS,
} = process.env;

const RUNFILES_ROOT = path.join(JS_BINARY__RUNFILES, JS_BINARY__WORKSPACE);

// Globals
const syncedTime = new Map();
const syncedChecksum = new Map();
const mkdirs = new Set();

// What syncPackageStore last placed at each node_modules entry in the sandbox: the target of a
// link, or the inode and ctime of the copied file or directory.
const packageStoreSynced = new Map();

// When true the package store is materialized inside the sandbox and node_modules symlinks are
// pointed at it instead of at the execroot. syncPackageStore syncs every node_modules entry. Set
// from the rule config in main().
//
// This relies on the node fs patches: they make lstat report the runfiles entries of the package
// store as the directories they link to. Only the relative node_modules links between packages
// remain symlinks.
let sandboxPackageStore = false;

// The tool's child process, stopped with the devserver on SIGINT, SIGTERM or
// SIGHUP.
let toolProcess;

// Removes the sandbox; set by onProcessEnd.
let cleanUp = () => {};

// Set once SIGINT, SIGTERM or SIGHUP starts a stop, which then ends the
// devserver (see onProcessEnd).
let stopping = false;

// How long after the signal that starts a stop the devserver passes that signal
// on to a tool still running (Ctrl+C in a terminal, or a supervisor such as
// ibazel, signals the whole process group, so the tool has usually had it
// already), kills the tool and its descendants, and stops waiting for them.
const STOP_SIGNAL_DELAY_MS = 5000;
const STOP_KILL_DELAY_MS = 10000;
const STOP_GIVE_UP_MS = 11000;

// Signals the devserver ends by when its tool does. For any other, such as a
// crash's SIGSEGV or SIGABRT, it exits with 128 plus the signal's number: it
// did not crash itself, and must not dump core.
const RERAISED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'];

// Ensure that a directory exists. If it has not been previously created or does not exist then it
// creates the directory, first recursively ensuring that its parent directory exists. Intentionally
// synchronous to avoid race conditions between async promises. If we use `await fs.promises.mkdir(p)`
// then you could end up calling it twice in two different promises which
// would error on the 2nd call. This is because `if (!fs.existsSync(p))` followed by
// `await fs.promises.mkdir(p)` is not atomic so both promises can enter into the condition before
// either calls `mkdir`.
function mkdirpSync(p) {
    if (!p) {
        return
    }
    if (mkdirs.has(p)) {
        return
    }

    fs.mkdirSync(p, { recursive: true });

    do {
        mkdirs.add(p);
    } while (!mkdirs.has((p = path.dirname(p))))
}

// Determines if a file path refers to a node module.
// See js/private/test/js_run_devserver/js_run_devserver.spec.mjs for examples.
function isNodeModulePath(p) {
    const parentDir = path.dirname(p);
    const parentDirName = path.basename(parentDir);

    if (parentDirName === 'node_modules') {
        // unscoped module like 'lodash'
        return true
    } else if (parentDirName.startsWith('@')) {
        // scoped module like '@babel/core'
        const parentParentDir = path.dirname(parentDir);
        return path.basename(parentParentDir) === 'node_modules'
    }
    return false
}

// Determines if a file path is a 1p dep in the package store.
// See js/private/test/js_run_devserver/js_run_devserver.spec.mjs for examples.
function is1pPackageStoreDep(p) {
    // unscoped1p: https://regex101.com/r/hBR08J/1
    const unscoped1p =
        /^.+\/\.aspect_rules_js\/([^@\/]+)@0\.0\.0\/node_modules\/\1$/;
    // scoped1p: https://regex101.com/r/bWS7Hl/1
    const scoped1p =
        /^.+\/\.aspect_rules_js\/@([^@+\/]+)\+([^@+\/]+)@0\.0\.0\/node_modules\/@\1\/\2$/;
    return unscoped1p.test(p) || scoped1p.test(p)
}

// Determines if a file path is anywhere under a node_modules tree, including paths such as
// node_modules/.bin/next and files within the contents of a package, which isNodeModulePath does
// not match since it only matches the package directory itself.
// See js/private/test/js_run_devserver/js_run_devserver.spec.mjs for examples.
function isUnderNodeModules(p) {
    return /(^|\/)node_modules\//.test(p)
}

// Applies the settings from the rule config that change how files are synced.
function applyConfig(config, patchNodeFs = JS_BINARY__PATCH_NODE_FS) {
    sandboxPackageStore = config.package_store_mode === 'sandbox';
    if (sandboxPackageStore && (!patchNodeFs || patchNodeFs === '0')) {
        throw new Error(
            'package_store_mode = "sandbox" requires the node fs patches, which are disabled: by patch_node_fs = False, by JS_BINARY__PATCH_NODE_FS=0, or on Windows, where they are always disabled'
        )
    }
}

// Utility function to retry an async operation with backoff
async function withRetry(
    operation,
    description,
    maxRetries = 3,
    initialDelay = 100
) {
    let retries = maxRetries;
    let delay = initialDelay;
    while (retries > 0) {
        try {
            return await operation()
        } catch (e) {
            if (e.code === 'ENOENT' && retries > 1) {
                retries--;
                console.error(
                    `Retrying ${description} in ${delay}ms (${retries} attempts remaining)`
                );
                await new Promise((resolve) => setTimeout(resolve, delay));
                delay += initialDelay;
                continue
            }
            console.error(
                `Failed ${description} after all retries: ${e.message}`
            );
            throw e
        }
    }
}

// Hashes a file using a read stream. Based on https://github.com/kodie/md5-file.
async function generateChecksum(p) {
    return withRetry(
        () =>
            new Promise((resolve, reject) => {
                const output = crypto.createHash('md5');
                const input = fs.createReadStream(p);
                input.on('error', reject);
                output.once('readable', () => {
                    resolve(output.read().toString('hex'));
                });
                input.pipe(output);
            }),
        `generateChecksum for ${p}`
    )
}

// Converts a chdir value, which names a path in the output tree, to one relative to the root of
// the custom sandbox. The sandbox mirrors the runfiles tree, where an external repository is a
// top-level directory beside the main one rather than under "external/".
function sandboxRelativeChdir(chdir) {
    if (!chdir) {
        return ''
    }
    return chdir.startsWith('external/')
        ? '../' + chdir.slice('external/'.length)
        : chdir
}

// The directory in which the sandbox is created: the OS temp dir by default. JS_RUN_DEVSERVER_SANDBOX_DIR
// moves it elsewhere; placing it on the same filesystem as the execroot may allow package-store files
// to use copy-on-write clones rather than full copies. The result is always absolute, since sandbox
// symlinks are created with targets inside the sandbox and a relative target would resolve from the
// directory of the link instead.
function sandboxParentDir(
    dir = process.env.JS_RUN_DEVSERVER_SANDBOX_DIR
) {
    return path.resolve(dir || os.tmpdir())
}

// Converts a size in bytes to a human readable friendly number such as "24 KiB"
function friendlyFileSize(bytes) {
    if (!bytes) {
        return '0 B'
    }
    const e = Math.floor(Math.log(bytes) / Math.log(1024));
    if (e == 0) {
        return `${bytes} B`
    }
    return (
        (bytes / Math.pow(1024, Math.min(e, 5))).toFixed(1) +
        ' ' +
        ' KMGTP'.charAt(Math.min(e, 5)) +
        'iB'
    )
}

async function syncSymlink(file, src, dst, sandbox, exists) {
    let symlinkMeta = '';
    if (isNodeModulePath(file)) {
        let linkPath = await fs.promises.readlink(src);
        const linkAbs = path.resolve(path.dirname(src), linkPath);
        linkPath = path.relative(src, linkAbs) || '.';
        // Special case for 1p node_modules symlinks
        const maybe1pSync = path.join(sandbox, file, linkPath);
        if (fs.existsSync(maybe1pSync)) {
            src = maybe1pSync;
            symlinkMeta = '1p';
        }
        if (!symlinkMeta) {
            // Special case for node_modules symlinks where we should _not_ symlink to the runfiles but rather
            // the bin copy of the symlink to avoid finding npm packages in multiple node_modules trees
            const maybeBinSrc = path.join(
                JS_BINARY__EXECROOT,
                JS_BINARY__BINDIR,
                file
            );
            if (fs.existsSync(maybeBinSrc)) {
                src = maybeBinSrc;
                symlinkMeta = 'bazel-out';
            }
        }
    }
    if (JS_BINARY__LOG_DEBUG) {
        console.error(
            `Syncing symlink ${file}${symlinkMeta ? ` (${symlinkMeta})` : ''}`
        );
    }
    if (exists) {
        await fs.promises.unlink(dst);
    } else {
        // Intentionally synchronous; see comment on mkdirpSync
        mkdirpSync(path.dirname(dst));
    }
    await fs.promises.symlink(src, dst);
    return 1
}

async function syncDirectory(file, src, sandbox, writePerm) {
    if (JS_BINARY__LOG_DEBUG) {
        console.error(`Syncing directory ${file}...`);
    }
    const contents = await fs.promises.readdir(src);
    return (
        await Promise.all(
            contents.map(
                async (entry) =>
                    await syncRecursive(
                        file + path.sep + entry,
                        undefined,
                        sandbox,
                        writePerm
                    )
            )
        )
    ).reduce((s, t) => s + t, 0)
}

async function syncFile(file, src, dst, exists, lstat, writePerm) {
    if (JS_BINARY__LOG_DEBUG) {
        console.error(
            `Syncing file ${file}${
                lstat ? ' (' + friendlyFileSize(lstat.size) + ')' : ''
            })`
        );
    }
    if (exists) {
        await fs.promises.unlink(dst);
    } else {
        // Intentionally synchronous; see comment on mkdirpSync
        mkdirpSync(path.dirname(dst));
    }

    await withRetry(
        () => fs.promises.copyFile(src, dst),
        `copyFile from ${src} to ${dst}`
    );

    if (writePerm) {
        const s = await fs.promises.stat(dst);
        const mode = s.mode | fs.constants.S_IWUSR;
        if (JS_BINARY__LOG_DEBUG) {
            console.error(
                `Adding write permissions to file ${file}: ${(
                    mode & parseInt('777', 8)
                ).toString(8)}`
            );
        }
        await fs.promises.chmod(dst, mode);
    }
    return 1
}

// Recursively copies a file, symlink or directory to a destination. If the file has been previously
// synced it is only re-copied if the file's last modified time has changed since the last time that
// file was copied. Symlinks are not copied but instead a symlink is created under the destination
// pointing to the source symlink.
async function syncRecursive(file, _, sandbox, writePerm) {
    const src = RUNFILES_ROOT + path.sep + file;
    const dst = sandbox + path.sep + file;

    try {
        const lstat = await withRetry(
            () => fs.promises.lstat(src),
            `lstat for ${src}`
        );
        const last = syncedTime.get(file);
        if (!lstat.isDirectory() && last && lstat.mtimeMs == last) {
            // this file is already up-to-date
            if (JS_BINARY__LOG_DEBUG) {
                console.error(
                    `Skipping file ${file} since its timestamp has not changed`
                );
            }
            return 0
        }
        const exists = syncedTime.has(file) || fs.existsSync(dst);
        syncedTime.set(file, lstat.mtimeMs);
        if (lstat.isSymbolicLink()) {
            return syncSymlink(file, src, dst, sandbox, exists)
        } else if (lstat.isDirectory()) {
            return syncDirectory(file, src, sandbox, writePerm)
        } else {
            const lastChecksum = syncedChecksum.get(file);
            const checksum = await generateChecksum(src);
            if (lastChecksum && checksum == lastChecksum) {
                // the file contents have not changed since the last sync
                if (JS_BINARY__LOG_DEBUG) {
                    console.error(
                        `Skipping file ${file} since contents have not changed`
                    );
                }
                return 0
            }
            syncedChecksum.set(file, checksum);

            return syncFile(file, src, dst, exists, lstat, writePerm)
        }
    } catch (e) {
        console.error(e);
        console.trace();
        process.exit(1);
    }
}

// Delete files from sandbox
async function deleteFiles(previousFiles, updatedFiles, sandbox) {
    const startTime = perf_hooks.performance.now();

    const deletions = [];

    // Remove files that were previously synced but are no longer in the updated list of files to sync
    const updatedFilesSet = new Set();
    for (const [f] of updatedFiles) {
        updatedFilesSet.add(f);
    }
    for (const [f] of previousFiles) {
        if (updatedFilesSet.has(f)) {
            continue
        }

        console.error(`Deleting ${f}`);

        // clear any matching files or files rooted at this folder from the
        // syncedTime and syncedChecksum maps
        const fSlash = f + '/';
        for (const k of syncedTime.keys()) {
            if (k == f || k.startsWith(fSlash)) {
                syncedTime.delete(k);
            }
        }
        for (const k of syncedChecksum.keys()) {
            if (k == f || k.startsWith(fSlash)) {
                syncedChecksum.delete(k);
            }
        }

        // clear mkdirs if we have deleted any files so we re-populate on next sync
        mkdirs.clear();

        const rmPath = path.join(sandbox, f);
        deletions.push(
            fs.promises
                .rm(rmPath, { recursive: true, force: true })
                .catch((e) =>
                    console.error(
                        `An error has occurred while deleting the synced file ${rmPath}. Error: ${e}`
                    )
                )
        );
    }

    await Promise.all(deletions);

    var endTime = perf_hooks.performance.now();

    const totalDeleted = deletions.length;
    if (totalDeleted > 0) {
        console.error(
            `${totalDeleted} file${totalDeleted > 1 ? 's' : ''}/folder${
                totalDeleted > 1 ? 's' : ''
            } deleted in ${Math.round(endTime - startTime)} ms`
        );
    }
}

// Sync list of files to the sandbox
async function syncFiles(files, sandbox, writePerm, doSync) {
    console.error(`+ Syncing ${files.length} files & folders...`);
    const startTime = perf_hooks.performance.now();

    // Partition files into node_modules and non-node_modules files
    const packageStore1pDeps = [];
    const otherNodeModulesFiles = [];
    const otherFiles = [];
    for (const fileInfo of files) {
        const file = fileInfo[0];
        if (isNodeModulePath(file)) {
            // Node module file
            if (is1pPackageStoreDep(file)) {
                // 1p package store dep
                packageStore1pDeps.push(fileInfo);
            } else {
                // Other node_modules file
                otherNodeModulesFiles.push(fileInfo);
            }
        } else {
            otherFiles.push(fileInfo);
        }
    }

    // Sync non-node_modules files first since syncing 1p js_library linked node_modules symlinks
    // requires the files they point to be in place.
    if (JS_BINARY__LOG_DEBUG && otherFiles.length > 0) {
        console.error(
            `+ Syncing ${otherFiles.length} non-node_modules files & folders...`
        );
    }

    let totalSynced = (
        await Promise.all(
            otherFiles.map(async ([file, isDirectory]) => {
                return await doSync(file, isDirectory, sandbox, writePerm)
            })
        )
    ).reduce((s, t) => s + t, 0);

    // Sync first-party package store files before other node_modules files since correctly syncing
    // direct 1p node_modules symlinks depends on checking if the package store synced files exist.
    if (JS_BINARY__LOG_DEBUG && packageStore1pDeps.length > 0) {
        console.error(
            `+ Syncing ${packageStore1pDeps.length} first party package store dep(s)`
        );
    }

    totalSynced += (
        await Promise.all(
            packageStore1pDeps.map(async ([file, isDirectory]) => {
                return await doSync(file, isDirectory, sandbox, writePerm)
            })
        )
    ).reduce((s, t) => s + t, 0);

    // Finally sync all remaining node_modules files
    if (JS_BINARY__LOG_DEBUG && otherNodeModulesFiles.length > 0) {
        console.error(
            `+ Syncing ${otherNodeModulesFiles.length} other node_modules files`
        );
    }

    totalSynced += (
        await Promise.all(
            otherNodeModulesFiles.map(async ([file, isDirectory]) => {
                return await doSync(file, isDirectory, sandbox, writePerm)
            })
        )
    ).reduce((s, t) => s + t, 0);

    var endTime = perf_hooks.performance.now();
    console.error(
        `${totalSynced} file${
            totalSynced > 1 ? 's' : ''
        } synced in ${Math.round(endTime - startTime)} ms`
    );
}

// Reads the list of files to sync. A path can be listed more than once, by different artifacts with
// the same short path. It is kept once, since concurrent syncs of one path race on the same
// destination.
async function readEntries(entriesPath) {
    const entries = await fs.promises.readFile(entriesPath).then(JSON.parse);
    return [...new Map(entries.map((e) => [e[0], e])).values()]
}

// In sandbox package store mode, the node_modules entries are synced by syncPackageStore rather than
// with the other files.
function withoutPackageStore(files) {
    return sandboxPackageStore
        ? files.filter(([f]) => !isUnderNodeModules(f))
        : files
}

// Syncs the node_modules entries in sandbox package store mode. Bazel replaces a package rather than
// changing it in place, so its copy is up-to-date while the inode and ctime of its source are
// unchanged, and is replaced as a whole otherwise. A link keeps its relative target, so it points
// inside the sandbox wherever its target is synced.
async function syncPackageStore(files, sandbox, writePerm) {
    if (!sandboxPackageStore) {
        return
    }
    const startTime = perf_hooks.performance.now();

    const entries = files.filter(([f]) => isUnderNodeModules(f));
    const current = new Set(entries.map(([f]) => f));
    const removed = [...packageStoreSynced.keys()].filter(
        (f) => !current.has(f)
    );
    await Promise.all(
        removed.map((f) => {
            console.error(`Deleting ${f}`);
            packageStoreSynced.delete(f);
            return fs.promises.rm(path.join(sandbox, f), {
                recursive: true,
                force: true,
            })
        })
    );

    const links = [];
    const synced = (
        await Promise.all(
            entries.map(([f]) =>
                syncPackageStoreEntry(f, sandbox, writePerm, links)
            )
        )
    ).reduce((s, t) => s + t, 0);
    for (const f of links) {
        if (!fs.existsSync(path.join(sandbox, f))) {
            console.error(
                `WARNING: ${f} links to a path that is not in the js_run_devserver sandbox`
            );
        }
    }

    const endTime = perf_hooks.performance.now();
    if (synced > 0 || removed.length > 0) {
        console.error(
            `${synced} node_modules entries synced and ${
                removed.length
            } deleted in ${Math.round(endTime - startTime)} ms`
        );
    }
}

async function syncPackageStoreEntry(file, sandbox, writePerm, links) {
    const src = RUNFILES_ROOT + path.sep + file;
    const dst = sandbox + path.sep + file;
    const lstat = await withRetry(
        () => fs.promises.lstat(src),
        `lstat for ${src}`
    );

    const linkTarget =
        lstat.isSymbolicLink() && (await sandboxLinkTarget(src));
    const synced = linkTarget || `${lstat.ino}:${lstat.ctimeMs}`;
    if (packageStoreSynced.get(file) === synced) {
        return 0
    }

    if (JS_BINARY__LOG_DEBUG) {
        console.error(`Syncing node_modules entry ${file}`);
    }
    // Copy beside dst and swap the copies, so that the entry is only missing between two renames.
    const tmp = `${dst}.js_run_devserver-new`;
    const old = `${dst}.js_run_devserver-old`;
    await Promise.all(
        [tmp, old].map((p) =>
            fs.promises.rm(p, { recursive: true, force: true })
        )
    );
    await fs.promises.mkdir(path.dirname(dst), { recursive: true });
    if (linkTarget) {
        await fs.promises.symlink(linkTarget, tmp);
        links.push(file);
    } else {
        await copyTree(src, tmp, writePerm);
    }
    await fs.promises.rename(dst, old).catch((e) => {
        if (e.code !== 'ENOENT') throw e
    });
    await fs.promises.rename(tmp, dst);
    await fs.promises.rm(old, { recursive: true, force: true });
    packageStoreSynced.set(file, synced);
    return 1
}

// The target for the sandbox copy of a runfiles link: the same relative target, which keeps
// realpath() of the link inside the sandbox root as bundlers that enforce a project-root boundary
// (e.g. Turbopack) require. A target outside the runfiles tree is kept absolute.
async function sandboxLinkTarget(src) {
    const target = path.resolve(
        path.dirname(src),
        await fs.promises.readlink(src)
    );
    const fromRoot = path.relative(JS_BINARY__RUNFILES, target);
    if (fromRoot === '..' || fromRoot.startsWith('..' + path.sep)) {
        return target
    }
    return path.relative(path.dirname(src), target) || '.'
}

// Copies a file, or a directory with its contents. Files are copy-on-write clones where the
// filesystem supports it. Unlike a hardlink, both forms create a new inode, so a devserver can chmod
// or modify the sandbox file without mutating the Bazel output.
async function copyTree(src, dst, writePerm) {
    const lstat = await fs.promises.lstat(src);
    if (lstat.isDirectory()) {
        await fs.promises.mkdir(dst);
        await Promise.all(
            (await fs.promises.readdir(src)).map((e) =>
                copyTree(path.join(src, e), path.join(dst, e), writePerm)
            )
        );
    } else if (lstat.isSymbolicLink()) {
        await fs.promises.symlink(await fs.promises.readlink(src), dst);
    } else {
        await fs.promises.copyFile(src, dst, fs.constants.COPYFILE_FICLONE);
        if (writePerm) {
            await fs.promises.chmod(dst, lstat.mode | fs.constants.S_IWUSR);
        }
    }
}

function isWindowsScript(tool) {
    const toolExtension = path.extname(tool);
    const isScriptFile = toolExtension === '.bat' || toolExtension === '.cmd';
    return isScriptFile && os.platform() === 'win32'
}

async function main(args, sandbox, config) {
    console.error(
        `\n\nStarting js_run_devserver ${process.env.JS_BINARY__TARGET}`
    );

    const entriesPath = path.join(RUNFILES_ROOT, args[1]);

    applyConfig(config);

    const cwd = path.join(sandbox, sandboxRelativeChdir(config.chdir));

    const tool = config.tool
        ? path.join(RUNFILES_ROOT, config.tool)
        : config.command;

    const toolArgs = args.slice(2);

    console.error(`Running '${tool} ${toolArgs.join(' ')}' in ${cwd}\n\n`);

    const env = {
        ...process.env,
        BAZEL_BINDIR: '.', // no load bearing but it may be depended on by users
        JS_BINARY__NO_CD_BINDIR: '1',
    };

    if (config.use_execroot_entry_point) {
        // Configure a potential js_binary tool to use the execroot entry_point.
        // js_run_devserver is a special case where we need to set the BAZEL_BINDIR
        // to determine the execroot entry point but since the tool is running
        // in a custom sandbox we don't want to cd into the BAZEL_BINDIR in the launcher
        // (JS_BINARY__NO_CD_BINDIR is set above)
        env['JS_BINARY__USE_EXECROOT_ENTRY_POINT'] = '1';
        env['BAZEL_BINDIR'] = config.bazel_bindir;
        if (config.allow_execroot_entry_point_with_no_copy_data_to_bin) {
            env[
                'JS_BINARY__ALLOW_EXECROOT_ENTRY_POINT_WITH_NO_COPY_DATA_TO_BIN'
            ] = '1';
        }
    }

    let exit;
    if (process.env.ABAZEL_WATCH_SOCKET_FILE) {
        exit = await runWatchProtocol(
            config,
            entriesPath,
            sandbox,
            cwd,
            tool,
            toolArgs,
            env
        );
    } else {
        exit = await runIBazelProtocol(
            config,
            entriesPath,
            sandbox,
            cwd,
            tool,
            toolArgs,
            env
        );
    }

    if (stopping) {
        // The stop that a signal started ends the devserver once the tool's
        // descendants are gone too.
        return
    }
    if (exit.signal) {
        console.error(`child tool process was killed by ${exit.signal}`);
    } else {
        console.error(`child tool process exited with code ${exit.code}`);
    }
    end(exit);
}

async function runIBazelProtocol(
    config,
    entriesPath,
    sandbox,
    cwd,
    tool,
    toolArgs,
    env
) {
    const files = await readEntries(entriesPath);
    await syncFiles(
        withoutPackageStore(files),
        sandbox,
        config.grant_sandbox_write_permissions,
        syncRecursive
    );
    await syncPackageStore(
        files,
        sandbox,
        config.grant_sandbox_write_permissions
    );

    return new Promise((resolve) => {
        const proc = child_process.spawn(tool, toolArgs, {
            cwd: cwd,
            env: env,

            // `.cmd` and `.bat` are always executed in a shell on windows
            // and require the flag to be set per CVE-2024-27980
            shell: isWindowsScript(tool),

            // Pipe stdin data to the child process rather than simply letting
            // the child process inherit the stream and consume the data itself.
            // If the child process consumes the data itself, then ibazel's
            // messages like "IBAZEL_BUILD_COMPLETED SUCCESS" won't be seen by
            // this 'js_run_devserver' process. Furthermore, we want to sync the
            // files to the js_run_devserver's custom sandbox before alerting
            // the child process of a successful build to allow it to read the
            // latest files. This solves: https://github.com/aspect-build/rules_js/issues/1242
            stdio: ['pipe', 'inherit', 'inherit'],
        });
        toolProcess = proc;

        proc.on('close', (code, signal) => resolve({ code, signal }));

        // Process stdin data in order using a promise chain.
        let syncing = Promise.resolve();
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', (line) => {
            syncing = syncing.then(() => processChunk(line));
        });

        async function processChunk(chunk) {
            try {
                const chunkString = chunk.toString();
                if (chunkString.includes('IBAZEL_BUILD_COMPLETED SUCCESS')) {
                    if (JS_BINARY__LOG_DEBUG) {
                        console.error('IBAZEL_BUILD_COMPLETED SUCCESS');
                    }

                    // Wait for the sync to be complete before writing to
                    // stdin of the child process
                    await ibazelBuildCompleted(config, entriesPath, sandbox);
                } else if (chunkString.includes('IBAZEL_BUILD_STARTED')) {
                    if (JS_BINARY__LOG_DEBUG) {
                        console.error('IBAZEL_BUILD_STARTED');
                    }
                }

                // Forward stdin to the subprocess. See comment about
                // https://github.com/aspect-build/rules_js/issues/1242 where
                // `proc` is spawned
                await new Promise((resolve) => {
                    // note: ignoring error - if this write to stdin fails,
                    // it's probably okay. Can add error handling later if needed
                    proc.stdin.write(chunk, resolve);
                });
            } catch (e) {
                console.error(
                    `An error has occurred while incrementally syncing files. Error: ${e}`
                );
                process.exit(1);
            }
        }
    })
}

async function ibazelBuildCompleted(config, entriesPath, sandbox) {
    const oldFiles = config.previous_files || [];

    // Re-parse the config file to get the latest list of data files to copy
    const allFiles = await readEntries(entriesPath);
    const updatedDataFiles = withoutPackageStore(allFiles);

    // Await promises to catch any exceptions
    await Promise.all([
        // Remove files that were previously synced but are no longer in the updated list of files to sync
        deleteFiles(oldFiles, updatedDataFiles, sandbox),

        // Sync changed files
        syncFiles(
            updatedDataFiles,
            sandbox,
            config.grant_sandbox_write_permissions,
            syncRecursive
        ),
    ]);
    await syncPackageStore(
        allFiles,
        sandbox,
        config.grant_sandbox_write_permissions
    );

    // The latest state of copied data files
    config.previous_files = updatedDataFiles;
}

async function runWatchProtocol(
    config,
    entriesPath,
    sandbox,
    cwd,
    tool,
    toolArgs,
    env
) {
    // Configure the watch protocol
    const w = new AspectWatchProtocol(process.env.ABAZEL_WATCH_SOCKET_FILE);
    w.onError((err) =>
        console.error(
            `js_run_devserver[WATCH]: error received from aspect watch server: `,
            err
        )
    );
    w.onCycle(watchProtocolCycle.bind(null, config, entriesPath, sandbox));

    // Connect to the watch protocol server and begin listening for cycles
    await w.connect();

    console.error(
        `js_run_devserver[WATCH]: Connected to aspect watch server at ${w.socketFile}`
    );

    await w.awaitFirstCycle();

    console.error(`js_run_devserver[WATCH]: Initialized sandbox ${sandbox}`);

    // Start the child process async *after* establishing the connection
    const procPromise = new Promise((resolve) => {
        const proc = child_process.spawn(tool, toolArgs, {
            cwd,
            env,

            // `.cmd` and `.bat` are always executed in a shell on windows
            // and require the flag to be set per CVE-2024-27980
            shell: isWindowsScript(tool),

            stdio: 'inherit',
        });
        toolProcess = proc;
        proc.on('close', (code, signal) => resolve({ code, signal }));
    });

    // Run until either the child process exits or the watch protocol connection is closed.
    await Promise.any([procPromise, w.cycle()]);

    // Close the watch protocol connection, return the process exit code
    try {
        await w.disconnect();
    } catch (_) {
        // Ignore errors on disconnect, the connection may have already been closed
        // by the child process or the watch protocol server.
    }
    return await procPromise
}

async function watchProtocolCycle(config, entriesPath, sandbox, cycle) {
    // Re-parse the config file to get the latest list of data files to copy
    const allFiles = await readEntries(entriesPath);
    const newFiles = withoutPackageStore(allFiles);

    const oldFiles = config.previous_files || [];
    config.previous_files = newFiles;

    // Re-sync everything by default
    let filesToSync = newFiles;
    let toDelete = oldFiles;
    let toKeep = newFiles;
    let doSync = syncRecursive;

    // For CYCLE message we have more informatino about what changed and can do minimal syncing.
    if (cycle.kind == MessageType.CYCLE) {
        filesToSync = newFiles.filter(([f]) =>
            cycle.sources.hasOwnProperty(`${JS_BINARY__WORKSPACE}/${f}`)
        );
        toDelete = [];
        for (const l in cycle.sources) {
            if (cycle.sources[l] === null) {
                toDelete.push([
                    l.slice(JS_BINARY__WORKSPACE.length + 1),
                    /*isDirectory=*/ false,
                ]);
            }
        }
        toDelete = withoutPackageStore(toDelete);
        toKeep = [];
        doSync = cycleSyncRecurse.bind(null, cycle);
    }

    await Promise.all([
        deleteFiles(toDelete, toKeep, sandbox),
        syncFiles(
            filesToSync,
            sandbox,
            config.grant_sandbox_write_permissions,
            doSync
        ),
    ]);
    await syncPackageStore(
        allFiles,
        sandbox,
        config.grant_sandbox_write_permissions
    );
}

async function cycleSyncRecurse(cycle, file, isDirectory, sandbox, writePerm) {
    const src = RUNFILES_ROOT + path.sep + file;
    const dst = sandbox + path.sep + file;

    // Assume it exists if it has been synced before.
    const exists = syncedTime.has(file);

    // Assume it was updated 'now()' since we know it changed
    // TODO: potentially fetch mtime from cycle.sources[src].mtime?
    syncedTime.set(file, Date.now());

    const srcRunfilesPath = JS_BINARY__WORKSPACE + path.sep + file;
    const srcRunfilesInfo = cycle.sources[srcRunfilesPath];

    // The cycleSyncRecurse function should only be called for files directly from the CYCLE event.
    if (!srcRunfilesInfo) {
        throw new Error(`File ${srcRunfilesPath} is not in the cycle sources`)
    }

    if (srcRunfilesInfo.is_symlink) {
        return syncSymlink(file, src, dst, sandbox, exists)
    }

    if (isDirectory) {
        return syncDirectory(file, src, sandbox, writePerm)
    } else {
        return syncFile(file, src, dst, exists, null, writePerm)
    }
}
(async () => {
    if (process.env.__RULES_JS_UNIT_TEST__)
        // short-circuit for unit tests
        return
    let sandbox;

    // Callback to cleanup the sandbox if it exists, once and only once.
    onProcessEnd(() => sandbox && removeSandbox(sandbox) && (sandbox = null));

    try {
        const sandboxParent = sandboxParentDir();
        // Intentionally synchronous; see comment on mkdirpSync
        mkdirpSync(sandboxParent);
        sandbox = await fs.promises.mkdtemp(
            path.join(sandboxParent, 'js_run_devserver-')
        );
        const sandboxMain = path.join(sandbox, JS_BINARY__WORKSPACE);

        // Read before the first mkdirp below, which needs config.chdir.
        const args = process.argv.slice(2);
        const config = JSON.parse(
            await fs.promises.readFile(path.join(RUNFILES_ROOT, args[0]))
        );

        // Intentionally synchronous; see comment on mkdirpSync
        mkdirpSync(path.join(sandboxMain, sandboxRelativeChdir(config.chdir)));
        await main(args, sandboxMain, config);
    } catch (e) {
        console.error(e);
        process.exit(1);
    }
})();

function removeSandbox(sandbox) {
    try {
        if (sandbox) {
            console.error(`Deleting js_run_devserver sandbox at ${sandbox}...`);

            // Must be synchronous when invoked from process exit handler
            fs.rmSync(sandbox, { force: true, recursive: true });
        }
    } catch (e) {
        console.error(
            `An error has occurred while removing the sandbox folder at ${sandbox}. Error: ${e}`
        );
        return false
    }
    return true
}

function onProcessEnd(callback) {
    cleanUp = callback;

    // node process exit
    process.on('exit', callback);

    // Ctrl+C sends SIGINT, a supervisor such as ibazel stops the devserver with
    // SIGTERM, and closing the terminal sends SIGHUP. Node exits on SIGTERM and
    // SIGHUP without emitting 'exit', and a listener keeps it running on any of
    // them, so stop the tool first (it runs inside the sandbox), then clean up and
    // end the way the signal would have. Every stop is bounded (see stopTool),
    // so a later signal is ignored: a repeated Ctrl+C reaches the tool from the
    // terminal, and a launcher that runs node as a child passes on a signal
    // already sent to the whole process group.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(signal, () => {
            if (stopping) {
                return
            }
            stopping = true;
            const tool = toolProcess;
            if (tool && hasExited(tool)) {
                // The tool ended before the signal came, and the devserver had
                // not ended with it yet.
                end({ code: tool.exitCode, signal: tool.signalCode });
                return
            }
            stopTool(tool, signal).then(() => end({ signal }));
        });
    }

    // Do not invoke on uncaught exception or errors to allow inspecting the sandbox
}

// Ends the devserver with `exit`, the tool's `{code, signal}`: removes the
// sandbox, then ends by the signal (see RERAISED_SIGNALS) or exits with the code.
function end({ code, signal }) {
    cleanUp();
    if (signal && RERAISED_SIGNALS.includes(signal)) {
        reraise(signal);
    }
    process.exit(signal ? 128 + (os.constants.signals[signal] ?? 0) : code);
}

// Ends this process the way `signal` would have, so that callers see a
// signal-terminated process, as `forwardSignals` in node-bootstrap/util.cjs does.
function reraise(signal) {
    // With no listener left, node restores the signal's default disposition.
    process.removeAllListeners(signal);
    try {
        process.kill(process.pid, signal);
    } catch {
        // The platform cannot raise this signal (SIGHUP on Windows).
    }
    // Only reached if the signal was not fatal.
    process.exit(128 + (os.constants.signals[signal] ?? 0));
}

function hasExited(proc) {
    return proc.exitCode !== null || proc.signalCode !== null
}

function killTool(tool, signal) {
    try {
        tool.kill(signal);
    } catch {
        // The platform cannot send this signal (SIGHUP on Windows).
    }
}

function sendSignal(pid, signal) {
    try {
        process.kill(pid, signal);
    } catch {
        // Gone already, or the platform cannot send this signal (SIGHUP on
        // Windows).
    }
}

function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true
    } catch (e) {
        return e.code === 'EPERM'
    }
}

// The processes running now, as a map from pid to `{ppid, started}`, where
// `started` is the process's start time as ps(1) prints it. Empty on Windows
// or if ps fails.
function processTable() {
    const table = new Map();
    if (os.platform() === 'win32') {
        return table
    }
    let out;
    try {
        out = child_process.execFileSync(
            'ps',
            ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart='],
            { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }
        );
    } catch {
        return table
    }
    for (const line of out.toString().split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
        if (m) {
            table.set(Number(m[1]), { ppid: Number(m[2]), started: m[3] });
        }
    }
    return table
}

// The descendants of `pid` in `table` (see processTable), as a map from pid to
// start time.
function descendantsOf(pid, table) {
    const children = new Map();
    for (const [child, { ppid }] of table) {
        if (!children.has(ppid)) {
            children.set(ppid, []);
        }
        children.get(ppid).push(child);
    }
    const found = new Map();
    const pending = [pid];
    while (pending.length) {
        for (const child of children.get(pending.pop()) || []) {
            if (!found.has(child)) {
                found.set(child, table.get(child).started);
                pending.push(child);
            }
        }
    }
    return found
}

// Stops `tool` after the devserver got `signal`, and resolves once the tool and
// its descendants are gone, or STOP_GIVE_UP_MS after the signal. A tool still
// running STOP_SIGNAL_DELAY_MS after the signal gets it from the devserver,
// once; STOP_KILL_DELAY_MS after the signal, the tool and its descendants are
// killed.
//
// The tool shares the devserver's process group, so the group cannot be killed
// without the devserver. Its descendants (the program a launcher or a wrapper
// script runs as its child, and what that program starts) are found by parent
// pid when the signal comes, before a launcher that exits leaves its children to
// init, and again before the kill. A process is killed only if it still has the
// start time it was found with, so a pid reused since is spared.
async function stopTool(tool, signal) {
    if (!tool) {
        return
    }
    const descendants = descendantsOf(tool.pid, processTable());
    const started = perf_hooks.performance.now();
    const elapsed = () => perf_hooks.performance.now() - started;
    let signalled = false;
    let killed = false;
    while (elapsed() < STOP_GIVE_UP_MS) {
        if (hasExited(tool) && ![...descendants.keys()].some(isRunning)) {
            return
        }
        if (!signalled && elapsed() >= STOP_SIGNAL_DELAY_MS) {
            signalled = true;
            if (!hasExited(tool)) {
                killTool(tool, signal);
            }
        }
        if (!killed && elapsed() >= STOP_KILL_DELAY_MS) {
            killed = true;
            const table = processTable();
            if (!hasExited(tool)) {
                for (const [pid, at] of descendantsOf(tool.pid, table)) {
                    descendants.set(pid, at);
                }
                killTool(tool, 'SIGKILL');
            }
            for (const [pid, at] of descendants) {
                if (table.get(pid)?.started === at) {
                    sendSignal(pid, 'SIGKILL');
                }
            }
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
}

export { applyConfig, friendlyFileSize, ibazelBuildCompleted, is1pPackageStoreDep, isNodeModulePath, isUnderNodeModules, sandboxParentDir, sandboxRelativeChdir, watchProtocolCycle };
