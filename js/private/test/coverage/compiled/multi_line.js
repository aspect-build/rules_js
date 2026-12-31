function add(first, second) {
    return first + second;
}
function multiLine(value) {
    return add(value > 9 ? value.toString().length : value.toFixed(2).length, value);
}
console.log(multiLine(1));
const é = () => add(1, 2);
é();
//# sourceMappingURL=multi_line.js.map