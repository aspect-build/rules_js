export async function uncalled(value: number): Promise<number> {
    const next = value + 1
    await null
    return next
}

console.log('uncalled')
