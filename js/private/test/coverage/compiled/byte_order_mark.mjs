export default function sign(value) {
    if (value < 0)
        // Without braces.
        return -1;
    return value > 0 // Not on one line.
        ? 1
        : 0;
}
console.log(sign(1));
//# sourceMappingURL=byte_order_mark.mjs.map