# Spec Delta

## MODIFIED Requirements

### Requirement: Environment file

`download`, `index`, `find`, and every `ledger` subcommand SHALL take `--env <path>`. The command
SHALL read the file's `NAME=value` lines and use each variable the process environment doesn't set. A
variable the process environment sets to a non-empty value SHALL keep its process value; an empty
one counts as unset. The file SHALL NOT set `HOME` or `XDG_STATE_HOME`, which place machine state.
When the flag is given more than once, the last SHALL be used. The tool SHALL read no file when the
flag isn't given.

#### Scenario: File fills in a setting

- **WHEN** `.env` sets `PATENT_FETCH_STORE_DIR` to a store directory, the process environment
  doesn't set it, and the user runs `patent-fetch download --check --env .env --year 2024`
- **THEN** the run uses that store directory

#### Scenario: Process environment wins

- **WHEN** `.env` sets `PATENT_FETCH_STORE_DIR=./a`, the process environment sets it to `./b`, and
  the run passes `--env .env`
- **THEN** files are kept under `./b`

#### Scenario: Empty process variable

- **WHEN** `.env` sets `USPTO_API_KEY`, the process environment sets it to an empty value, and the
  run passes `--env .env`
- **THEN** the run uses the key from `.env`

#### Scenario: Machine state stays put

- **WHEN** `.env` sets `XDG_STATE_HOME` and the user runs `patent-fetch ledger init --env .env`
- **THEN** the host name is saved where it would be without `--env`

#### Scenario: No flag

- **WHEN** a `.env` file is in the current directory and the run doesn't pass `--env`
- **THEN** the file isn't read

#### Scenario: Looking up a number

- **WHEN** `.env` sets `PATENT_FETCH_STORES` and the user runs `patent-fetch find 11856757 --env .env`
- **THEN** the number is looked up in those stores' indexes
