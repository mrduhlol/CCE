import { posix } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';

const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_XML_PART = 16 * 1024 * 1024;
const MAX_EXPANDED = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 4096;
const MAX_ROWS = 50_000;
const MAX_FIELD = 32_767;
const MAX_COLUMNS = 16_384;

function fail(message) {
  throw new Error(message);
}

function decode(buffer, allowUtf16 = false) {
  let encoding = 'utf-8';
  if (allowUtf16 && buffer[0] === 0xff && buffer[1] === 0xfe) encoding = 'utf-16le';
  if (allowUtf16 && buffer[0] === 0xfe && buffer[1] === 0xff) encoding = 'utf-16be';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(buffer);
  } catch {
    fail('Invalid text encoding in roster.');
  }
}

function* csvRows(source) {
  const unquoted = /[^",\r\n]*/y;
  let offset = 0;
  while (offset < source.length) {
    const row = [];
    let column = 0;
    while (true) {
      let field;
      if (source[offset] === '"') {
        field = '';
        offset++;
        while (true) {
          const end = source.indexOf('"', offset);
          if (end === -1) fail('Unclosed quoted CSV field.');
          if (field.length + end - offset > MAX_FIELD) fail('Roster field is too long.');
          field += source.slice(offset, end);
          offset = end + 1;
          if (source[offset] !== '"') break;
          field += '"';
          offset++;
        }
      } else {
        unquoted.lastIndex = offset;
        [field] = unquoted.exec(source);
        offset = unquoted.lastIndex;
      }
      putCell(row, column++, field);
      const separator = source[offset++];
      if (separator === ',') continue;
      if (separator === '\r' && source[offset] === '\n') offset++;
      if (separator !== undefined && separator !== '\r' && separator !== '\n') {
        fail('Invalid quote or separator in CSV.');
      }
      break;
    }
    yield row;
  }
}

function putCell(row, column, value) {
  if (column >= MAX_COLUMNS) fail('Roster has too many columns.');
  if (value.length > MAX_FIELD) fail('Roster field is too long.');
  if (column < 2) row[column] = value;
  else if (value.trim()) row[2] = true;
}

function zipReader(buffer) {
  let end = buffer.length - 22;
  const earliestEnd = Math.max(0, end - 65_535);
  for (; end >= earliestEnd; end--) {
    if (buffer.readUInt32LE(end) === 0x06054b50 &&
        end + 22 + buffer.readUInt16LE(end + 20) === buffer.length) break;
  }
  if (end < earliestEnd) fail('Invalid XLSX ZIP directory.');

  const count = buffer.readUInt16LE(end + 10);
  const directorySize = buffer.readUInt32LE(end + 12);
  const directory = buffer.readUInt32LE(end + 16);
  if (buffer.readUInt32LE(end + 4) !== 0 || buffer.readUInt16LE(end + 8) !== count ||
      count > MAX_ZIP_ENTRIES || directory + directorySize !== end) {
    fail('Unsupported XLSX ZIP directory.');
  }

  const entries = new Map();
  let offset = directory;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || buffer.readUInt32LE(offset) !== 0x02014b50) {
      fail('Invalid XLSX ZIP entry.');
    }
    const nameStart = offset + 46;
    const nameEnd = nameStart + buffer.readUInt16LE(offset + 28);
    const next = nameEnd + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
    if (next > end || buffer.readUInt16LE(offset + 34) !== 0) fail('Invalid XLSX ZIP entry.');
    const name = decode(buffer.subarray(nameStart, nameEnd));
    if (entries.has(name)) fail('Duplicate XLSX ZIP entry.');
    entries.set(name, {
      flags: buffer.readUInt16LE(offset + 8),
      method: buffer.readUInt16LE(offset + 10),
      checksum: buffer.readUInt32LE(offset + 16),
      compressedSize: buffer.readUInt32LE(offset + 20),
      size: buffer.readUInt32LE(offset + 24),
      local: buffer.readUInt32LE(offset + 42),
    });
    offset = next;
  }
  if (offset !== end) fail('Invalid XLSX ZIP directory length.');

  let expanded = 0;
  return (name) => {
    const entry = entries.get(name);
    if (!entry) return undefined;
    const { flags, method, checksum, compressedSize, size, local } = entry;
    if (size > MAX_XML_PART || size > MAX_EXPANDED - expanded) {
      fail('Expanded XLSX content is too large.');
    }
    if (flags & 1 || (method !== 0 && method !== 8)) fail('Unsupported XLSX ZIP compression.');
    if (local + 30 > directory || buffer.readUInt32LE(local) !== 0x04034b50 ||
        buffer.readUInt16LE(local + 6) !== flags || buffer.readUInt16LE(local + 8) !== method) {
      fail('Invalid XLSX ZIP local header.');
    }

    const nameEnd = local + 30 + buffer.readUInt16LE(local + 26);
    const start = nameEnd + buffer.readUInt16LE(local + 28);
    if (start + compressedSize > directory || decode(buffer.subarray(local + 30, nameEnd)) !== name) {
      fail('Invalid XLSX ZIP entry bounds.');
    }
    const compressed = buffer.subarray(start, start + compressedSize);
    let content;
    try {
      content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: size + 1 });
    } catch {
      fail('Could not decompress XLSX content within its declared size.');
    }
    if (content.length !== size || crc32(content) !== checksum) fail('Invalid XLSX ZIP content.');
    expanded += size;
    return content;
  };
}

const xmlEntities = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"],
]);

function xmlText(value) {
  return value.replace(/&(?:([^&;]+);)?/g, (_, entity) => {
    if (xmlEntities.has(entity)) return xmlEntities.get(entity);
    let code;
    if (/^#[0-9]+$/.test(entity)) code = Number(entity.slice(1));
    else if (/^#x[0-9a-f]+$/i.test(entity)) code = Number.parseInt(entity.slice(2), 16);
    if (code === 9 || code === 10 || code === 13 ||
        (code >= 32 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff)) return String.fromCodePoint(code);
    fail('Unsupported entity in XLSX XML.');
  });
}

function localName(name) {
  return name.slice(name.indexOf(':') + 1);
}

// Only the XML constructs used by OOXML are needed. In particular, no DTD is accepted.
function* xmlEvents(buffer) {
  if (!buffer) fail('Missing XLSX XML part.');
  const source = decode(buffer, true).replace(/\r\n?/g, '\n');
  const tokens = /[^<]+|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([\w:.-]+)/y;
  const endTag = /\s*>/y;
  const endStartTag = /\s*(\/?)>/y;
  const attribute = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const names = [];
  const paths = [];
  let rootSeen = false;
  while (tokens.lastIndex < source.length) {
    const token = tokens.exec(source);
    if (!token) fail('Invalid or unsupported XLSX XML.');
    const [raw, cdata, closing, name] = token;
    if (raw.startsWith('<!--') || raw.startsWith('<?')) continue;
    const path = paths.at(-1);
    if (!name) {
      const value = cdata ?? xmlText(raw);
      if (path) yield { path, value };
      else if (value.trim() || cdata !== undefined) fail('Invalid XLSX XML document.');
      continue;
    }
    if (closing) {
      endTag.lastIndex = tokens.lastIndex;
      if (!endTag.test(source) || name !== names.pop()) fail('Mismatched XLSX XML element.');
      tokens.lastIndex = endTag.lastIndex;
      yield { path: paths.pop(), close: true };
      continue;
    }
    if (!path) {
      if (rootSeen) fail('Multiple roots in XLSX XML part.');
      rootSeen = true;
    }
    if (names.length >= 64) fail('XLSX XML is nested too deeply.');
    const attributes = Object.create(null);
    attribute.lastIndex = tokens.lastIndex;
    let offset = attribute.lastIndex;
    for (let match; (match = attribute.exec(source)); offset = attribute.lastIndex) {
      const [, key, doubleQuoted, singleQuoted] = match;
      const local = localName(key);
      if (key !== 'xmlns' && !key.startsWith('xmlns:')) {
        if (Object.hasOwn(attributes, local)) fail('Duplicate XLSX XML attribute.');
        attributes[local] = xmlText(doubleQuoted ?? singleQuoted);
      }
    }
    endStartTag.lastIndex = offset;
    const end = endStartTag.exec(source);
    if (!end) fail('Invalid XLSX XML start tag.');
    tokens.lastIndex = endStartTag.lastIndex;
    const nextPath = path ? `${path}/${localName(name)}` : localName(name);
    yield { path: nextPath, attributes };
    if (end[1]) yield { path: nextPath, close: true };
    else {
      names.push(name);
      paths.push(nextPath);
    }
  }
  if (!rootSeen || names.length) fail('Incomplete XLSX XML part.');
}

function relationshipPath(source) {
  return posix.join(posix.dirname(source), '_rels', `${posix.basename(source)}.rels`);
}

function relationshipTarget(source, relationship) {
  const { Target, TargetMode } = relationship ?? {};
  if (!Target || TargetMode === 'External' || /[:\\?#]/.test(Target)) {
    fail('Missing or unsupported XLSX relationship target.');
  }
  return posix.resolve('/', posix.dirname(source), Target).slice(1);
}

function relationships(buffer) {
  const result = new Map();
  for (const { path, attributes } of xmlEvents(buffer)) {
    if (path === 'Relationships/Relationship' && attributes) {
      if (!attributes.Id || result.has(attributes.Id)) fail('Invalid XLSX relationship ID.');
      result.set(attributes.Id, attributes);
    }
  }
  return result;
}

function excelText(value) {
  return value.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)));
}

function appendText(current, value) {
  if (current.length + value.length > MAX_FIELD * 7) fail('Roster field is too long.');
  return current + value;
}

function sharedStrings(buffer) {
  const strings = [];
  let current = '';
  for (const { path, value, close } of xmlEvents(buffer)) {
    if (value !== undefined && (path === 'sst/si/t' || path === 'sst/si/r/t')) {
      current = appendText(current, value);
    }
    if (close && path === 'sst/si') {
      if (strings.length >= 4 * MAX_ROWS) fail('XLSX has too many shared strings.');
      strings.push(excelText(current));
      current = '';
    }
  }
  return strings;
}

function columnIndex(reference) {
  const match = /^([A-Z]{1,3})[1-9][0-9]*$/.exec(reference);
  if (!match) fail('Invalid XLSX cell reference.');
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  return column - 1;
}

function* sheetRows(buffer, strings) {
  const rowPath = 'worksheet/sheetData/row';
  const cellPath = `${rowPath}/c`;
  let row;
  let column;
  let type;
  let current;
  let first = true;
  for (const { path, attributes, value, close } of xmlEvents(buffer)) {
    if (path === rowPath) {
      if (attributes) {
        if (first && attributes.r !== undefined && attributes.r !== '1') {
          fail('The roster header must be in the first row.');
        }
        first = false;
        row = [];
        column = -1;
      }
      if (close) yield row;
    } else if (path === cellPath) {
      if (attributes) {
        const next = attributes.r ? columnIndex(attributes.r) : column + 1;
        if (next <= column) fail('XLSX cells are out of column order.');
        column = next;
        type = attributes.t;
        if (type === 'e' || type === 'b') {
          fail(`XLSX cell ${attributes.r || 'in column ' + (column + 1)} contains an error or Boolean value. Use text or a number.`);
        }
        current = '';
      }
      if (close) {
        let content = current;
        if (type === 's') {
          const index = current.trim();
          if (!/^\d+$/.test(index) || strings[Number(index)] === undefined) {
            fail('Invalid XLSX shared string index.');
          }
          content = strings[Number(index)];
        } else if (type === 'inlineStr' || type === 'str') {
          content = excelText(current);
        }
        putCell(row, column, content);
      }
    } else if (value !== undefined && (path === `${cellPath}/v` ||
        path === `${cellPath}/is/t` || path === `${cellPath}/is/r/t`)) {
      current = appendText(current, value);
    }
  }
}

function xlsxRows(buffer) {
  const read = zipReader(buffer);
  const packageLinks = read('_rels/.rels');
  const workbook = packageLinks
    ? relationshipTarget('', [...relationships(packageLinks).values()]
      .find(({ Type }) => Type?.endsWith('/officeDocument')))
    : 'xl/workbook.xml';
  let sheetId;
  for (const { path, attributes } of xmlEvents(read(workbook))) {
    if (sheetId === undefined && path === 'workbook/sheets/sheet' && attributes) {
      sheetId = attributes.id ?? '';
    }
  }
  if (!sheetId) fail('XLSX has no worksheet.');
  const links = relationships(read(relationshipPath(workbook)));
  const sheet = links.get(sheetId);
  if (!sheet?.Type?.endsWith('/worksheet')) fail('The first XLSX sheet must be a worksheet.');
  const stringsLink = [...links.values()].find(({ Type }) => Type?.endsWith('/sharedStrings'));
  const strings = stringsLink ? sharedStrings(read(relationshipTarget(workbook, stringsLink))) : [];
  return sheetRows(read(relationshipTarget(workbook, sheet)), strings);
}

export function parseRoster(buffer, format) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('Roster input must be a Buffer.');
  if (format !== 'xlsx' && format !== 'csv') fail('Roster format must be xlsx or csv.');
  if (buffer.length > MAX_UPLOAD) fail('Roster upload exceeds 10 MiB.');

  const rows = format === 'csv' ? csvRows(decode(buffer)) : xlsxRows(buffer);
  const roster = [];
  let rowNumber = 0;
  for (const [rollNumber = '', name = '', extra] of rows) {
    rowNumber++;
    if (rowNumber > MAX_ROWS + 1) fail('Roster has too many rows.');
    const roll = rollNumber.trim();
    const student = name.trim();
    if (rowNumber === 1) {
      if (roll !== 'roll_number' || student !== 'name' || extra) {
        fail('Roster header must be roll_number,name.');
      }
    } else if (roll || student || extra) {
      if (!roll || !student || extra) fail(`Invalid roster data in row ${rowNumber}.`);
      roster.push({ rollNumber: roll, name: student });
    }
  }
  if (!rowNumber) fail('Roster header must be roll_number,name.');
  return roster;
}
