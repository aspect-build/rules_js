// The entry point is the only module node names by its runfiles path without the fs
// patches, so transpiled.js and the module it compiles get their real paths.
require('./transpiled.js')

// A script whose URL is not a valid file path must not fail the report.
require('node:vm').runInThisContext('0', { filename: 'file:///x%2Fy.js' })
