/** @contract
 * ensure result === (row.text !== undefined && row.text !== '')
 */
function hasText(row: {text?: string}) {
  return !!row.text;
}

/** @contract
 * ensure result === (row.text !== undefined)
 */
function isText(row: {text?: string}) {
  return typeof row.text === 'string';
}

/** @contract
 * ensure result === (xs.length === 0)
 */
function empty(xs: string[] = []) { return xs.length === 0; }

/** @contract
 * ensure result === true
 */
function omitted() { return empty(); }

/** @contract
 * ensure result === true
 */
function defaultOnUndefined() { return empty(undefined); }

/** @contract
 * ensure result === false
 */
function supplied() { return empty(['x']); }

/** @contract
 * ensure result === 2
 */
function keys() {
  const data = {a: 0, b: 1};
  return Object.keys(data).length;
}

/** @contract
 * ensure result === 1
 */
function sparseKeys() { return Object.keys([, 0]).length; }

/** @contract
 * ensure result === row.text + suffix
 */
function closure(row: {text: string}, suffix: string) {
  function read(arg: {text: string}) { return arg.text + suffix; }
  return read(row);
}

/** @contract
 * ensure result === old(row.text)
 */
function wrote(row: {text: string}) {
  function write(arg: {text: string}) {
    const alias = arg;
    alias.text = 'changed';
  }
  write(row);
  return row.text;
}

/** @contract
 * ensure result === (xs.length === 0)
 */
function forward(xs: string[]) { return empty(xs); }

/** @contract
 * ensure result === (row.text === undefined)
 */
function missing(row: {text?: string} = {}) { return row.text === undefined; }

/** @contract
 * ensure result === true
 */
function defaultObject() { return missing(); }

/** @contract
 * ensure result === true
 */
function emptyTruth() { return !![]; }

/** @contract
 * ensure result === false
 */
function oneKey(row: {data: unknown}) {
  if (typeof row.data === 'object' && row.data !== null) return Object.keys(row.data).length === 1;
  return false;
}
