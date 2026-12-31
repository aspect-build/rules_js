function compare(value: number): string {
    if (value > 9) {
        return 'high'
    } else if (value > 5) {
        return 'middle'
    }
    return 'low'
}

function last(callback: () => void, value: number): number {
    return value
}

const result = last(() => {
    console.log('uncovered')
}, compare(7).length)

const done = Promise.resolve()

done.catch(() => {
    console.log('uncovered')
}).then(() => console.log(compare(1), result))

class Sizes {
    static get small() {
        return 1
    }
}

console.log(Sizes.small)
