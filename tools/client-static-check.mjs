/**
 * client-static-check.mjs — no browser, no arguments.
 *
 * 1. `node --check` the classic-script client bundle.
 * 2. Extract the ZH and EN dictionaries from lib/client.js and verify:
 *    - identical key sets and order,
 *    - identical `{placeholder}` sets per key,
 *    - every literal `t('key')` reference, every dynamic CLEANUP_DEFS
 *      title/hint key, and every ERROR_MESSAGE_KEYS code->key target exists in
 *      both dictionaries,
 *    - no dictionary key is unused.
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const clientPath = join(repo, 'lib', 'client.js');
const source = readFileSync(clientPath, 'utf8');

let failures = 0;
function check(label, ok, detail) {
  if (ok) {
    console.log('  ok   ' + label);
    return;
  }
  failures += 1;
  console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + detail));
}

const parsed = spawnSync(process.execPath, ['--check', clientPath], { encoding: 'utf8' });
check('client bundle passes node --check', parsed.status === 0, String(parsed.stderr || '').slice(0, 300));

function extractDictionary(name) {
  const marker = 'const ' + name + ' = {';
  const start = source.indexOf(marker);
  if (start === -1) throw new Error('missing ' + name + ' dictionary');
  const open = start + marker.length - 1;
  const end = source.indexOf('\n    };', open);
  if (end === -1) throw new Error('unterminated ' + name + ' dictionary');
  const literal = source.slice(open, end + 6);
  // eslint-disable-next-line no-new-func
  return new Function('return (' + literal + ');')();
}

const zh = extractDictionary('ZH');
const en = extractDictionary('EN');
const zhKeys = Object.keys(zh);
const enKeys = Object.keys(en);
check('ZH and EN have the same keys in the same order', JSON.stringify(zhKeys) === JSON.stringify(enKeys), JSON.stringify({ zh: zhKeys.length, en: enKeys.length }));

const placeholder = (value) => {
  const found = [];
  const pattern = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
  let match;
  while ((match = pattern.exec(String(value))) !== null) found.push(match[1]);
  found.sort();
  return found.join(',');
};
let placeholdersOk = true;
let placeholderDetail = '';
for (const key of zhKeys) {
  if (placeholder(zh[key]) !== placeholder(en[key])) {
    placeholdersOk = false;
    placeholderDetail = key + ': zh={' + placeholder(zh[key]) + '} en={' + placeholder(en[key]) + '}';
    break;
  }
}
check('every key uses the same placeholders in ZH and EN', placeholdersOk, placeholderDetail);

const used = new Set();
const literalUse = /\bt\('([^']+)'/g;
let match;
while ((match = literalUse.exec(source)) !== null) used.add(match[1]);
const defKeys = /title: '(clean[A-Za-z]+)', hint: '(clean[A-Za-z]+)'/g;
let defCount = 0;
while ((match = defKeys.exec(source)) !== null) {
  used.add(match[1]);
  used.add(match[2]);
  defCount += 1;
}
check('all four card definitions contribute dynamic title/hint keys', defCount === 4, String(defCount));
// Host failures are localized through ERROR_MESSAGE_KEYS rather than literal
// t() calls; its err* values are dynamic dictionary keys too.
const errorMap = /const ERROR_MESSAGE_KEYS = \{([\s\S]*?)\n    \};/.exec(source);
let errorMapKeys = 0;
if (errorMap !== null) {
  const errorKeyUse = /'(err[A-Za-z]+)'/g;
  while ((match = errorKeyUse.exec(errorMap[1])) !== null) {
    used.add(match[1]);
    errorMapKeys += 1;
  }
}
check('the host error-code map contributes dynamic localization keys', errorMapKeys >= 20, String(errorMapKeys));
const missing = [...used].filter((key) => !(key in zh) || !(key in en)).sort();
check('every t() key exists in both dictionaries', missing.length === 0, JSON.stringify(missing));
const unused = zhKeys.filter((key) => !used.has(key)).sort();
check('no dictionary key is unused', unused.length === 0, JSON.stringify(unused));

console.log('\n' + (failures === 0 ? 'all checks passed' : failures + ' check(s) failed'));
process.exit(failures === 0 ? 0 : 1);
