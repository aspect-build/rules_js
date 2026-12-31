var _a;
const options = { name: 'set' };
const log = options.log;
log === null || log === void 0 ? void 0 : log();
(_a = options.name) !== null && _a !== void 0 ? _a : (options.name = 'default');
class Constants {
    constructor() {
        this.value = 1;
    }
}
Constants.NAME = 'constants';
console.log(options.name, Constants.NAME);
//# sourceMappingURL=downleveled.js.map