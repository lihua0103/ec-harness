# Execution evidence

Date: 2026-11-26. Runtime: v24.9.0. Working directory: bridge-e2e/devtask-20261126. No installation or network access.

## Automated tests

Command actually executed: `node --test`. Exit code: 0.

```text
ℹ tests 20
ℹ suites 0
ℹ pass 20
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 6628.8059
```

20 tests passed, 0 failed; no cancellations, skips, or todos. Full per-test output: [evidence/node-test.log](evidence/node-test.log); exact runtime and status: [evidence/node-test-status.json](evidence/node-test-status.json). npm test maps exactly to node --test in package.json; manifest mapping is tested (npm itself was not separately executed).

## Manual synthetic sample

Command actually executed:

```text
node src/csvsum.js --in samples/input.csv --out samples/output.csv --key id --sum value
```

Input (samples/input.csv):

```csv
id,value,note
z,1.25,synthetic
a,10,old
b,-2.5,synthetic
a,3.75,new
bad,NaN,synthetic
x,,synthetic
short
```

Output (samples/output.csv):

```csv
id,value
a,3.75
b,-2.5
z,1.25
```

stdout:

```text
retained_rows=3 total=2.5 error_rows=3
```

stderr:

```text
line 6: column "value": invalid decimal or empty value
line 7: column "value": invalid decimal or empty value
line 8: column count mismatch
error_rows=3
```

Exit code: 0. Expected last a=3.75, b=-2.5, z=1.25; total=2.5 and three bad rows. Actual files, stdout, stderr, and status were checked by assertions in evidence/verify.cjs.

## Self-check and repair history

The first node --test execution also passed all 20 tests (raw log: evidence/node-test-initial.log). A subsequent shell printf wrapper failed, yielding tool-level status 2 despite the successful test run. Replaced that wrapper with evidence/verify.cjs, re-executed the full suite, and asserted the real child status. No failed test or manual sample was suppressed, and no requirement was weakened. No implementation/test repair was needed.

## Remaining limits

Only Node v24.9.0 on this Windows environment was executed; Node 20 compatibility relies on built-in APIs, not a separately run Node 20 binary. Entire input is in memory; huge files/numbers, interrupted writes, invalid UTF-8, filesystem races and platform permission matrices are not covered. Fixed-point decimal syntax intentionally excludes exponent notation. Unterminated quotes consume the remainder as one bad record. Invalid identifiable last rows remove earlier values rather than falling back to stale data.
