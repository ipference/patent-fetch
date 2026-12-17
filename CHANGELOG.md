# patent-fetch

## 0.0.3

### Patch Changes

- [#20](https://github.com/ipference/patent-fetch/pull/20) [`e2afaa0`](https://github.com/ipference/patent-fetch/commit/e2afaa0cfc2cf4312cc3e64cf152555622691783) - `download` now processes revisions (`_r1`, `_r2`) that a fetched ODP listing has and the built-in catalog lacks, after the catalog's files. The new `--find-revisions` flag fetches every listing in range, to find late revisions of files you already hold. Revisions already in a disk store are checked, adopted, and copied too, with no listing needed when held with a record.

## 0.0.2

### Patch Changes

- [#17](https://github.com/ipference/patent-fetch/pull/17) [`247fbff`](https://github.com/ipference/patent-fetch/commit/247fbff954d4e50658aea76ec28d30fa03113151) - Move the repository, homepage, and issue links to `github.com/ipference/patent-fetch`, including the docs link `download` prints for a capped file.
