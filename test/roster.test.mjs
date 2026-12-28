import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { parseRoster } from '../roster.mjs';

const csv = (text) => parseRoster(Buffer.from(text), 'csv');

test('CSV preserves leading zeroes, trims fields and accepts BOM, line endings and trailing blanks', () => {
  assert.deepEqual(csv('\ufeff roll_number , name \r\n 001 , Alice \r\n002,Bob\n\n'), [
    { rollNumber: '001', name: 'Alice' }, { rollNumber: '002', name: 'Bob' },
  ]);
});

test('CSV parses quoted commas, newlines and escaped quotes', () => {
  assert.deepEqual(csv('roll_number,name\n" 001 "," Smith,\n ""Alice"" "\n'), [
    { rollNumber: '001', name: 'Smith,\n "Alice"' },
  ]);
});

test('CSV rejects malformed roster input', () => {
  for (const input of ['number,name\n1,A', 'roll_number,name\n1,A,extra',
    'roll_number,name\n1,', 'roll_number,name\n,A', 'roll_number,name\n1,"open']) {
    assert.throws(() => csv(input));
  }
  assert.throws(() => parseRoster(Buffer.from([0xff]), 'csv'), /encoding/i);
  assert.throws(() => parseRoster(Buffer.alloc(10 * 1024 * 1024 + 1), 'csv'), /10 MiB/);
});

// Minimal real ZIP archive with local headers, central directory and optional data descriptors.
function zip(entries, { descriptor = false, badCrc = false, declaredSize } = {}) {
  const locals = [], central = []; let offset = 0;
  for (const [name, value] of entries) {
    const filename = Buffer.from(name), data = Buffer.from(value), compressed = deflateRawSync(data);
    const checksum = (crc32(data) ^ (badCrc ? 1 : 0)) >>> 0;
    const size = declaredSize ?? data.length, flags = descriptor ? 8 : 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6); local.writeUInt16LE(8, 8);
    if (!descriptor) { local.writeUInt32LE(checksum, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(size, 22); }
    local.writeUInt16LE(filename.length, 26);
    const dd = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) { dd.writeUInt32LE(0x08074b50); dd.writeUInt32LE(checksum, 4); dd.writeUInt32LE(compressed.length, 8); dd.writeUInt32LE(size, 12); }
    locals.push(local, filename, compressed, dd);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(checksum, 16);
    cd.writeUInt32LE(compressed.length, 20); cd.writeUInt32LE(size, 24); cd.writeUInt16LE(filename.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, filename); offset += local.length + filename.length + compressed.length + dd.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
const workbook = '<workbook xmlns:r="urn:r"><sheets><sheet r:id="rId1"/></sheets></workbook>';
const rels = '<Relationships><Relationship Id="rId1" Type="urn:types/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="urn:types/sharedStrings" Target="sharedStrings.xml"/></Relationships>';
const strings = '<sst><si><t>roll_number</t></si><si><t>name</t></si><si><t> 001 </t></si><si><t> Alice_x0020_Smith </t></si></sst>';
const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c></row><row r="3"><c r="A3"><v>42</v></c><c r="B3" t="inlineStr"><is><t> Bob_x0020_Jones </t></is></c></row></sheetData></worksheet>';
function parts(overrides = {}) {
  return Object.entries({ 'xl/workbook.xml': workbook, 'xl/_rels/workbook.xml.rels': rels,
    'xl/sharedStrings.xml': strings, 'xl/worksheets/sheet1.xml': sheet, ...overrides }).filter(([, value]) => value !== null);
}
const xlsx = (entries, options) => parseRoster(zip(entries, options), 'xlsx');

test('Excel errors and Booleans cannot become roll numbers or names', () => {
  for (const ref of ['A3', 'B3']) {
    for (const [type, value] of [['e', '#REF!'], ['b', '1']]) {
      const invalid = sheet.replace(new RegExp(`<c r="${ref}".*?</c>`), `<c r="${ref}" t="${type}"><v>${value}</v></c>`);
      assert.throws(() => xlsx(parts({ 'xl/worksheets/sheet1.xml': invalid })), new RegExp(ref));
    }
  }
});

test('XLSX reads shared, inline, numeric and Excel escaped values, with data descriptors', () => {
  for (const descriptor of [false, true]) assert.deepEqual(xlsx(parts(), { descriptor }), [
    { rollNumber: '001', name: 'Alice Smith' }, { rollNumber: '42', name: 'Bob Jones' },
  ]);
});

test('XLSX rejects dangerous or malformed archives and worksheets', () => {
  assert.throws(() => xlsx(parts({ 'xl/workbook.xml': '<!DOCTYPE workbook [<!ENTITY x SYSTEM "file:///secret">]><workbook>&x;</workbook>' })));
  assert.throws(() => xlsx(parts(), { badCrc: true }), /content/i);
  assert.throws(() => xlsx(parts(), { declaredSize: 17 * 1024 * 1024 }), /large/i);
  assert.throws(() => xlsx(parts(), { declaredSize: 1 }), /decompress|content/i);
  assert.throws(() => xlsx([...parts(), parts()[0]]), /duplicate/i);
  assert.throws(() => xlsx(parts({ 'xl/worksheets/sheet1.xml': null })), /missing/i);
  assert.throws(() => xlsx(parts({ 'xl/worksheets/sheet1.xml': sheet.replace('r="B1"', 'r="A1"') })), /order/i);
  assert.throws(() => xlsx(parts({ 'xl/worksheets/sheet1.xml': sheet.replace('row r="1"', 'row r="2"') })), /first row/i);
});
