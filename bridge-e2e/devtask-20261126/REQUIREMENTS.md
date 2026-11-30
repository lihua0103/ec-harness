# csvsum requirements

Scope: standalone Node 20+ CLI; synthetic data only. All project artifacts remain in this directory. No network, dependencies, or git commits.

| ID | Acceptance criterion | 验收方法 |
|---|---|---|
| R1 | Accept exactly --in FILE --out FILE --key COLUMN --sum COLUMN in any order. | Spawn the documented CLI and inspect files/status. |
| R2 | Deduplicate by exact key string; retain the last occurrence, not the sum of duplicates. An identifiable invalid last occurrence removes any earlier value. | Duplicate and invalid-last black-box tests. |
| R3 | Output CSV header is the selected key and sum column, only those two columns; rows sorted by JS string lexicographic order, not locale or numeric order. | Exact output assertions including numeric-looking and quoted keys. |
| R4 | Sum retained valid decimal values exactly; support signs and fractions. Reject empty, NaN, Infinity, hexadecimal and exponent notation. | Decimal, precision, and invalid numeric tests; stdout total assertion. |
| R5 | Invalid rows do not stop processing; count each once; stderr reports count and first five summaries with physical starting line and column/reason only, never row values. Missing selected header columns invalidate each data row. | Missing/extra columns, absent key header, blank key, malformed CSV, privacy and diagnostic-cap tests. |
| R6 | Success including bad data: 0; invalid arguments: 2; missing input: 3. Other I/O failures: 1. | Process exit-code tests. |
| R7 | Node built-ins only; no install needed. | Check package manifest and imports; execute standalone tests. |
| R8 | npm test is exactly node --test; node:test tests use isolated temporary directories inside this artifact directory, clean up, and import no repository code. Cover R2-R7 and empty file, duplicates, negative/fractional values, invalid rows, absent key column, invalid args. | Run node --test and npm test, retain real logs. |

## Clarifications (do not remove R1-R8)

CSV output contains one retained value per key. The overall sum across retained keys is additionally reported as `total=<decimal>` on stdout with retained/error counts. This avoids adding an unwanted total row or extra column. Invalid duplicates cannot resurrect stale data. Rows without an identifiable nonblank key cannot replace a prior key.

Input: UTF-8, optional initial BOM, comma delimiter, LF/CRLF/CR record separators, quoted fields with doubled quotes and embedded newlines. Exact nonblank keys are preserved; numeric surrounding whitespace is ignored. Missing header columns are data errors, not CLI errors. Empty file emits the requested header with total zero. Duplicate header names are treated as ambiguous selected columns (all data rows invalid). Blank data records are invalid, except a final record terminator does not create a row.
