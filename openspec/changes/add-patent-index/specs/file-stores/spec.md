# Spec Delta

## ADDED Requirements

### Requirement: Index file

A store's patent index SHALL be kept at `<source>/index.jsonl.gz` in the store, beside the product
folders: under the store directory on disk, and under the prefix in S3. It SHALL have no record. A
`download` run SHALL NOT read, write, or report it.

#### Scenario: On disk

- **WHEN** `index` runs with `--store ./s`
- **THEN** the index is at `./s/uspto/index.jsonl.gz`

#### Scenario: In S3

- **WHEN** `index` runs with `--store s3://patents/raw`
- **THEN** the index is the object `raw/uspto/index.jsonl.gz` in the bucket `patents`

#### Scenario: Download run

- **WHEN** a store with an index is used by `download --check`
- **THEN** no output line names the index

### Requirement: Replacing the index

The index SHALL be the only file a store replaces. It SHALL be replaced whole, so a reader sees the
old index or the new one, never part of one. In S3 the write SHALL be conditional on the object
being the one last read, or on there being none. On disk the file SHALL be read again just before
it's replaced.

#### Scenario: Changed in S3 since it was read

- **WHEN** another run replaced the index object after this run read it
- **THEN** this run's write is refused, and the other run's index is still in place

#### Scenario: Two writes at once in S3

- **WHEN** two runs read the same index object and both write at the same moment
- **THEN** exactly one write succeeds and the other is refused

#### Scenario: Two first writes in S3

- **WHEN** a bucket has no index and two runs both write one
- **THEN** exactly one write succeeds and the other is refused

#### Scenario: Killed while writing on disk

- **WHEN** the process is killed while saving the index
- **THEN** the store still has the earlier index, complete

## MODIFIED Requirements

### Requirement: No overwrite in S3

An upload of a bulk file SHALL NOT replace an existing object. If an object appears at the key
between the probe and the upload, the run SHALL leave it, keep the file where it was, and stop, exit 2. The next run probes that object.

#### Scenario: Another runner uploaded first

- **WHEN** another machine uploads `ipg240102.zip` while this run is downloading it
- **THEN** this run's upload is refused, the file stays in staging or on disk, and the run stops
  with exit 2
