if (true) {
    nestedTestCovered()
} else {
    nestedTestUncovered()
}

function nestedTestCovered() {
    console.log('nested test covered')
}

function nestedTestUncovered() {
    console.log('nested test uncovered')
}
