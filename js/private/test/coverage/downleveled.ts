const options: { name?: string; log?: () => void } = { name: 'set' }
const log = options.log

log?.()
options.name ??= 'default'

class Constants {
    value = 1
    static NAME = 'constants'
}

console.log(options.name, Constants.NAME)
