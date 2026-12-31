---
"patent-fetch": patch
---

New `index` and `find` commands. `patent-fetch index` keeps a small file in each store, `uspto/index.jsonl.gz`, saying which patent numbers each grant and application zip holds, and reads only the zips it lacks. `patent-fetch find <number>...` prints every stored zip that holds a grant or application publication number, best copy first. Neither contacts ODP or needs `USPTO_API_KEY`. This adds the first runtime dependency, `patent-splitter`, which only `index` loads.
