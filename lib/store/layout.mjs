// Where a file and its record live under the store dir. Relative and `/`-separated, so the same
// string works for disk paths (`join(root, ...)`) and printed output.

/**
 * @param {{ source: string, path: string }} opts `path` is the listing path, such as
 *   `PTGRXML/2024/ipg240102.zip`
 * @returns {string} `<source>/<product>/<year>/<file>`, lowercased
 */
export const storePath = ({ source, path }) => `${source}/${path}`.toLowerCase();

/**
 * @param {{ source: string }} opts
 * @returns {string} the path of the source's patent index, beside its product folders
 */
export const indexPath = ({ source }) => `${source}/index.jsonl.gz`.toLowerCase();

/**
 * @param {string} path a store path
 * @returns {string} the path of its record
 */
export const recordPath = (path) => `${path}.json`;
