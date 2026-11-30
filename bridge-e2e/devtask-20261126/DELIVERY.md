# Delivery report

All artifacts are under bridge-e2e/devtask-20261126/. No third-party dependencies, network access, or git commits were used.

## Artifacts

- REQUIREMENTS.md: R1-R8 acceptance criteria and verification methods.
- DESIGN.md: parser, functions, diagnostics, arithmetic, complexity and limitations.
- src/csvsum.js: executable CLI.
- package.json: standalone CommonJS scope, Node >=20, npm test = node --test.
- tests/csvsum.test.mjs: 20 isolated node:test black-box tests.
- EVIDENCE.md: actual commands, runtime, result summary and manual input/output.
- evidence/verify.cjs: repeatable full test and manual sample verification.
- evidence/node-test-initial.log: first execution, 20 pass / 0 fail.
- evidence/node-test.log: final execution, 20 pass / 0 fail.
- evidence/node-test-status.json: final command/runtime/exit status.
- samples/input.csv, samples/output.csv: synthetic manual fixture.
- samples/stdout.txt, samples/stderr.txt, samples/status.json: real sample process results.
- DELIVERY.md: this report.

## Results

Node v24.9.0: node --test ran twice, each 20 pass / 0 fail / 0 skipped / 0 cancelled / 0 todo. Final child exit code 0. Manual sample exit 0, exact output and diagnostics verified. Sample retained a=3.75, b=-2.5, z=1.25; global total=2.5; error_rows=3.

The first shell wrapper had a printf failure after successful tests. Replaced the wrapper with built-in Node process capture and reran; no implementation or test failures remain. npm test mapping is verified; npm was not separately invoked.

## Traceability

| Requirement | Implementation location | Actual verification |
|---|---|---|
| R1 | src/csvsum.js: parseArgs, main | CLI spawn, reordered options and manual sample |
| R2 | src/csvsum.js: summarize, retained Map set/delete | duplicate key, invalid-last and structural-invalid-last tests |
| R3 | src/csvsum.js: summarize default sort, csvField | exact two-column output, lexicographic keys and quoted/multiline keys |
| R4 | src/csvsum.js: decimal, formatDecimal, summarize BigInt total | signed fractions, large decimals, exact total, seven invalid forms |
| R5 | src/csvsum.js: parseCsv, summarize diagnostics, main stderr | missing headers/fields, blank keys, bad quotes, seven errors capped at five, privacy and physical line assertions |
| R6 | src/csvsum.js: parseArgs and main return codes | normal 0, usage 2, missing input 3; additional output error 1 |
| R7 | src/csvsum.js: node:fs only; package.json | builtin import and no-dependencies assertions, standalone child processes |
| R8 | tests/csvsum.test.mjs; package.json scripts.test | actual node --test: all 20 passed; all mandated boundaries covered |

## Remaining risks / uncovered items

- Only Node v24.9.0 was actually run; Node 20 itself and other OS versions were not tested.
- Whole-file parsing and unlimited decimal precision can exhaust resources on extreme input.
- Writes are not atomic; interrupted writes, filesystem races/permission matrices and invalid UTF-8 are not tested.
- Decimal grammar is fixed-point, not exponent notation. Global total is stdout metadata, not an extra CSV row/column.
- An identifiable invalid last row removes earlier data; no stale-value fallback. An unterminated quoted record consumes the rest of the input as one error.
