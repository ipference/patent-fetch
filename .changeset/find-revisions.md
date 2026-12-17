---
"patent-fetch": patch
---

`download` now processes revisions (`_r1`, `_r2`) that a fetched ODP listing has and the built-in catalog lacks, after the catalog's files. The new `--find-revisions` flag fetches every listing in range, to find late revisions of files you already hold. Revisions already in a disk store are checked, adopted, and copied too, with no listing needed when held with a record.
