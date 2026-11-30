#!/usr/bin/env node
'use strict';
const fs = require('node:fs');

function parseArgs(argv) {
  const opts = {};
  const allowed = new Set(['--in', '--out', '--key', '--sum']);
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i], value = argv[i + 1];
    if (!allowed.has(name) || Object.hasOwn(opts, name) ||
        !value || !value.trim() || value.startsWith('--')) return null;
    opts[name] = value;
  }
  return Object.keys(opts).length === 4 ? opts : null;
}

function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  if (!text.length) return [];
  const records = [];
  let fields = [], field = '', state = 'start', error = null;
  let line = 1, startLine = 1, active = false;
  function finish() {
    fields.push(field);
    records.push({ fields, line: startLine, error });
    fields = []; field = ''; state = 'start'; error = null; active = false;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const newline = c === '\r' || c === '\n';
    if (newline) {
      const separator = c === '\r' && text[i + 1] === '\n' ? '\r\n' : c;
      if (separator.length === 2) i++;
      if (state === 'quoted') { field += separator; active = true; }
      else finish();
      line++;
      if (state !== 'quoted') startLine = line;
      continue;
    }
    active = true;
    if (state === 'quoted') {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else state = 'closed';
      } else field += c;
    } else if (c === ',') {
      fields.push(field); field = ''; state = 'start';
    } else if (state === 'start' && c === '"') state = 'quoted';
    else {
      if (state === 'closed' || c === '"') error ||= 'invalid CSV quoting';
      field += c; state = 'bare';
    }
  }
  if (active) {
    if (state === 'quoted') error ||= 'unterminated quoted field';
    finish();
  }
  return records;
}

function decimal(raw) {
  const value = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = value.replace(/^[+-]/, '').split('.');
  return { coefficient: BigInt((negative ? '-' : '') + (whole || '0') + fraction), scale: fraction.length };
}
function formatDecimal({ coefficient, scale }) {
  const negative = coefficient < 0n;
  let digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, '0');
  if (scale) digits = (digits.slice(0, -scale) + '.' + digits.slice(-scale)).replace(/0+$/, '').replace(/\.$/, '');
  return (negative ? '-' : '') + digits;
}
function csvField(value) {
  return /[,"\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}
function summarize(records, keyColumn, sumColumn) {
  const retained = new Map(), diagnostics = [];
  let errors = 0;
  const header = records[0];
  const keyIndex = header ? header.fields.indexOf(keyColumn) : -1;
  const sumIndex = header ? header.fields.indexOf(sumColumn) : -1;
  const columnProblem = !header ? null : header.error ? 'invalid CSV header' :
    keyIndex < 0 ? `column ${JSON.stringify(keyColumn)}: missing header column` :
    sumIndex < 0 ? `column ${JSON.stringify(sumColumn)}: missing header column` :
    header.fields.filter(x => x === keyColumn).length !== 1 ? `column ${JSON.stringify(keyColumn)}: ambiguous header column` :
    header.fields.filter(x => x === sumColumn).length !== 1 ? `column ${JSON.stringify(sumColumn)}: ambiguous header column` : null;
  for (const record of records.slice(1)) {
    const key = keyIndex >= 0 ? record.fields[keyIndex] : undefined;
    const identifiable = typeof key === 'string' && key.trim() !== '';
    let reason = record.error || columnProblem;
    let value = null;
    if (!reason && record.fields.length !== header.fields.length) reason = 'column count mismatch';
    if (!reason && !identifiable) reason = `column ${JSON.stringify(keyColumn)}: missing key value`;
    if (!reason) {
      value = decimal(record.fields[sumIndex]);
      if (!value) reason = `column ${JSON.stringify(sumColumn)}: invalid decimal or empty value`;
    }
    if (reason) {
      errors++;
      if (diagnostics.length < 5) diagnostics.push(`line ${record.line}: ${reason}`);
      if (identifiable) retained.delete(key);
    } else retained.set(key, value);
  }
  let total = { coefficient: 0n, scale: 0 };
  const rows = [csvField(keyColumn) + ',' + csvField(sumColumn)];
  for (const key of [...retained.keys()].sort()) {
    const value = retained.get(key);
    const scale = Math.max(total.scale, value.scale);
    total = { coefficient: total.coefficient * 10n ** BigInt(scale - total.scale) +
      value.coefficient * 10n ** BigInt(scale - value.scale), scale };
    rows.push(csvField(key) + ',' + formatDecimal(value));
  }
  return { output: rows.join('\n') + '\n', total: formatDecimal(total), retained: retained.size, errors, diagnostics };
}
function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) {
    console.error('Usage: node src/csvsum.js --in <file> --out <file> --key <column> --sum <column>');
    return 2;
  }
  let input;
  try { input = fs.readFileSync(opts['--in'], 'utf8'); }
  catch (error) {
    console.error(`input read failed: ${error.code || 'IO_ERROR'}`);
    return error.code === 'ENOENT' ? 3 : 1;
  }
  const result = summarize(parseCsv(input), opts['--key'], opts['--sum']);
  try { fs.writeFileSync(opts['--out'], result.output, 'utf8'); }
  catch (error) { console.error(`output write failed: ${error.code || 'IO_ERROR'}`); return 1; }
  for (const diagnostic of result.diagnostics) console.error(diagnostic);
  console.error(`error_rows=${result.errors}`);
  console.log(`retained_rows=${result.retained} total=${result.total} error_rows=${result.errors}`);
  return 0;
}
if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { parseArgs, parseCsv, decimal, formatDecimal, csvField, summarize, main };
