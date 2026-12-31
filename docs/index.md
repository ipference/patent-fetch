# The patent index

`patent-fetch index` records which patent numbers each stored zip holds. `patent-fetch find` looks
numbers up in that index, so you can tell which zip to open. Neither contacts ODP, needs
`USPTO_API_KEY`, or touches the ledger. Run either with `--help` for every flag.

```sh
patent-fetch index --store ~/patents
patent-fetch find 11,856,757 --store ~/patents
```

Stores are named as for [`download`](downloads.md#where-files-go), and each keeps its own index.

## Building and updating

`index` lists the grant and application zips in each store and reads only those its index lacks, so
the first run reads everything and later ones catch up. A local zip takes 0.2 to 1.5 seconds.

- **Several stores:** a zip is read once, from the first store that holds the same bytes, or its entry
  is copied from another store's index. To build a bucket's index without pulling from it, name a
  disk store first: `patent-fetch index --store ~/patents --store s3://patents/raw`.
- **A bucket alone:** each new zip is pulled to `--staging-dir`, checked against its record's sha256,
  read, and deleted.
- **A damaged copy:** when another store has the same zip, it's read there instead, and a warning
  names the store with the damaged one.
- **Stopping:** each index is saved every 50 zips and at the end. Ctrl-C finishes the zip being read,
  saves, and exits 2. A second Ctrl-C stops at once and loses what wasn't saved. Run it again to
  continue.
- **Two runs at once:** in a bucket, both runs' entries are kept. On disk, if both save at the same
  instant, one's entries can be lost, and the next run adds them back.

Each zip acted on gets a JSON line on stdout:

```json
{
  "zip": "uspto/ptgrxml/2024/ipg240102.zip",
  "store": "/home/me/patents",
  "state": "indexed",
  "docs": 7215,
  "at": "2026-12-30T21:48:40.123Z"
}
```

| `state`     | Meaning                                                                 |
| ----------- | ----------------------------------------------------------------------- |
| `indexed`   | The zip was read. `docs` is how many patent documents it holds          |
| `copied`    | The entry came from another store's index                               |
| `failed`    | It can't be indexed, and `detail` says why. The next run tries it again |
| `unindexed` | With `--check`: the index lacks it                                      |

Zips already indexed are only counted, in the summary on stderr. The run exits 0 when every zip is
indexed, 2 when one isn't or the run stopped, and 1 for a usage error.

A zip with no patent documents is indexed with `docs` 0, with a warning. No weekly file should be
empty, so check it.

Every zip is checked against its record's sha256 before it's read, and fails if it differs.

A zip with no record, or a bad one, fails: run `patent-fetch download` to check and record it. An
entry whose zip is gone from the store is removed, with a notice.

### Checking

`patent-fetch index --check` lists each zip that isn't indexed. It reads no zip, writes nothing, and
exits 2 when it finds one.

### Reading zips again

[`patent-splitter`](https://github.com/ipference/patent-splitter) finds the numbers in each zip. An
update can fix which ones it finds, so each entry records the version that read it, and `index` says
how many came from a different one. `patent-fetch index --redo` reads those zips again, along with any
whose bytes changed. From a bucket that can mean pulling everything, so run it where there's a disk
store, and name both.

### On a schedule

Run `index` after `download`, with the same stores. In GitHub Actions, with a bucket as the only store:

```yaml
env:
  PATENT_FETCH_STORES: s3://patents/raw
  PATENT_FETCH_STAGING_DIR: ${{ runner.temp }}/staging
  PATENT_FETCH_S3_ENDPOINT: ${{ secrets.PATENT_FETCH_S3_ENDPOINT }}
  PATENT_FETCH_S3_ACCESS_KEY_ID: ${{ secrets.PATENT_FETCH_S3_ACCESS_KEY_ID }}
  PATENT_FETCH_S3_SECRET_ACCESS_KEY: ${{ secrets.PATENT_FETCH_S3_SECRET_ACCESS_KEY }}
steps:
  - run: npx --yes patent-fetch download --type all --year 2026
    env:
      USPTO_API_KEY: ${{ secrets.USPTO_API_KEY }}
  - run: npx --yes patent-fetch index --timestamps
    if: ${{ !cancelled() }} # index what's stored, even when a download was refused
```

Build the index once from a disk store first. Otherwise the first scheduled run pulls every zip in the
bucket.

## Finding numbers

`find` prints a JSON array with one object per number, in the order given:

```json
[
  {
    "input": "11,641,973",
    "number": "11641973",
    "type": "grant",
    "status": "found",
    "copies": [
      {
        "zip": "uspto/ptgrxml/2023/ipg230509_r1.zip",
        "date": "2023-05-09",
        "revision": "r1",
        "sha256": "9f2c...e41a",
        "stores": ["/home/me/patents"]
      }
    ],
    "absentFrom": []
  }
]
```

It exits 0 when every number is found, 2 when one isn't, and 1 for a number it can't read, with
nothing looked up.

### Writing a number

| Kind                           | Examples                                          |
| ------------------------------ | ------------------------------------------------- |
| Utility grant                  | `11,641,973`, `US 11641973 B2`                    |
| Design, plant, reissue         | `D0452599`, `PP12345`, `Re. 28,671`               |
| Statutory invention, defensive | `H2000`, `T964006`                                |
| Application publication        | `2001/0011382`, `US20010011382A1`, `US2001011382` |

A kind code is ignored, with a notice, since the index doesn't hold them. An application serial number
(`14/123,456`) is refused, since the bulk files aren't numbered that way: use the grant or publication
number.

### More than one copy

`copies` lists every zip that holds the number, best first:

- **A revised week:** the highest revision first. `absentFrom` names any newer revision of that week
  that dropped the number.
- **Different weeks:** the earliest first. Some 1987 grants were printed again in a later week, and a
  corrected grant (`B9`) shares its number with the original.

### Not found

`status` says why `copies` is empty:

- `gap`: there are indexed numbers on both sides, so it may be withdrawn, never issued, or in a zip
  that isn't indexed.
- `outside`: it's outside the numbers indexed so far.

`patent-fetch index --check` shows whether any stored zip isn't indexed.

## The file

The index is `<store>/uspto/index.jsonl.gz`: gzipped JSON lines, a header and then one line per zip,
sorted by path. Deleting it is safe; `index` builds it again.

```json
{"v":1,"source":"uspto"}
{"zip":"uspto/ptgrxml/2024/ipg240102.zip","sha256":"9f2c...e41a","splitter":"0.0.5","docs":5,"runs":{"":[[11856757,11856759],11856761],"D":[1010000]}}
```

`runs` maps a number's prefix (`D`, `H`, `PP`, `RE`, `T`, or empty) to the numbers held, each a single
number or a `[first, last]` pair. `docs` leaves out sequence listings, which share their patent's
number.
