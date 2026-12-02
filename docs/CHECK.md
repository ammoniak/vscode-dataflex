# dataflex-check: the analysis rules in CI

`packages/df-check` runs the same analysis rules as *DataFlex: Analyze Workspace* from the command
line, without VS Code and without compiling. It is meant for a CI job in front of, or beside, the
build.

It resolves the workspace the way the editor does -- `df-cli config` for the search path, the
DataFlex version the `.sws` asks for -- so a `Use` name means the same file in CI as in the editor.
DataFlex has to be installed on the machine running it; nothing is compiled.

## Building it

```bash
npm install
npm run build --workspace packages/df-check
```

That writes `packages/df-check/dist/dataflex-check.mjs`: one minified file of about 270 KB with
no dependencies. It needs Node 20 or later and nothing else, so it can be committed next to the
pipeline that runs it.

## Running it

```text
node dataflex-check.mjs --sws MyApp\MyApp.sws
```

| Option | Meaning |
|---|---|
| `--sws <file>` | The workspace. Default: the `.sws` in `--root`, or in the current directory. |
| `--root <dir>` | Folder holding the `.sws`. |
| `--cli <df-cli.exe>` | Override the `df-cli` the `.sws` version would pick. |
| `--rules <a,b>` | Run exactly these rules, including ones that are off by default. |
| `--exclude <glob>` | Skip matching files. Repeatable. |
| `--min-severity <level>` | `hint`, `information`, `warning` (default) or `error`. Lower findings are dropped entirely. |
| `--baseline <file>` | Findings recorded here are *known*; the rest are *new*. |
| `--update-baseline` | Write the current findings to `--baseline` and exit 0. |
| `--fail-on <when>` | `new` (default), `any` or `none`: when to exit 2. |
| `--json <file>` | Every finding, each flagged new or known. |
| `--codequality <file>` | GitLab Code Quality report. |
| `--junit <file>` | JUnit XML, one failed test per new finding. |
| `--path-root <dir>` | Report paths relative to this. Default: the current directory, which in GitLab CI is the repository root. |
| `--all` | List known findings on the console too, not only new ones. |

Exit codes: **0** nothing to report, **2** findings (as `--fail-on` decides), **1** the check
could not run -- no `.sws`, no `df-cli`, a workspace `df-cli` cannot fully load, no source files
found, a bad argument, an unreadable baseline. Each of those is an error rather than an empty
result on purpose: in CI, a mistyped path that analysed nothing would otherwise look like a clean
codebase.

The default `--min-severity warning` keeps the tidiness rules (`unused-local`,
`unused-parameter`, ...), which report at hint severity, out of CI. Pass
`--min-severity hint` to include them.

### Rules a CI run reports at warning

| Rule | What it finds |
|---|---|
| `missing-use` | A superclass or mixin the file never loads with a `Use`, directly or through a file it uses, before the line naming it. It compiles only because an earlier file loaded the class. The Studio calls this *External reference to superclass*. |
| `unresolved-use` | A `Use` naming a file that is not on the search path. |
| `dd-class-list` | `DDClassList.xml` against the DD classes in the code: a table DD missing from the list (directly or through inheritance), an entry whose class or file does not exist, an entry under the wrong table, and uses of an unlisted DD. |
| `argument-count` | A call passing the wrong number of arguments. |
| `implicit-global` | A variable outside any method, which is a program-wide global. |

`// df-ignore:<rule>` on a finding's line or the line above silences it, and
`// df-analysis-ignore` silences a whole file, exactly as in the editor.

## The baseline

A codebase that has never been checked has findings already. Without a baseline every pipeline
reports them, and a new one is indistinguishable from the old ones. So record them once:

```text
node dataflex-check.mjs --sws MyApp\MyApp.sws --baseline MyApp\dataflex-check-baseline.json --update-baseline
```

and commit the file. From then on, only findings not in it count as new.

A finding is matched by rule, file and message, **not by line number**, so editing code above a
known finding does not turn it into a new one. Identical findings in one file are told apart by
their order. When findings are fixed, the run says how many baseline entries no longer match;
`--update-baseline` drops them.

## GitLab

A job that warns without stopping the pipeline:

```yaml
check-job:
  stage: build
  needs: []              # runs alongside the build, never waits for it or blocks it
  allow_failure: true    # exit 2 shows as "passed with warnings"
  script:
    - node tools\dataflex-check.mjs --sws MyApp\MyApp.sws `
        --baseline MyApp\dataflex-check-baseline.json `
        --codequality gl-code-quality.json
  artifacts:
    when: always
    reports:
      codequality: gl-code-quality.json
```

`allow_failure: true` also lets a run that could not start (exit 1) pass with a warning; the log
says which it was. To stop the pipeline on that but not on findings, use
`allow_failure: { exit_codes: [2] }` instead.

The Code Quality report holds every finding, known or new. GitLab compares it with the target
branch's report itself and shows a merge request only the findings it adds or fixes.

## Measured on a production web application

774 files, 8 to 12 seconds including building the index:

| Rule | Findings |
|---|---|
| `missing-use` | 218 (165 of them `cTest` / `cTestFixture` in `AppSrc\Tests`) |
| `argument-count` | 41 |
| `dd-class-list` | 7 |
| `unresolved-use` | 0 |

`missing-use` against the Studio's Problem Resolution panel for `WebApp.src`: every file the panel
lists is reported, with the same count. Two files are reported here and not there --
both packages declaring a class with web controls inside it -- because the Studio does not check
objects declared inside a class body, and those are. The dependency is just as real there:
`Object oFileName is a cWebColumn` inside `Class cMyFileGrid` needs `cWebColumn.pkg` loaded
exactly as a top-level object would.

## What it deliberately does not report

- **A class declared nowhere.** The runtime defines classes no source declares -- `cObject`,
  `Array`, `cFtpTransfer`, the `DfBase*` controls -- and nothing lists them all, so "missing" and
  "built in" cannot be told apart. The compiler rejects a class that truly does not exist.
- **A missing `Use` inside an `#IF` block.** The preprocessor is not evaluated, and a branch for
  another platform may name a file that was never there (`#ELSE Use Epend.sl` in a web-only
  workspace).
- **`Use UI`**, which the compiler supplies itself.

For visibility, both sides of an `#IFDEF` count as loaded. Both choices err towards silence.
