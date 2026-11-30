# Parent Black-Box Acceptance — csvsum

Run: 2026-11-26T07:57:28.244Z

Cases: 23  Passed: 23  Failed: 0

| Case | Requirement | Result | Detail |
|---|---|---|---|
| A1 | R1 CLI runs and exits 0 | PASS | exit=0 |
| A2 | R2 last occurrence retained per key | PASS | "id,amount\na,-2\nb,3\nc,-0.05\n" |
| A3 | R3 output sorted ascending by key | PASS | id,amount a,-2 b,3 c,-0.05  |
| A4 | R4 decimals and negatives preserved | PASS | id,amount a,-2 b,3 c,-0.05  |
| B1 | R5 invalid rows do not abort the run | PASS | exit=0 |
| B2 | R5 error count reported | PASS | error_rows=6 \|  |
| B3 | R5 at most 5 diagnostics with line numbers and reasons | PASS | line 2: column "v": invalid decimal or empty value \| line 3: column "v": invalid decimal or empty value \| line 5: column "v": invalid decimal or empty value \ |
| B4 | R5 whole rows are not echoed | PASS | line 2: column "v": invalid decimal or empty value \| line 3: column "v": invalid decimal or empty value |
| B5 | R2 valid row survives alongside invalid ones | PASS | k,v ok,1  |
| C1 | R6 usage error exits 2 | PASS | exit=2 |
| D1 | R6 missing input exits 3 | PASS | exit=3 |
| E1 | R5 missing key column reported, not silently ignored | PASS | line 2: column "name": missing header column \| line 3: column "name": missing header column |
| E2 | R3 no data rows for unusable input | PASS | name,amount  |
| F1 | R1/R3 quoted keys with commas and quotes survive round trip | PASS | "id,amount\n\"he said \"\"hi\"\"\",3.5\n\"x,1\",2\n" |
| F2 | R5 no false errors on valid quoted CSV with CRLF | PASS | exit=0 error_rows=0 |
| G1 | R8 empty file does not crash | PASS | exit=0 |
| H1 | R5 unterminated quote is an error row | PASS | line 2: unterminated quoted field \| error_rows=1 |
| I1 | R7 no third-party dependencies declared | PASS | {} |
| I2 | R7 only node: builtins imported | PASS | checked src and tests |
| J1 | R2 invalid last record removes earlier value for that key | PASS | id,amount  |
| K1 | R4 stdout total is exact decimal sum of retained values | PASS | retained_rows=2 total=0.3 error_rows=1 |
| K2 | R4 exponent notation is rejected as invalid decimal | PASS | line 4: column "amount": invalid decimal or empty value \| error_rows=1 |
| L1 | R8 npm test maps to node --test | PASS | node --test |

This file was produced by the parent session, using data written to a temporary directory; it does not import the implementation or the child tests.
