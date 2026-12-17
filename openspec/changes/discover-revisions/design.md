# Design

## Context

See proposal.md for why. `download` takes its rows from `list`, then loops over them. `listingFor`
fetches a product's listing the first time a file has no record, often on the range's newest week, and
caches it. The path comes from `catalogPath`, which returns `null` for a name the catalog lacks.

In the 2026-11-08 listings, all 64 revisions are named `<original>_rN.zip` and sit in their week's
year folder. 46 were posted more than 90 days after their week. Most of those share one date,
2024-09-30, so may be a bulk re-post, but one was posted in June 2026 for a week in July 2023.

## Goals / Non-Goals

**Goals:**

- A weekly scheduled run finds new revisions with no extra requests.
- A fully held range still works offline, with no key.

**Non-Goals:**

- Guaranteeing that a run with no listing fetch knows every revision. It says so instead.

## Decisions

### Use the listing when there is one, and a flag when there isn't

A weekly run always has a new file, so it fetches that type's listing anyway, and finding revisions
is free. `--find-revisions` covers ranges that are already complete.

- **Always fetch the listing:** rejected. It ends offline runs and the keyless `--check`, and adds
  about 14 requests per product to each.
- **Only with the flag:** rejected. The default would have the answer in memory and not mention it.
- **Release a fresh catalog for each revision:** rejected. It needs a release and an upgrade to fetch
  one file. The snapshot still matters for `list` and offline runs.

### Found revisions go last

By default the listing arrives partway through a run, after earlier weeks have had their lines. So
found revisions always follow the catalog's files, by date and then revision number. One rule covers
both modes. Putting them beside their originals would need either a listing up front or an order that
depends on when the listing arrived.

### Match names to the catalog, not to a new pattern

For each catalog original in range, a listed `<original>_r<N>.zip` that the catalog lacks is a
revision. Its path is the original's folder plus its name. `uriProblem` still checks the listing URI
against that path before anything is reserved, so a revision filed somewhere unexpected stops the run
with nothing sent.

### `--find-revisions` fetches listings first

Fetching before the loop means held files are compared with the listing too, so one replaced under
the same name is flagged `changed`. Without the flag, files processed before the listing arrives
aren't compared, as today.

### Upstream cost

| Request             | Cost                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ |
| Listing, default    | None added                                                                                 |
| Listing, with flag  | About 14 pages per product, at least 1 s apart. Not a download; a 429 still blocks the key |
| Each found revision | One download attempt, reserved and capped under its own name                               |

## Risks / Trade-offs

- [A found revision is known only to runs that fetch the listing] → Once stored it stays stored, and
  the next run with a listing checks it. A fully held run prints the notice. A run that leaves one
  unfinished names it once at the end, rather than adding the flag to every rerun hint.
- [ODP posts many revisions at once, as on 2024-09-30] → They download one at a time, 5 s apart, each
  counted once. `--check --find-revisions` shows them first.
- [A revision's failed download stops the run] → Same rule as any file. Going last, it can't hold up
  the weekly files.
