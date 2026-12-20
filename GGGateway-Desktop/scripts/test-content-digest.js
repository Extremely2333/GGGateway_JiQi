'use strict';
// Regression test for contentDigest(wire) — the WAA proof digest.
//   node scripts/test-content-digest.js
//
// Upstream appends one fragment per part (non-text / inlineData / fileData parts
// contribute an empty string) and hashes fragments.join(' ') with SHA-256.
// Tool-call conversations used to drop those empty fragments and got HTTP 403.
const assert = require('assert');
const crypto = require('crypto');
const { encodeRequest, contentDigest, PartSlot } = require('../src/main/gateway/wire');

const sha256 = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const digestOf = (contents) => contentDigest(encodeRequest({ contents }, 'gemini-3.8-flash'));

let passed = 0;
function check(name, actual, expected) {
  assert.strictEqual(actual, expected, name);
  passed += 1;
}

// 1. Plain text turn: one fragment.
check('plain text', digestOf([{ role: 'user', parts: [{ text: 'hello' }] }]), sha256('hello'));

// 2. Tool call only: assistant functionCall part contributes an empty fragment.
check(
  'assistant functionCall',
  digestOf([{ role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'SH' } } }] }]),
  sha256(''),
);

// 3. Canonical tool loop: user text -> functionCall -> functionResponse.
const toolLoop = [
  { role: 'user', parts: [{ text: 'hi' }] },
  { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'SH' } } }] },
  { role: 'user', parts: [{ functionResponse: { name: 'get_weather', response: { temp: 20 } } }] },
];
check('tool loop', digestOf(toolLoop), sha256('hi  '));

// 4. Tool return followed by a follow-up user question: text, '', '', text.
check(
  'tool loop + follow-up',
  digestOf([...toolLoop, { role: 'user', parts: [{ text: 'and tomorrow?' }] }]),
  sha256('hi   and tomorrow?'),
);

// 5. Parallel tool calls: each functionCall / functionResponse keeps its slot.
check(
  'parallel tool calls',
  digestOf([
    { role: 'user', parts: [{ text: 'a' }] },
    { role: 'model', parts: [
      { functionCall: { name: 'f1', args: {} } },
      { functionCall: { name: 'f2', args: {} } },
    ] },
    { role: 'user', parts: [
      { functionResponse: { name: 'f1', response: { ok: true } } },
      { functionResponse: { name: 'f2', response: { ok: true } } },
    ] },
  ]),
  sha256('a    '),
);

// 6. thoughtSignature on a functionCall part must not change the digest.
check(
  'thoughtSignature ignored',
  digestOf([{ role: 'model', parts: [{ functionCall: { name: 'f', args: {} }, thoughtSignature: 'sig' }] }]),
  sha256(''),
);

// 7. Mixed turn: text + functionCall in one message -> text fragment + empty fragment.
check(
  'text + functionCall in one turn',
  digestOf([{ role: 'model', parts: [{ text: 'let me check' }, { functionCall: { name: 'f', args: {} } }] }]),
  sha256('let me check '),
);

// 8. inlineData / fileData fragments, then a functionCall -> data, mime, ''.
check(
  'inlineData + fileData + functionCall',
  digestOf([{ role: 'user', parts: [
    { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
    { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/a.pdf' } },
    { functionCall: { name: 'f', args: {} } },
  ] }]),
  sha256('QUJD application/pdf '),
);

// 9. Encoded layout sanity: functionCall lives in slot 10, functionResponse in slot 11,
//    and the patched digest loop really walks every part of every turn.
const wire = encodeRequest({ contents: toolLoop }, 'gemini-3.8-flash');
const modelPart = wire[1][1][0][0];
const toolPart = wire[1][2][0][0];
assert(Array.isArray(modelPart[PartSlot.functionCall]), 'functionCall slot');
assert(Array.isArray(toolPart[PartSlot.functionResponse]), 'functionResponse slot');
assert.strictEqual(modelPart[PartSlot.text], null, 'functionCall part has no text slot');
passed += 1;

console.log(`ALL CONTENT DIGEST TESTS PASSED (${passed} assertions)`);
