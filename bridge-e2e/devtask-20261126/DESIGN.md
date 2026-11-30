# csvsum design

## Modules and functions

One CommonJS executable `src/csvsum.js`, isolated by a local package.json.
- `parseArgs`: strict four option/value pairs, rejects unknown/duplicate/missing options or blank values.
- `parseCsv`: state machine producing `{fields,line,error}` records. Tracks physical lines and logical record starting lines; strips initial BOM. States: start, bare, quoted, closed. Doubled quotes decode inside quoted fields. Unexpected quote / characters after quote mark a record invalid and recover at the next unquoted record delimiter. An unterminated quoted field consumes through EOF and marks one invalid record (cannot safely infer interior record boundaries).
- `decimal`: converts signed base-10 fixed-point text to a BigInt coefficient and scale. No binary floating-point conversion.
- `formatDecimal`: canonical decimal string, no exponent, trailing fractional zeroes removed, negative zero becomes zero.
- `summarize`: validate header/rows, Map replacement on each identifiable key; invalid last rows delete older entries. Sort retained keys using JS default string sort. Align decimal scales and add BigInt coefficients for the global total. Each output row is the retained value for that key, not duplicate accumulation.
- `csvField`: quote commas, quotes and newlines; double quotes.
- `main`: read input, write two-column CSV, print machine-readable stdout summary, capped stderr diagnostics and error count; return prescribed status. Generic I/O errors reveal only operation and error code, not file contents/paths.

## Error policy

One count per invalid logical data row; first applicable reason only: CSV syntax, missing/ambiguous selected column, wrong field count, blank key, invalid numeric value. Selected column names in diagnostics are JSON escaped, preventing multiline injection. Store only first five summaries, never row content. Structural/header failures do not terminate the scan. Header-only files have zero data errors. No invalid decimal contributes to the total.

## Complexity and boundaries

Read entire file; parse all records before summarization. For input length B, N records and K retained keys: O(B + K log K) ordinary parsing/sorting work, with additional key comparison length and BigInt digit/scale costs. Space O(B + K + D), where D is decimal arithmetic storage; diagnostics O(5). Extremely large files/decimal scales can exhaust memory; this is not a streaming or resource-bounded service. Output writes are not atomic. Input and output may be the same path because input is fully read first. No file-system sandbox is provided by the CLI itself.

## Verification design

node:test launches the real CLI using process.execPath. Each test gets an mkdtemp directory under this project's tests directory and registers recursive cleanup. Exact files, stdout/stderr, and process status are asserted. Additional manifest/import checks establish absence of runtime dependencies. Raw execution logs and a manually checked synthetic fixture will be retained under evidence/ and samples/.
