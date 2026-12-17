# Spec Delta

## MODIFIED Requirements

### Requirement: Type and country

`list` SHALL take `--type grant|application|all`, defaulting to `grant`, and `--country`, defaulting
to `US`. `all` SHALL list every grant file in range, then every application file. `US` SHALL be the
only country accepted, in any case (`us` is `US`). Any other type or country is a usage error.

#### Scenario: Default type

- **WHEN** the user runs `patent-fetch list --year 2024`
- **THEN** only grant files are listed

#### Scenario: Applications

- **WHEN** the user runs `patent-fetch list --type application --year 2024`
- **THEN** only application files are listed

#### Scenario: Both types

- **WHEN** the user runs `patent-fetch list --type all --year 2024`
- **THEN** the 2024 grant files are listed, then the 2024 application files, each with its own
  `type`

#### Scenario: Country in lower case

- **WHEN** the user runs `patent-fetch list --country us --year 2024`
- **THEN** the files are listed with `country` `US`

#### Scenario: Unsupported country

- **WHEN** the user runs `patent-fetch list --country EP --year 2024`
- **THEN** stderr says only `US` is supported and the exit code is 1
