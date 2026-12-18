---
"patent-fetch": patch
---

`list` and `download` take `--type all`, for grants, then applications, in one run. `download` lists each S3 store's folders in range, so a revision only the bucket holds is copied with no `--find-revisions`. `USPTO_API_KEY` is now needed only by a file that needs ODP: without it, such a file is reported `skipped` (`no-key`) and the run goes on, so a run that finds every file in a store needs no key. A run with no key no longer exits 1 at the start; it exits 2 at the end when a file was skipped. `--find-revisions` with no key still exits 1.
