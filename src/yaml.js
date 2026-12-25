'use strict';

function stripComment(line) {
  let single = false, double = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (double) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') double = false;
      continue;
    }
    if (single) {
      if (ch === "'") {
        if (line[i + 1] === "'") { i++; continue; }
        single = false;
      }
      continue;
    }
    if (ch === "'") single = true;
    else if (ch === '"') double = true;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

function findColon(s, flow = false) {
  let single = false, double = false, depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (double) {
      if (ch === '\\') i++;
      else if (ch === '"') double = false;
      continue;
    }
    if (single) {
      if (ch === "'") {
        if (s[i + 1] === "'") i++;
        else single = false;
      }
      continue;
    }
    if (ch === "'") single = true;
    else if (ch === '"') double = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === ':' && depth === 0 && (flow || i + 1 === s.length || /\s/.test(s[i + 1]))) return i;
  }
  return -1;
}

function splitFlow(s) {
  const parts = [];
  let start = 0, depth = 0, single = false, double = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (double) {
      if (ch === '\\') i++;
      else if (ch === '"') double = false;
      continue;
    }
    if (single) {
      if (ch === "'") {
        if (s[i + 1] === "'") i++;
        else single = false;
      }
      continue;
    }
    if (ch === "'") single = true;
    else if (ch === '"') double = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) { parts.push(s.slice(start, i)); start = i + 1; }
  }
  parts.push(s.slice(start));
  return parts;
}

function scalar(raw) {
  raw = String(raw).trim();
  if (raw === '') return '';
  if (raw === 'null' || raw === 'Null' || raw === 'NULL' || raw === '~') return null;
  if (raw === 'true' || raw === 'True' || raw === 'TRUE') return true;
  if (raw === 'false' || raw === 'False' || raw === 'FALSE') return false;
  if (/^-?(?:\d+|\d*\.\d+)(?:[eE][+-]?\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1).replace(/''/g, "'");
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try { return JSON.parse(raw); } catch {
      return raw.slice(1, -1).replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
  }
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlow(inner).map((p) => p.trim()).filter((p) => p !== '').map((p) => scalar(p));
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    const inner = raw.slice(1, -1).trim();
    const obj = {};
    if (!inner) return obj;
    for (const part of splitFlow(inner)) {
      if (!part.trim()) continue;
      const i = findColon(part, true);
      if (i < 0) { obj[unquoteKey(part.trim())] = null; continue; }
      const key = unquoteKey(part.slice(0, i).trim());
      const val = part.slice(i + 1).trim();
      obj[key] = val === '' ? null : scalar(val);
    }
    return obj;
  }
  return raw;
}

function unquoteKey(key) {
  if ((key.startsWith("'") && key.endsWith("'") && key.length >= 2) || (key.startsWith('"') && key.endsWith('"') && key.length >= 2)) return String(scalar(key));
  return key;
}

const isDash = (text) => text === '-' || text.startsWith('- ');
const isBlockHeader = (val) => /^[|>][+-]?\d*$/.test(val);

function parseYaml(text) {
  const rawLines = String(text == null ? '' : text).replace(/\r/g, '').split('\n');

  function peek(from) {
    for (let i = from; i < rawLines.length; i++) {
      const clean = stripComment(rawLines[i]);
      const t = clean.trim();
      if (!t || t === '---' || t === '...') continue;
      return { idx: i, indent: clean.match(/^ */)[0].length, text: t };
    }
    return null;
  }

  function readBlockScalar(startRaw, parentIndent, header) {
    const folded = header[0] === '>';
    const chomp = header.includes('-') ? '-' : header.includes('+') ? '+' : '';
    const explicit = header.match(/\d/);
    let blockIndent = explicit ? parentIndent + Number(explicit[0]) : null;
    if (blockIndent == null) {
      for (let j = startRaw; j < rawLines.length; j++) {
        if (rawLines[j].trim() === '') continue;
        const ind = rawLines[j].match(/^ */)[0].length;
        if (ind > parentIndent) blockIndent = ind;
        break;
      }
      if (blockIndent == null) blockIndent = parentIndent + 1;
    }
    const out = [];
    let i = startRaw;
    while (i < rawLines.length) {
      const raw = rawLines[i];
      if (raw.trim() === '') { out.push(''); i++; continue; }
      if (raw.match(/^ */)[0].length < blockIndent) break;
      out.push(raw.slice(blockIndent));
      i++;
    }
    let body = '';
    if (folded) {
      for (let k = 0; k < out.length; k++) {
        if (k === 0) body = out[k];
        else if (out[k - 1] !== '' && out[k] !== '') body += ' ' + out[k];
        else body += '\n' + out[k];
      }
    } else body = out.join('\n');
    if (chomp === '-') body = body.replace(/\n+$/, '');
    else if (chomp === '+') body += '\n';
    else body = body.replace(/\n+$/, '') + (body.replace(/\n+$/, '') ? '\n' : '');
    return [body, i];
  }

  function parsePairInto(target, text, lineIdx, keyIndent, valueParentIndent) {
    const colon = findColon(text, false);
    if (colon < 0) return lineIdx + 1;
    const key = unquoteKey(text.slice(0, colon).trim());
    const val = text.slice(colon + 1).trim();
    if (isBlockHeader(val)) {
      const [b, next] = readBlockScalar(lineIdx + 1, valueParentIndent, val);
      target[key] = b;
      return next;
    }
    if (val !== '') {
      target[key] = scalar(val);
      return lineIdx + 1;
    }
    const nxt = peek(lineIdx + 1);
    if (nxt && nxt.indent > keyIndent) {
      const [b, next] = parseNode(lineIdx + 1, nxt.indent);
      target[key] = b;
      return next;
    }
    if (nxt && nxt.indent === keyIndent && isDash(nxt.text)) {
      const [b, next] = parseNode(lineIdx + 1, keyIndent);
      target[key] = b;
      return next;
    }
    target[key] = null;
    return lineIdx + 1;
  }

  function parseNode(pos, minIndent) {
    const first = peek(pos);
    if (!first || first.indent < minIndent) return [null, pos];
    const indent = first.indent;
    const list = isDash(first.text);
    const container = list ? [] : {};
    let i = pos;
    while (true) {
      const cur = peek(i);
      if (!cur || cur.indent < indent) { i = cur ? cur.idx : rawLines.length; break; }
      if (cur.indent > indent) break;
      if (list) {
        if (!isDash(cur.text)) break;
        const dashPart = rawLines[cur.idx].slice(cur.indent);
        const m = dashPart.match(/^-\s*/);
        const restCol = cur.indent + m[0].length;
        const rest = cur.text.slice(1).trim();
        if (!rest) {
          const nxt = peek(cur.idx + 1);
          if (nxt && nxt.indent > cur.indent) {
            const [val, next] = parseNode(cur.idx + 1, nxt.indent);
            container.push(val);
            i = next;
          } else { container.push(null); i = cur.idx + 1; }
        } else if (!rest.startsWith('{') && !rest.startsWith('[') && findColon(rest, false) >= 0) {
          const item = {};
          i = parsePairInto(item, rest, cur.idx, restCol, cur.indent);
          while (true) {
            const cont = peek(i);
            if (!cont || cont.indent <= cur.indent) { if (cont) i = cont.idx; break; }
            const [more, next] = parseNode(cont.idx, cont.indent);
            if (next <= cont.idx) { i = cont.idx + 1; break; }
            if (more && typeof more === 'object' && !Array.isArray(more)) Object.assign(item, more);
            i = next;
          }
          container.push(item);
        } else { container.push(scalar(rest)); i = cur.idx + 1; }
      } else {
        if (isDash(cur.text)) break;
        const before = i;
        i = parsePairInto(container, cur.text, cur.idx, cur.indent, cur.indent);
        if (i <= before) i = cur.idx + 1;
      }
    }
    return [container, i];
  }

  const first = peek(0);
  if (!first) return {};
  return parseNode(0, first.indent)[0];
}

module.exports = { parseYaml, scalar };
