import { decode } from '@jridgewell/sourcemap-codec'
import { Report } from 'c8'
import fs from 'fs'
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'

// Runs in the test action, the only place the V8 data and the instrumented sources are
// both present. coverage.sh.tpl reads back this exact filename; keep them in sync.
const stash = path.join(process.env.COVERAGE_DIR, '_rules_js_report.lcov')

const LOG_DEBUG = !!process.env.JS_BINARY__LOG_DEBUG

function logDebug(message) {
    if (LOG_DEBUG) {
        console.error(`DEBUG: ${process.env.JS_BINARY__LOG_PREFIX}: ${message}`)
    }
}

const started = process.hrtime.bigint()

// The name node and coverage.cjs give each V8 profile: coverage-<pid>-<timestamp>-<thread>.json.
const PROFILE = /^coverage-\d+-\d+-\d+\.json$/

// All the profiles the report reads have been written by now. Listed up front so that only
// they are deleted, not other files in COVERAGE_DIR.
let profiles = []
try {
    profiles = fs
        .readdirSync(process.env.COVERAGE_DIR)
        .filter((f) => PROFILE.test(f))
} catch (e) {
    if (e.code !== 'ENOENT') throw e
}

const include = fs
    .readFileSync(process.env.COVERAGE_MANIFEST)
    .toString('utf8')
    .split('\n')
    .filter((f) => f != '')

// TODO: can or should we instrument files from other repositories as well?
// if so then the path.join call below will yield invalid paths since files will have external/wksp as their prefix.
const pwd = path.join(
    process.env.JS_COVERAGE__RUNFILES,
    process.env.TEST_WORKSPACE
)
process.chdir(pwd)

// Same list as COVERAGE_EXTENSIONS in js/private/coverage/extensions.bzl, which is what
// decides the contents of COVERAGE_MANIFEST. c8 drops a manifest entry whose extension is
// not listed here, so the two must agree; c8's own default list has neither .mts nor .cts.
const extensions = new Set([
    '.mjs',
    '.mts',
    '.cjs',
    '.cts',
    '.ts',
    '.js',
    '.jsx',
    '.tsx',
])

// We provide our own implementation of the TestExclude class from here:
// https://github.com/istanbuljs/test-exclude/blob/3a37faa17cc4f0f602a7c1ec23ef0b0fcf44ab37/index.js
// The upstream TestExclude is inefficient for our use case, because it globs the whole
// runfiles tree and matches every result individually against every entry in the coverage
// manifest. This is O(number of runfiles * number of coverage manifest entries), or quadratic
// in the number of runfiles if you assume that those two quantities are proportional to each
// other. Our implementation is careful to avoid this quadratic scaling.
//
// We do not implement every method from the original class, only the ones that Report calls.
// If Report changes then this may break, but it should fail in a loud way that we can address.
class ManifestExclude {
    constructor(root, files, extensions, sourceMaps) {
        this.root = root
        this.files = files
        this.extensions = extensions
        this.instrumented = new Set(files.map((f) => path.resolve(root, f)))
        // _includeUncoveredFiles reads this directly and drops any path whose extension
        // is not in it before stat'ing the rest.
        this.extension = [...extensions]
        this.sourceMaps = sourceMaps
    }

    shouldInstrument(filename) {
        if (!this.extensions.has(path.extname(filename))) return false
        const file = path.resolve(this.root, filename)
        return this.instrumented.has(file) || !!this.sourceOf(file)
    }

    // The instrumented source that a script was compiled from. Not for bundles: bundlers map
    // code that always runs to modules that never ran.
    sourceOf(file) {
        const sources = this.sourceMaps.get(file)?.data.sources
        if (sources?.length !== 1 || this.instrumented.has(file))
            return undefined
        const source = toPath(sources[0])
        return this.instrumented.has(source) ? source : undefined
    }

    globSync(cwd = this.root) {
        // The only directory we know about is this.root, so if we are asked about a different
        // one then we should return an error rather than a wrong answer.
        if (cwd !== this.root) {
            throw new Error(
                `coverage report requested for ${cwd}, but the manifest describes ${this.root}`
            )
        }
        return this.files.filter((f) =>
            fs.existsSync(path.resolve(this.root, f))
        )
    }
}

function toPath(url) {
    try {
        return fileURLToPath(url)
    } catch {
        return undefined // not a file, for example webpack://
    }
}

// c8's own mapping reports code that never ran as covered when the source map has gaps.
function compiledCoverage(functions, { data }, script, source) {
    // c8 sorts outer ranges before inner ones. The first range is the whole script.
    const allRanges = functions.flatMap((f) => f.ranges)
    let text = fs.readFileSync(script, 'utf8')
    // Node removes the byte order mark of an ES module, but not of a CommonJS one.
    if (text.startsWith('\uFEFF') && allRanges[0].endOffset < text.length) {
        text = text.slice(1)
    }
    const code = text.split('\n')

    const offsets = []
    const segments = []
    const hasCode = []
    let lineStart = 0
    decode(data.mappings).forEach((line, i) => {
        // tsc also counts U+2028 as a line break.
        if (i >= code.length) return
        line.forEach((segment, j) => {
            if (segment.length === 1) return
            const [column] = segment
            offsets.push(lineStart + column)
            segments.push(segment)
            // A `}` or an operator can be mapped to the code before it.
            hasCode.push(
                /[\w$'"`]|[^\0-\x7f]/.test(
                    code[i].slice(column, line[j + 1]?.[0])
                )
            )
        })
        lineStart += code[i].length + 1
    })

    const firstAt = (offset) => {
        let low = 0
        let high = offsets.length
        while (low < high) {
            const middle = (low + high) >> 1
            if (offsets[middle] < offset) low = middle + 1
            else high = middle
        }
        return low
    }

    // The innermost range has the count, so it is written last.
    const counts = new Array(segments.length).fill(0)
    allRanges.forEach((r) =>
        counts.fill(r.count, firstAt(r.startOffset), firstAt(r.endOffset))
    )

    const file = {
        path: source,
        statementMap: {},
        s: {},
        fnMap: [],
        f: [],
        branchMap: [],
        b: [],
    }
    const inSource = (start) => {
        const before = text.slice(offsets[firstAt(start + 1) - 1], start)
        return /^(static)? *$/.test(before)
    }
    const position = ([, , line, column]) => ({ line: line + 1, column })
    // A line ran if any code mapped to it ran.
    segments.forEach(([, , line], i) => {
        if (!hasCode[i]) return
        const start = { line: line + 1, column: 0 }
        file.statementMap[line] = { start, end: start }
        file.s[line] = Math.max(file.s[line] ?? 0, counts[i])
    })

    for (const { functionName, ranges } of functions) {
        ranges.forEach(({ startOffset, endOffset, count }, i) => {
            const first = firstAt(startOffset)
            const end = firstAt(endOffset)
            if (first === end) return
            const loc = {
                start: position(segments[first]),
                end: position(segments[end - 1]),
            }
            if (i > 0) {
                file.branchMap.push({ type: 'branch', loc, locations: [loc] })
                file.b.push([count])
            } else if (functionName && inSource(startOffset)) {
                file.fnMap.push({ name: functionName, decl: loc, loc })
                file.f.push(count)
            }
        })
    }
    return file
}

// `include`, `exclude`, `extension`, `excludeNodeModules` and `allowExternal` are omitted:
// Report forwards them to the test-exclude instance it builds in its constructor, and we
// replace that instance outright.
const report = new Report({
    reportsDirectory: process.env.COVERAGE_DIR,
    tempDirectory: process.env.COVERAGE_DIR,
    resolve: '',
    src: pwd,
    all: true,
    reporter: ['lcovonly'],
})

const sourceMaps = new Map()
const manifest = new ManifestExclude(pwd, include, extensions, sourceMaps)
report.exclude = manifest

// c8 decides which scripts to keep while it reads the profiles, and a process may lack the
// source map that another one has, so collect the source maps first.
const loadReports = report._loadReports
report._loadReports = () => {
    // COVERAGE_DIR can hold JSON files that are not profiles.
    const profiles = loadReports
        .call(report)
        .filter((profile) => Array.isArray(profile?.result))
    for (const profile of profiles) {
        const cache = profile['source-map-cache'] ?? {}
        for (const [url, sourceMap] of Object.entries(cache)) {
            if (sourceMap.data) sourceMaps.set(toPath(url), sourceMap)
        }
    }
    for (const profile of profiles) useRunfilesPaths(profile)
    return profiles
}

// Without the fs patches, node names a module by its real path rather than its runfiles
// path. They are always off on Windows.
function useRunfilesPaths(profile) {
    for (const script of profile.result) {
        const file = script.url.startsWith('file://') && toPath(script.url)
        const runfile = file && runfileOf(file)
        if (!runfile) continue

        const url = pathToFileURL(runfile).href
        const map = sourceMaps.get(file)
        if (Array.isArray(map?.data?.sources)) {
            const sources = map.data.sources.map((source) =>
                moveSource(source, file, runfile)
            )
            const moved = { ...map, data: { ...map.data, sources } }
            // Node leaves the key out of a profile without source maps.
            profile['source-map-cache'] ??= {}
            profile['source-map-cache'][url] = moved
            sourceMaps.set(runfile, moved)
        }
        script.url = url
    }
}

let manifestRunfiles
const runfiles = new Map()
function runfileOf(file) {
    if (file.startsWith(process.env.JS_COVERAGE__RUNFILES + path.sep)) return
    manifestRunfiles ??= new Map(
        manifest.globSync().map((f) => {
            const runfile = path.join(pwd, f)
            return [fs.realpathSync(runfile), runfile]
        })
    )
    if (!runfiles.has(file)) {
        runfiles.set(file, manifestRunfiles.get(file) ?? compiledRunfile(file))
    }
    return runfiles.get(file)
}

// The manifest does not name compiled files, but the path of a runfile is the end of its
// real path.
function compiledRunfile(file) {
    if (sourceMaps.get(file)?.data.sources?.length !== 1) return undefined
    const parts = file.split(path.sep)
    while (parts.shift() !== undefined) {
        const runfile = path.join(pwd, ...parts)
        if (fs.existsSync(runfile) && fs.realpathSync(runfile) === file) {
            return runfile
        }
    }
    return undefined
}

// Keeps the position of a source relative to its script.
function moveSource(source, from, to) {
    const file = source?.startsWith('file://') && toPath(source)
    if (!file) return source
    const relative = path.relative(path.dirname(from), file)
    return pathToFileURL(path.resolve(path.dirname(to), relative)).href
}

let compiled = []
const getMergedProcessCov = report._getMergedProcessCov
report._getMergedProcessCov = () => {
    const { result } = getMergedProcessCov.call(report)
    compiled = result.filter(({ url }) => manifest.sourceOf(url))
    return { result: result.filter(({ url }) => !manifest.sourceOf(url)) }
}

const getCoverageMap = report.getCoverageMapFromAllCoverageFiles
report.getCoverageMapFromAllCoverageFiles = async () => {
    const map = await getCoverageMap.call(report)
    for (const { url, functions } of compiled) {
        try {
            const file = compiledCoverage(
                functions,
                sourceMaps.get(url),
                url,
                manifest.sourceOf(url)
            )
            map.addFileCoverage(file)
        } catch (e) {
            // A bad source map must not fail the test.
            logDebug(`no coverage for ${url}: ${e.message}`)
        }
    }
    return map
}

logDebug(
    `coverage manifest ${process.env.COVERAGE_MANIFEST}: ${include.length} entries`
)

report
    .run()
    .then(() => {
        fs.renameSync(path.join(process.env.COVERAGE_DIR, 'lcov.info'), stash)

        // Nothing reads the profiles once the report exists, and whatever is left in
        // COVERAGE_DIR becomes an output of the test action. A failed report never gets
        // here, so it keeps them.
        if (process.env.JS_BINARY__KEEP_COVERAGE_PROFILES) {
            logDebug(
                `kept ${profiles.length} V8 profiles in ${process.env.COVERAGE_DIR}`
            )
        } else {
            for (const f of profiles) {
                fs.rmSync(path.join(process.env.COVERAGE_DIR, f), {
                    force: true,
                })
            }
            logDebug(`deleted ${profiles.length} V8 profiles`)
        }
        const total = (Number(process.hrtime.bigint() - started) / 1e6).toFixed(
            0
        )
        logDebug(`coverage report generated in ${total}ms`)
    })
    .catch((err) => {
        console.error(err)
        process.exit(1)
    })
