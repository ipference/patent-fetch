# patent-fetch

## 0.0.5

### Patch Changes

- [#25](https://github.com/ipference/patent-fetch/pull/25) [`39972cf`](https://github.com/ipference/patent-fetch/commit/39972cf6ff72ffca558d01a23d1063eac828418b) - New `index` and `find` commands. `patent-fetch index` keeps a small file in each store, `uspto/index.jsonl.gz`, saying which patent numbers each grant and application zip holds, and reads only the zips it lacks. `patent-fetch find <number>...` prints every stored zip that holds a grant or application publication number, best copy first. Neither contacts ODP or needs `USPTO_API_KEY`. This adds the first runtime dependency, `patent-splitter`, which only `index` loads.

## 0.0.4

### Patch Changes

- [#22](https://github.com/ipference/patent-fetch/pull/22) [`dab5019`](https://github.com/ipference/patent-fetch/commit/dab50192c15dd1232ef86006d305649239d72ae3) - `list` and `download` take `--type all`, for grants, then applications, in one run. `download` lists each S3 store's folders in range, so a revision only the bucket holds is copied with no `--find-revisions`. `USPTO_API_KEY` is now needed only by a file that needs ODP: without it, such a file is reported `skipped` (`no-key`) and the run goes on, so a run that finds every file in a store needs no key. A run with no key no longer exits 1 at the start; it exits 2 at the end when a file was skipped. `--find-revisions` with no key still exits 1.

## 0.0.3

### Patch Changes

- [#20](https://github.com/ipference/patent-fetch/pull/20) [`e2afaa0`](https://github.com/ipference/patent-fetch/commit/e2afaa0cfc2cf4312cc3e64cf152555622691783) - `download` now processes revisions (`_r1`, `_r2`) that a fetched ODP listing has and the built-in catalog lacks, after the catalog's files. The new `--find-revisions` flag fetches every listing in range, to find late revisions of files you already hold. Revisions already in a disk store are checked, adopted, and copied too, with no listing needed when held with a record.

## 0.0.2

### Patch Changes

- [#17](https://github.com/ipference/patent-fetch/pull/17) [`247fbff`](https://github.com/ipference/patent-fetch/commit/247fbff954d4e50658aea76ec28d30fa03113151) - Move the repository, homepage, and issue links to `github.com/ipference/patent-fetch`, including the docs link `download` prints for a capped file.
