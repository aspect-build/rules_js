function add(first: number, second: number) {
    return first + second
}

function multiLine(value: number) {
    return add(
        value > 9 ? value.toString().length : value.toFixed(2).length,
        value
    )
}

console.log(multiLine(1))

const é = () => add(1, 2)

é()
