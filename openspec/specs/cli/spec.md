# cli Specification

## Purpose

Defines how the `patent-fetch` command is invoked: subcommands, help, usage errors, and the exit
codes that scripts and schedulers rely on.

## Requirements

### Requirement: Subcommands

`patent-fetch` SHALL take a subcommand as its first argument and run it. An unknown subcommand, or
none, SHALL print usage listing the subcommands to stderr and exit 1.

#### Scenario: Known subcommand

- **WHEN** the user runs `patent-fetch list --year 2024`
- **THEN** the `list` command runs

#### Scenario: Unknown subcommand

- **WHEN** the user runs `patent-fetch frobnicate`
- **THEN** usage is printed to stderr and the exit code is 1

#### Scenario: No subcommand

- **WHEN** the user runs `patent-fetch` with no arguments
- **THEN** usage is printed to stderr and the exit code is 1

### Requirement: Help

`patent-fetch --help`, and `--help` on any subcommand, SHALL print that command's usage to stdout
and exit 0.

#### Scenario: Top-level help

- **WHEN** the user runs `patent-fetch --help`
- **THEN** usage listing the subcommands is printed to stdout and the exit code is 0

#### Scenario: Subcommand help

- **WHEN** the user runs `patent-fetch list --help`
- **THEN** the `list` flags and their defaults are printed to stdout and the exit code is 0

### Requirement: Usage errors

An unknown flag, a missing flag value, or an invalid value SHALL print an error naming the flag to
stderr and exit 1, with nothing written to stdout.

#### Scenario: Unknown flag

- **WHEN** the user runs `patent-fetch list --color red`
- **THEN** stderr names `--color`, stdout is empty, and the exit code is 1

### Requirement: Exit codes

Every command SHALL exit 0 on success, 1 on a usage error or an unexpected error, and 2 when it
stops for the user to act. An unexpected error SHALL print a one-line message to stderr, not a
stack trace.

#### Scenario: Success

- **WHEN** a command completes
- **THEN** the exit code is 0

#### Scenario: Unexpected error

- **WHEN** a command fails with an error it didn't anticipate
- **THEN** stderr has a one-line message and the exit code is 1

### Requirement: Output streams

Command results SHALL go to stdout and nothing else. Progress, notices, warnings, and errors SHALL
go to stderr, so stdout can always be piped into another tool.

#### Scenario: Notice with results

- **WHEN** a command prints results and a notice
- **THEN** stdout holds only the results and the notice is on stderr

#### Scenario: Progress with results

- **WHEN** a download run prints progress lines and per-file results
- **THEN** stdout holds only the results and the progress is on stderr

### Requirement: Terminal colors

Output SHALL be colored only on a stream that is a terminal supporting color. `NO_COLOR` and
`NODE_DISABLE_COLORS` SHALL turn colors off, and each stream SHALL be decided on its own.
`FORCE_COLOR` SHALL turn colors on for stderr anywhere, but stdout SHALL be colored only when it is
a terminal, so piped or redirected results are always plain JSON lines. Text and exit codes are the
same with colors on or off.

#### Scenario: Piped output

- **WHEN** stdout and stderr are pipes or files and `FORCE_COLOR` is unset
- **THEN** neither has an escape code

#### Scenario: NO_COLOR

- **WHEN** `NO_COLOR` is set and stderr is a terminal
- **THEN** stderr has no escape code

#### Scenario: Stdout piped, stderr a terminal

- **WHEN** a download run's stdout is redirected to a file and stderr is a terminal
- **THEN** the file holds plain JSON lines, and stderr is colored

#### Scenario: FORCE_COLOR with stdout redirected

- **WHEN** `FORCE_COLOR` is set and a download run's stdout is redirected to a file
- **THEN** the file holds plain JSON lines, and stderr is colored

#### Scenario: Colors used

- **WHEN** a stream is colored
- **THEN** on stderr the `patent-fetch: ` prefix is dim, warnings and waits are yellow, errors are
  red, and a finished download is green, and on stdout a result's `state` value is colored

### Requirement: Environment file

`download`, `index`, `find`, and every `ledger` subcommand SHALL take `--env <path>`. The command
SHALL read the file's `NAME=value` lines and use each variable the process environment doesn't set. A
non-empty process value SHALL win; an empty one counts as unset. The file SHALL NOT set `HOME` or
`XDG_STATE_HOME`, which place machine state. When the flag is given more than once, the last SHALL be
used. The tool SHALL read no file when the flag isn't given.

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

### Requirement: Environment file errors

A file that can't be read SHALL exit 1 with an error starting `--env:`, before any other usage
error and before any request. No error SHALL print a variable's value.

#### Scenario: Missing file

- **WHEN** the run passes `--env ./nope.env` and no such file exists
- **THEN** stderr has an error starting `--env:`, no request is made, and the exit code is 1

#### Scenario: Read before other flags

- **WHEN** the run passes `download --quiet --verbose --env ./nope.env` and no such file exists
- **THEN** stderr has the `--env:` error, not the `--quiet` one

### Requirement: Version

`patent-fetch --version` SHALL print the installed package version to stdout and exit 0.

#### Scenario: Version flag

- **WHEN** the user runs `patent-fetch --version`
- **THEN** the version from `package.json`, such as `0.0.1`, is printed to stdout and the exit code
  is 0
