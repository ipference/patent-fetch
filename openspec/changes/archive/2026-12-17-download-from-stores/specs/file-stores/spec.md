# Spec Delta

## ADDED Requirements

### Requirement: S3 folder listing

To find stored revisions, a run SHALL list each S3 store folder its range uses, such as
`<prefix>/uspto/ptgrxml/2024/`, once per run, with one `ListObjectsV2` request per 1,000 keys. A 404
or 403 SHALL stop the run as the bucket check does, exit 2. A `--check` run SHALL list too.

#### Scenario: One year of grants

- **WHEN** a run with `--store ./s --store s3://patents/raw --year 2024` starts
- **THEN** it lists `raw/uspto/ptgrxml/2024/` in the bucket `patents` once, before any ODP request

#### Scenario: Folder over 1,000 keys

- **WHEN** a folder in range holds 1,500 keys
- **THEN** it's listed in two requests, and a revision in either page is covered

#### Scenario: No list permission

- **WHEN** the S3 credentials can read objects but not list the bucket
- **THEN** the run stops with exit 2 before any file is handled, and stderr says the credentials
  need list permission on the bucket
