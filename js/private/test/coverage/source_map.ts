type Name = string

function sourceMapCovered(name: Name) {
    console.log('covered', name)
}

function sourceMapUncovered() {
    console.log('uncovered')
}

sourceMapCovered('source map')
