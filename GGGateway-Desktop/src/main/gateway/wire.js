'use strict';
// MakerSuite wire protocol:
//  - MakerSuiteWireEncoder: Gemini JSON request -> positional JSPB-style array
//  - WireStreamDecoder / MakerSuiteWireDecoder: incremental stream decoding -> GeminiDecodedChunk
//  - MakerSuiteChunkMerger: merge chunks into a single Gemini JSON response
//  - MakerSuiteOutputContinuation: long-output auto continuation rounds
// Port of the Swift implementations in Protocol/.

const crypto = require('crypto');
const { GeminiGroundingMetadata } = require('./grounding');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function protoInt(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}
function numeric(v) { return (typeof v === 'number' && Number.isFinite(v)) ? v : undefined; }

// ---------------- Encoder ----------------

const RequestSlot = { model: 0, contents: 1, safety: 2, config: 3, proof: 4, system: 5, tools: 6, requestFlag: 10, checkpoint: 16 };
const ConfigSlot = {
  stop: 1, maxTokens: 3, temperature: 4, topP: 5, topK: 6, responseMimeType: 7, responseSchema: 8,
  presencePenalty: 9, frequencyPenalty: 10, imageOutput: 14, thinking: 16, mediaResolution: 17, continueOutput: 45,
};
const PartSlot = {
  legacyThought: 0, text: 1, inlineData: 2, legacyFunctionCall: 3, legacyFunctionResponse: 4, fileData: 5,
  executableCode: 8, codeResult: 9, functionCall: 10, functionResponse: 11, thought: 12, thoughtSignature: 14,
};
const SchemaSlot = {
  type: 0, format: 1, description: 2, nullable: 3, enumValues: 4, items: 5, properties: 6, required: 7,
  minProperties: 8, maxProperties: 9, minimum: 10, maximum: 11, minLength: 12, maxLength: 13, pattern: 14,
  example: 15, anyOf: 17, maxItems: 20, minItems: 21, propertyOrdering: 22,
};

const THINKING_LEVEL_CODES = { LOW: 1, MEDIUM: 2, HIGH: 3, MINIMAL: 4, XHIGH: 6 };
const HARM_CATEGORIES = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT'];
const HARM_THRESHOLDS = ['BLOCK_LOW_AND_ABOVE', 'BLOCK_MEDIUM_AND_ABOVE', 'BLOCK_ONLY_HIGH', 'BLOCK_NONE', 'OFF'];
const SCHEMA_TYPES = ['', 'STRING', 'NUMBER', 'INTEGER', 'BOOLEAN', 'ARRAY', 'OBJECT', 'NULL'];

function positionalArray(entries) {
  let last = -1;
  for (const [index, value] of entries) {
    if (value !== null && value !== undefined) last = Math.max(last, index);
  }
  if (last < 0) return [];
  const slots = new Array(last + 1).fill(null);
  for (const [index, value] of entries) {
    if (value !== null && value !== undefined && index <= last) slots[index] = value;
  }
  return slots;
}
const positional = (entries) => positionalArray(entries);

function encodeRequest(geminiBody, upstreamModel) {
  if (!isObj(geminiBody)) { const e = new Error('Gemini request body must be a JSON object'); e.code = 'ENCODE'; throw e; }
  const root = geminiBody;
  const trimmed = String(upstreamModel || '').trim();
  const qualified = (trimmed && !trimmed.startsWith('models/')) ? `models/${trimmed}` : trimmed;
  const contents = (Array.isArray(root.contents) ? root.contents : []).map(encodeTurn).filter(Boolean);
  const safety = (Array.isArray(root.safetySettings) ? root.safetySettings : []).map(encodeSafety).filter(Boolean);
  const config = root.generationConfig !== undefined ? encodeConfig(root.generationConfig) : null;
  const system = root.systemInstruction !== undefined ? encodeTurn(root.systemInstruction) : null;
  const tools = encodeTools(Array.isArray(root.tools) ? root.tools : [], root.toolConfig);
  return positionalArray([
    [RequestSlot.model, qualified],
    [RequestSlot.contents, contents],
    [RequestSlot.safety, safety.length ? safety : null],
    [RequestSlot.config, config],
    [RequestSlot.system, system],
    [RequestSlot.tools, tools.length ? tools : null],
    [RequestSlot.requestFlag, 1],
  ]);
}

function encodeTurn(raw) {
  if (!isObj(raw)) return null;
  const rawParts = raw.parts;
  if (!Array.isArray(rawParts) || !rawParts.length) return null;
  const parts = rawParts.map(encodePart).filter(Boolean);
  if (!parts.length) return null;
  const role = String(raw.role || '').trim();
  return [parts, role || 'user'];
}

function encodePart(raw) {
  if (!isObj(raw)) return null;
  const fields = raw;
  let signature = typeof fields.thoughtSignature === 'string' && fields.thoughtSignature.length ? fields.thoughtSignature : null;
  if (isObj(fields.inlineData)) {
    return positional([[PartSlot.inlineData, encodeBlob(fields.inlineData)], [PartSlot.thoughtSignature, signature]]);
  }
  if (isObj(fields.fileData)) {
    const file = fields.fileData;
    const mime = file.mimeType || file.mime_type || '';
    const uri = file.fileUri || file.file_uri || '';
    return positional([[PartSlot.fileData, [String(mime), String(uri)]], [PartSlot.thoughtSignature, signature]]);
  }
  if (isObj(fields.functionCall)) {
    const call = fields.functionCall;
    const name = String(call.name || '');
    const id = typeof call.id === 'string' && call.id.length ? call.id : null;
    const encoded = positional([[0, name], [1, encodeStruct(call.args)], [2, id]]);
    return positional([[PartSlot.functionCall, encoded], [PartSlot.thoughtSignature, signature]]);
  }
  if (isObj(fields.functionResponse)) {
    const resp = fields.functionResponse;
    const name = String(resp.name || '');
    const id = typeof resp.id === 'string' && resp.id.length ? resp.id : null;
    const mediaParts = (Array.isArray(resp.parts) ? resp.parts : [])
      .map((entry) => (isObj(entry) && isObj(entry.inlineData) ? [encodeBlob(entry.inlineData)] : null))
      .filter(Boolean);
    const encoded = positional([
      [0, name], [1, encodeStruct(resp.response)], [2, id],
      [7, mediaParts.length ? mediaParts : null],
    ]);
    return positional([[PartSlot.functionResponse, encoded], [PartSlot.thoughtSignature, signature]]);
  }
  if (isObj(fields.executableCode)) {
    const code = fields.executableCode;
    const lang = String(code.language || '').trim().toUpperCase() === 'PYTHON' ? 1 : 0;
    return positional([[PartSlot.executableCode, [lang, String(code.code || '')]], [PartSlot.thoughtSignature, signature]]);
  }
  if (isObj(fields.codeExecutionResult)) {
    const result = fields.codeExecutionResult;
    let outcome = 1;
    switch (String(result.outcome || '').trim().toUpperCase()) {
      case 'OUTCOME_FAILED': outcome = 2; break;
      case 'OUTCOME_DEADLINE_EXCEEDED': outcome = 3; break;
      default: outcome = 1;
    }
    return positional([[PartSlot.codeResult, [outcome, String(result.output || '')]], [PartSlot.thoughtSignature, signature]]);
  }
  const thought = fields.thought === true;
  const text = typeof fields.text === 'string' ? fields.text : undefined;
  if (text === undefined && signature === null && !thought) return null;
  return positional([
    [PartSlot.text, text === undefined ? '' : text],
    [PartSlot.thought, thought ? 1 : null],
    [PartSlot.thoughtSignature, signature],
  ]);
}

function encodeBlob(inline) {
  return [String(inline.mimeType || inline.mime_type || ''), String(inline.data || '')];
}

function encodeStruct(value, depth = 0) {
  if (!isObj(value)) return [[]];
  const entries = Object.keys(value).sort().map((key) => [key, encodeScalar(value[key], depth + 1)]);
  return [entries];
}

function encodeScalar(value, depth = 0) {
  if (depth >= 64) { const e = new Error('Tool data is nested too deeply'); e.code = 'ENCODE'; throw e; }
  if (value === null || value === undefined) return [0];
  if (typeof value === 'number') return positional([[1, value]]);
  if (typeof value === 'string') return positional([[2, value]]);
  if (typeof value === 'boolean') return positional([[3, value]]);
  if (Array.isArray(value)) {
    const encoded = value.map((item) => encodeScalar(item, depth + 1));
    return positional([[5, [encoded]]]);
  }
  if (typeof value === 'object') return positional([[4, encodeStruct(value, depth)]]);
  return [0];
}

function encodeSafety(raw) {
  if (!isObj(raw)) return null;
  const rawCat = String(raw.category || '').trim().toUpperCase();
  const rawThr = String(raw.threshold || '').trim().toUpperCase();
  if (!rawCat || !rawThr) return null;
  const catKey = rawCat.startsWith('HARM_CATEGORY_') ? rawCat.slice('HARM_CATEGORY_'.length) : rawCat;
  const catIndex = HARM_CATEGORIES.indexOf(catKey);
  const thrIndex = HARM_THRESHOLDS.indexOf(rawThr);
  if (catIndex < 0 || thrIndex < 0) return null;
  return positional([[2, catIndex + 7], [3, thrIndex + 1]]);
}

function encodeConfig(raw) {
  if (!isObj(raw) || !Object.keys(raw).length) return null;
  const config = raw;
  const stops = (Array.isArray(config.stopSequences) ? config.stopSequences : [])
    .filter((s) => typeof s === 'string' && s.length);
  const schemaObj = isObj(config.responseSchema) ? config.responseSchema
    : (isObj(config.responseJsonSchema) ? config.responseJsonSchema : null);
  const modalities = new Set((Array.isArray(config.responseModalities) ? config.responseModalities : [])
    .filter((m) => typeof m === 'string').map((m) => m.trim().toUpperCase()));
  const imageOutput = modalities.has('IMAGE')
    ? positional([[0, 1], [1, modalities.has('TEXT') ? 1 : null]])
    : null;
  const encoded = positionalArray([
    [ConfigSlot.stop, stops.length ? stops : null],
    [ConfigSlot.maxTokens, numeric(config.maxOutputTokens)],
    [ConfigSlot.temperature, numeric(config.temperature)],
    [ConfigSlot.topP, numeric(config.topP)],
    [ConfigSlot.topK, numeric(config.topK)],
    [ConfigSlot.responseMimeType, typeof config.responseMimeType === 'string' && config.responseMimeType.length ? config.responseMimeType : null],
    [ConfigSlot.responseSchema, schemaObj ? encodeSchema(schemaObj) : null],
    [ConfigSlot.presencePenalty, numeric(config.presencePenalty)],
    [ConfigSlot.frequencyPenalty, numeric(config.frequencyPenalty)],
    [ConfigSlot.imageOutput, imageOutput],
    [ConfigSlot.thinking, encodeThinking(config)],
    [ConfigSlot.mediaResolution, encodeMediaResolution(config.mediaResolution)],
  ]);
  return encoded.length ? encoded : null;
}

function encodeMediaResolution(value) {
  if (value === undefined || value === null) return null;
  const n = numeric(value);
  if (n !== undefined) return n;
  if (typeof value !== 'string') return null;
  switch (value.trim().toUpperCase()) {
    case 'MEDIA_RESOLUTION_UNSPECIFIED': return 0;
    case 'MEDIA_RESOLUTION_LOW': return 1;
    case 'MEDIA_RESOLUTION_MEDIUM': return 2;
    case 'MEDIA_RESOLUTION_HIGH': return 3;
    default: return null;
  }
}

function encodeThinking(config) {
  const thinking = isObj(config.thinkingConfig) ? config.thinkingConfig
    : (isObj(config.thinking_config) ? config.thinking_config : null);
  if (!thinking) return null;
  const includeRaw = thinking.includeThoughts !== undefined ? thinking.includeThoughts : thinking.include_thoughts;
  const include = typeof includeRaw === 'boolean' ? includeRaw : undefined;
  const levelText = String(thinking.thinkingLevel || thinking.thinking_level || '').trim().toUpperCase();
  const level = THINKING_LEVEL_CODES[levelText] !== undefined ? THINKING_LEVEL_CODES[levelText] : null;
  let budgetRaw = thinking.thinkingBudget !== undefined ? thinking.thinkingBudget : thinking.thinking_budget;
  let budget = protoInt(budgetRaw);
  let mode;
  if (include !== undefined) {
    // Swift: (flag && (level != nil || budget != 0)) ? 1 : 0 — nil budget counts as "!= 0".
    const hasBudgetEffect = budget === null || budget !== 0;
    mode = (include && (level !== null || hasBudgetEffect)) ? 1 : 0;
  } else {
    mode = null;
  }
  const budgetAllowed = level === null && ((budget === null ? -2 : budget) >= -1);
  const slots = positionalArray([
    [0, mode],
    [1, budgetAllowed && budget !== null ? budget : null],
    [3, level],
  ]);
  return slots.length ? slots : null;
}

function encodeTools(rawTools, toolConfig) {
  const encoded = [];
  const functions = [];
  const empty = [];
  for (const item of rawTools || []) {
    if (!isObj(item)) continue;
    if (item.codeExecution !== undefined) encoded.push(positional([[0, empty]]));
    if (item.googleSearch !== undefined) encoded.push(positional([[3, positional([[1, [empty]]])]]));
    if (item.googleMaps !== undefined) encoded.push(positional([[10, empty]]));
    if (item.urlContext !== undefined) encoded.push(positional([[7, empty]]));
    const declarations = Array.isArray(item.functionDeclarations) ? item.functionDeclarations
      : (Array.isArray(item.function_declarations) ? item.function_declarations : []);
    for (const decl of declarations) {
      if (!isObj(decl)) continue;
      const name = String(decl.name || '').trim();
      if (!name) continue;
      const params = isObj(decl.parameters) ? decl.parameters
        : (isObj(decl.parametersJsonSchema) ? decl.parametersJsonSchema
          : (isObj(decl.parameters_json_schema) ? decl.parameters_json_schema : null));
      functions.push(positional([
        [0, name],
        [1, typeof decl.description === 'string' && decl.description.length ? decl.description : null],
        [2, params && Object.keys(params).length ? encodeSchema(params) : null],
      ]));
    }
  }
  const callConfig = isObj(toolConfig)
    ? (isObj(toolConfig.functionCallingConfig) ? toolConfig.functionCallingConfig
      : (isObj(toolConfig.function_calling_config) ? toolConfig.function_calling_config : null))
    : null;
  const mode = String((callConfig && callConfig.mode) || '').trim().toUpperCase();
  if (mode !== 'NONE' && functions.length) {
    const allowedList = callConfig && (Array.isArray(callConfig.allowedFunctionNames) ? callConfig.allowedFunctionNames
      : (Array.isArray(callConfig.allowed_function_names) ? callConfig.allowed_function_names : []));
    const allowed = new Set((allowedList || []).filter((s) => typeof s === 'string').map((s) => s.trim()));
    const kept = allowed.size ? functions.filter((f) => allowed.has(f[0])) : functions;
    if (kept.length) encoded.push(positional([[1, kept]]));
  }
  return encoded;
}

function resolveSchemaType(schema) {
  const typeVal = schema.type;
  if (typeof typeVal === 'string') return schemaTypeIndex(typeVal);
  if (Array.isArray(typeVal)) {
    const codes = typeVal.filter((t) => typeof t === 'string').map(schemaTypeIndex);
    const primary = codes.find((c) => c !== 0 && c !== 7);
    if (primary !== undefined) return primary;
    if (codes.includes(7)) return 7;
  }
  if (isObj(schema.properties)) return 6;
  if (isObj(schema.items)) return 5;
  if (Array.isArray(schema.enum) && schema.enum.length) {
    if (schema.enum.every((v) => typeof v === 'boolean')) return 4;
    if (schema.enum.every((v) => protoInt(v) !== null && typeof v !== 'boolean')) return 3;
    if (schema.enum.every((v) => typeof v === 'number')) return 2;
    return 1;
  }
  return 0;
}
function schemaTypeIndex(raw) {
  const idx = SCHEMA_TYPES.indexOf(String(raw || '').trim().toUpperCase());
  return idx < 0 ? 0 : idx;
}
function stringifiedScalar(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v === null || v === undefined) return '';
  return JSON.stringify(v);
}

function encodeSchema(schema) {
  const typeCode = resolveSchemaType(schema);
  const enums = (Array.isArray(schema.enum) ? schema.enum : []).map((v) => stringifiedScalar(v));
  let items = null;
  if (isObj(schema.items)) items = encodeSchema(schema.items);
  else if (typeCode === 5) items = [0];
  const order = Array.isArray(schema.propertyOrdering) ? schema.propertyOrdering
    : (Array.isArray(schema.property_ordering) ? schema.property_ordering : null);
  let properties = [];
  if (isObj(schema.properties) && Object.keys(schema.properties).length) {
    const props = schema.properties;
    const seen = new Set();
    const names = [];
    for (const key of (order || []).filter((x) => typeof x === 'string')) {
      if (props[key] !== undefined && !seen.has(key)) { seen.add(key); names.push(key); }
    }
    for (const key of Object.keys(props).filter((k) => !seen.has(k)).sort()) names.push(key);
    properties = names.filter((k) => isObj(props[k])).map((name) => [name, encodeSchema(props[name])]);
  }
  const required = (Array.isArray(schema.required) ? schema.required : []).map((v) => stringifiedScalar(v));
  const alternatives = (Array.isArray(schema.anyOf) ? schema.anyOf : []).filter(isObj).map(encodeSchema);
  const example = schema.example !== undefined && schema.example !== null ? encodeScalar(schema.example) : null;
  return positional([
    [SchemaSlot.type, typeCode],
    [SchemaSlot.format, typeof schema.format === 'string' && schema.format.length ? schema.format : null],
    [SchemaSlot.description, typeof schema.description === 'string' && schema.description.length ? schema.description : null],
    [SchemaSlot.nullable, typeof schema.nullable === 'boolean' ? schema.nullable : null],
    [SchemaSlot.enumValues, enums.length ? enums : null],
    [SchemaSlot.items, items],
    [SchemaSlot.properties, properties.length ? properties : null],
    [SchemaSlot.required, required.length ? required : null],
    [SchemaSlot.minProperties, numeric(schema.minProperties)],
    [SchemaSlot.maxProperties, numeric(schema.maxProperties)],
    [SchemaSlot.minimum, numeric(schema.minimum)],
    [SchemaSlot.maximum, numeric(schema.maximum)],
    [SchemaSlot.minLength, numeric(schema.minLength)],
    [SchemaSlot.maxLength, numeric(schema.maxLength)],
    [SchemaSlot.pattern, typeof schema.pattern === 'string' && schema.pattern.length ? schema.pattern : null],
    [SchemaSlot.example, example],
    [SchemaSlot.anyOf, alternatives.length ? alternatives : null],
    [SchemaSlot.maxItems, numeric(schema.maxItems)],
    [SchemaSlot.minItems, numeric(schema.minItems)],
    [SchemaSlot.propertyOrdering, Array.isArray(order) ? order : null],
  ]);
}

function sha256Hex(text) { return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'); }

function contentDigest(wire) {
  if (!Array.isArray(wire) || !Array.isArray(wire[RequestSlot.contents])) return sha256Hex('');
  const fragments = [];
  for (const turn of wire[RequestSlot.contents]) {
    const parts = Array.isArray(turn) && Array.isArray(turn[0]) ? turn[0] : null;
    if (!parts) continue;
    for (const part of parts) {
      if (!Array.isArray(part)) continue;
      if (typeof part[PartSlot.text] === 'string') { fragments.push(part[PartSlot.text]); continue; }
      if (Array.isArray(part[PartSlot.inlineData])) {
        const inline = part[PartSlot.inlineData];
        fragments.push(inline.length > 1 ? (typeof inline[1] === 'string' ? inline[1] : '') : '');
        continue;
      }
      if (Array.isArray(part[PartSlot.fileData])) {
        const file = part[PartSlot.fileData];
        fragments.push(typeof file[0] === 'string' ? file[0] : '');
        continue;
      }
      fragments.push('');
    }
  }
  return sha256Hex(fragments.join(' '));
}

// ---------------- Decoded chunk / parts ----------------

class GeminiPart {
  constructor() {
    this.text = null; this.thought = false; this.thoughtSignature = null;
    this.inlineData = null; this.fileData = null; this.functionCall = null;
    this.functionResponse = null; this.executableCode = null; this.codeExecutionResult = null;
  }
  get isTextOnly() {
    return this.text !== null && !this.inlineData && !this.fileData && !this.functionCall
      && !this.functionResponse && !this.executableCode && !this.codeExecutionResult;
  }
  clone() {
    const p = new GeminiPart();
    Object.assign(p, this);
    if (this.inlineData) p.inlineData = Object.assign({}, this.inlineData);
    if (this.fileData) p.fileData = Object.assign({}, this.fileData);
    if (this.functionCall) p.functionCall = { id: this.functionCall.id, name: this.functionCall.name, args: JSON.parse(JSON.stringify(this.functionCall.args)) };
    if (this.functionResponse) p.functionResponse = { id: this.functionResponse.id, name: this.functionResponse.name, response: JSON.parse(JSON.stringify(this.functionResponse.response)) };
    if (this.executableCode) p.executableCode = Object.assign({}, this.executableCode);
    if (this.codeExecutionResult) p.codeExecutionResult = Object.assign({}, this.codeExecutionResult);
    return p;
  }
  toJSONValue() {
    const obj = {};
    if (this.inlineData) obj.inlineData = { mimeType: this.inlineData.mimeType, data: this.inlineData.data };
    else if (this.fileData) obj.fileData = { mimeType: this.fileData.mimeType, fileUri: this.fileData.fileUri };
    else if (this.functionCall) {
      const fc = { name: this.functionCall.name, args: this.functionCall.args };
      if (this.functionCall.id) fc.id = this.functionCall.id;
      obj.functionCall = fc;
    } else if (this.functionResponse) {
      const fr = { name: this.functionResponse.name, response: this.functionResponse.response };
      if (this.functionResponse.id) fr.id = this.functionResponse.id;
      obj.functionResponse = fr;
    } else if (this.executableCode) {
      obj.executableCode = { language: this.executableCode.language, code: this.executableCode.code };
    } else if (this.codeExecutionResult) {
      obj.codeExecutionResult = { outcome: this.codeExecutionResult.outcome, output: this.codeExecutionResult.output };
    } else if (this.text !== null) {
      obj.text = this.text;
    }
    if (this.thought) obj.thought = true;
    if (this.thoughtSignature) obj.thoughtSignature = this.thoughtSignature;
    return obj;
  }
}

function emptyUsage() {
  return { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 0, toolUsePromptTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 0 };
}
function usageToJSON(u) {
  const obj = {
    promptTokenCount: u.promptTokenCount, candidatesTokenCount: u.candidatesTokenCount, totalTokenCount: u.totalTokenCount,
  };
  if (u.thoughtsTokenCount > 0) obj.thoughtsTokenCount = u.thoughtsTokenCount;
  if (u.cachedContentTokenCount > 0) obj.cachedContentTokenCount = u.cachedContentTokenCount;
  if (u.toolUsePromptTokenCount > 0) obj.toolUsePromptTokenCount = u.toolUsePromptTokenCount;
  return obj;
}
function mergeUsageMax(a, b) {
  const out = emptyUsage();
  out.promptTokenCount = Math.max(a.promptTokenCount, b.promptTokenCount);
  out.candidatesTokenCount = Math.max(a.candidatesTokenCount, b.candidatesTokenCount);
  out.thoughtsTokenCount = Math.max(a.thoughtsTokenCount, b.thoughtsTokenCount);
  out.toolUsePromptTokenCount = Math.max(a.toolUsePromptTokenCount, b.toolUsePromptTokenCount);
  out.cachedContentTokenCount = Math.max(a.cachedContentTokenCount, b.cachedContentTokenCount);
  out.totalTokenCount = Math.max(a.totalTokenCount, b.totalTokenCount);
  return out;
}

class GeminiDecodedChunk {
  constructor() {
    this.parts = []; this.finishReason = null; this.finishMessage = null;
    this.promptFeedback = null; this.usageMetadata = null; this.responseID = null;
    this.groundingMetadata = null; this.hasCandidate = false; this.continuationToken = null;
    this.wireByteCount = 0;
  }
  toGeminiJSONValue(grounding) {
    const payload = {};
    if (this.hasCandidate) {
      const candidate = {};
      if (this.parts.length) candidate.content = { role: 'model', parts: this.parts.map((p) => p.toJSONValue()) };
      if (this.finishReason) candidate.finishReason = this.finishReason;
      if (this.finishMessage) candidate.finishMessage = this.finishMessage;
      candidate.groundingMetadata = grounding === undefined ? (this.groundingMetadata ? this.groundingMetadata.toJSONValue(true) : null) : grounding;
      candidate.index = 0;
      payload.candidates = [candidate];
    }
    if (this.promptFeedback) {
      const pf = { blockReason: this.promptFeedback.blockReason };
      if (this.promptFeedback.blockReasonMessage) pf.blockReasonMessage = this.promptFeedback.blockReasonMessage;
      payload.promptFeedback = pf;
    }
    if (this.usageMetadata) payload.usageMetadata = usageToJSON(this.usageMetadata);
    if (this.responseID) payload.responseId = this.responseID;
    return payload;
  }
}

// ---------------- Decoding helpers ----------------

function decodePromptFeedback(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const code = protoInt(raw[0]);
  if (code === null || code < 0) return null;
  const names = ['BLOCK_REASON_UNSPECIFIED', 'SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY'];
  const reason = names[code] || `UNKNOWN_BLOCK_REASON_${code}`;
  const msg = raw.length > 2 && typeof raw[2] === 'string' ? raw[2] : '';
  return { blockReason: reason, blockReasonMessage: msg, isBlocked: reason !== 'BLOCK_REASON_UNSPECIFIED' };
}

function decodeScalar(raw) {
  if (!Array.isArray(raw)) return raw === undefined ? null : raw;
  const value = raw;
  if (value.length === 1 && value[0] === 0) return null;
  if (!value.length) return null;
  if (value.length > 3) {
    if (typeof value[3] === 'boolean') return value[3];
    if (value[3] === 0 || value[3] === 1) return value[3] === 1;
  }
  if (value.length > 1 && value[1] !== null && value[1] !== undefined) {
    if (typeof value[1] === 'number') return value[1];
  }
  if (value.length > 2 && typeof value[2] === 'string') return value[2];
  if (value.length > 4 && value[4] !== null && value[4] !== undefined) return decodeArgsValue(value[4]);
  if (value.length > 5 && Array.isArray(value[5])) {
    const list = value[5];
    if (!list.length) return [];
    if (Array.isArray(list[0])) return list[0].map(decodeScalar);
  }
  return null;
}

function decodeArgsValue(raw) {
  if (!Array.isArray(raw)) return (raw === null || raw === undefined) ? {} : raw;
  const value = raw;
  if (!value.length || !Array.isArray(value[0])) return {};
  const entries = value[0];
  const out = {};
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length < 2 || typeof entry[0] !== 'string') continue;
    out[entry[0]] = decodeScalar(entry[1]);
  }
  return out;
}

function decodeFunctionCall(raw, signature) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const call = raw;
  const name = typeof call[0] === 'string' ? call[0] : '';
  const args = call.length > 1 ? decodeArgsValue(call[1]) : {};
  const id = call.length > 2 && typeof call[2] === 'string' ? call[2] : null;
  const p = new GeminiPart();
  p.thoughtSignature = signature;
  p.functionCall = { id, name, args };
  return p;
}

function decodePart(raw) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const part = raw;
  // Content block shape: [[parts...], "role"]
  if (part.length === 2 && Array.isArray(part[0]) && typeof part[1] === 'string' && part[1].length) return null;
  let thought = false;
  if (part.length > PartSlot.thought && (part[PartSlot.thought] === 1 || part[PartSlot.thought] === true)) thought = true;
  if (part.length > PartSlot.legacyThought && (part[PartSlot.legacyThought] === true || part[PartSlot.legacyThought] === 1)) thought = true;
  const signature = part.length > PartSlot.thoughtSignature && typeof part[PartSlot.thoughtSignature] === 'string'
    ? part[PartSlot.thoughtSignature] : null;

  if (part.length > PartSlot.inlineData && Array.isArray(part[PartSlot.inlineData]) && part[PartSlot.inlineData].length >= 2) {
    const inline = part[PartSlot.inlineData];
    const p = new GeminiPart();
    p.thought = thought; p.thoughtSignature = signature;
    p.inlineData = { mimeType: String(inline[0] || ''), data: String(inline[1] || '') };
    return p;
  }
  if (part.length > PartSlot.functionCall && part[PartSlot.functionCall] !== null && part[PartSlot.functionCall] !== undefined) {
    const fc = decodeFunctionCall(part[PartSlot.functionCall], signature);
    if (fc) { fc.thought = thought; return fc; }
  }
  if (part.length > PartSlot.legacyFunctionCall && part[PartSlot.legacyFunctionCall] !== null && part[PartSlot.legacyFunctionCall] !== undefined) {
    const fc = decodeFunctionCall(part[PartSlot.legacyFunctionCall], signature);
    if (fc) { fc.thought = thought; return fc; }
  }
  if (part.length > PartSlot.fileData && Array.isArray(part[PartSlot.fileData]) && part[PartSlot.fileData].length >= 2) {
    const file = part[PartSlot.fileData];
    const p = new GeminiPart();
    p.thought = thought; p.thoughtSignature = signature;
    p.fileData = { mimeType: String(file[0] || ''), fileUri: String(file[1] || '') };
    return p;
  }
  if (part.length > PartSlot.executableCode && Array.isArray(part[PartSlot.executableCode]) && part[PartSlot.executableCode].length >= 2) {
    const code = part[PartSlot.executableCode];
    const p = new GeminiPart();
    p.thought = thought; p.thoughtSignature = signature;
    p.executableCode = { language: code[0] === 1 ? 'PYTHON' : 'LANGUAGE_UNSPECIFIED', code: String(code[1] || '') };
    return p;
  }
  if (part.length > PartSlot.codeResult && Array.isArray(part[PartSlot.codeResult]) && part[PartSlot.codeResult].length >= 2) {
    const res = part[PartSlot.codeResult];
    const code = typeof res[0] === 'number' ? res[0] : 1;
    let outcome = 'OUTCOME_OK';
    if (code === 2) outcome = 'OUTCOME_FAILED';
    else if (code === 3) outcome = 'OUTCOME_DEADLINE_EXCEEDED';
    const p = new GeminiPart();
    p.thought = thought; p.thoughtSignature = signature;
    p.codeExecutionResult = { outcome, output: String(res[1] || '') };
    return p;
  }
  const text = part.length > PartSlot.text && part[PartSlot.text] !== null && part[PartSlot.text] !== undefined
    ? String(part[PartSlot.text]) : '';
  if (!text && (!signature || signature === '') && !thought) return null;
  const p = new GeminiPart();
  p.text = text; p.thought = thought; p.thoughtSignature = signature;
  return p;
}

function decodeUsage(raw) {
  if (!Array.isArray(raw)) return null;
  const u = emptyUsage();
  let hasAny = false;
  const take = (idx, key) => { if (raw.length > idx && Number.isInteger(raw[idx])) { u[key] = raw[idx]; hasAny = true; } };
  take(0, 'promptTokenCount'); take(1, 'candidatesTokenCount'); take(2, 'totalTokenCount');
  take(3, 'cachedContentTokenCount'); take(7, 'toolUsePromptTokenCount'); take(9, 'thoughtsTokenCount');
  if (u.totalTokenCount === 0) u.totalTokenCount = u.promptTokenCount + u.candidatesTokenCount + u.thoughtsTokenCount + u.toolUsePromptTokenCount;
  return hasAny ? u : null;
}

function finishReasonName(code) {
  const map = {
    1: 'STOP', 2: 'MAX_TOKENS', 3: 'SAFETY', 4: 'RECITATION', 5: 'LANGUAGE', 6: 'OTHER', 7: 'BLOCKLIST',
    8: 'PROHIBITED_CONTENT', 9: 'SPII', 10: 'MALFORMED_FUNCTION_CALL', 11: 'IMAGE_SAFETY',
    12: 'UNEXPECTED_TOOL_CALL', 13: 'TOO_MANY_TOOL_CALLS', 14: 'IMAGE_PROHIBITED_CONTENT',
    15: 'NO_IMAGE', 16: 'IMAGE_RECITATION', 17: 'IMAGE_OTHER', 22: 'CONTINUATION',
  };
  return map[code] || `UNKNOWN_FINISH_REASON_${code}`;
}

function isSafetyFinishReason(reason) {
  const r = String(reason || '').trim().toUpperCase();
  return ['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
    'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION', 'ESCALATION', 'MODEL_ARMOR'].includes(r);
}

function decodeCandidate(raw) {
  if (!Array.isArray(raw)) return null;
  const candidate = raw[0];
  if (!Array.isArray(candidate)) return null;
  const parts = [];
  if (candidate.length > 0 && Array.isArray(candidate[0]) && candidate[0].length > 0 && Array.isArray(candidate[0][0])) {
    for (const item of candidate[0][0]) {
      const part = decodePart(item);
      if (part) parts.push(part);
    }
  }
  let finishReason = null;
  if (candidate.length > 1 && Number.isInteger(candidate[1]) && candidate[1] > 0) finishReason = finishReasonName(candidate[1]);
  let grounding = null;
  if (candidate.length > 7 && candidate[7] !== null && candidate[7] !== undefined) {
    grounding = GeminiGroundingMetadata.fromWire(candidate[7]);
  }
  let token = null;
  if (candidate.length > 8 && typeof candidate[8] === 'string' && candidate[8].length) token = candidate[8];
  if (!parts.length && finishReason === null && !grounding && !token) return null;
  const finishMessage = candidate.length > 3 && typeof candidate[3] === 'string' && candidate[3].length ? candidate[3] : null;
  return { parts, finishReason, finishMessage, grounding, continuationToken: token };
}

function parseChunk(data, state) {
  let json;
  try { json = JSON.parse(data.toString('utf8')); } catch { json = undefined; }
  if (!Array.isArray(json)) {
    const e = new Error('Malformed MakerSuite wire stream: chunk is not array'); e.code = 'DECODE'; throw e;
  }
  let generationID = null;
  if (Array.isArray(json[4])) {
    const id = json[4][1];
    if (Number.isInteger(id)) generationID = id;
    else if (typeof id === 'string' && /^-?\d+$/.test(id)) generationID = parseInt(id, 10);
    else generationID = 0;
  }
  if (generationID !== null && state.active !== null && generationID !== state.active) return null;
  const candidate = json[0] !== undefined ? decodeCandidate(json[0]) : null;
  const feedback = json[1] !== undefined ? decodePromptFeedback(json[1]) : null;
  if (generationID !== null && state.active === null) {
    const hasCandidateOutput = candidate ? (candidate.parts.length > 0 || candidate.finishReason !== null) : false;
    if (!hasCandidateOutput && !(feedback && feedback.isBlocked)) return null;
    state.active = generationID;
  }
  const usage = json[2] !== undefined ? decodeUsage(json[2]) : null;
  const responseID = typeof json[7] === 'string' && json[7].length ? json[7] : null;
  if (!candidate && !feedback && !usage && !responseID) return null;
  const chunk = new GeminiDecodedChunk();
  chunk.parts = candidate ? candidate.parts : [];
  chunk.finishReason = candidate ? candidate.finishReason : null;
  chunk.finishMessage = candidate ? candidate.finishMessage : null;
  chunk.promptFeedback = feedback;
  chunk.usageMetadata = usage;
  chunk.responseID = responseID;
  chunk.groundingMetadata = candidate ? candidate.grounding : null;
  chunk.hasCandidate = candidate !== null;
  chunk.continuationToken = candidate ? candidate.continuationToken : null;
  chunk.wireByteCount = data.length;
  return chunk;
}

class WireStreamDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
    this.scanned = 0;
    this.depth = 0;
    this.inString = false;
    this.escape = false;
    this.start = -1;
    this.prefixDone = false;
    this.opened = false;
    this.closed = false;
    this.chunkCount = 0;
    this.topLevelElements = 0;
    this.batchHasFrames = false;
    this.nullTailIndex = 0;
    this.capturingStatus = false;
    this.statusTargetDepth = 0;
    this.statusBytes = null;
    this.pendingUpstreamStatus = null;
    this.frames = [{ needComma: false, afterComma: false }, { needComma: false, afterComma: false }];
    this.activeGenerationID = null;
    this.sawFinishReason = false;
    this.sawPromptBlock = false;
    this.maxBufferedBytes = 16 * 1024 * 1024;
    this.decodeState = { active: null };
  }

  takePendingUpstreamStatus() { const s = this.pendingUpstreamStatus; this.pendingUpstreamStatus = null; return s; }

  malformed(msg) { const e = new Error(`Malformed MakerSuite wire stream: ${msg}`); e.code = 'DECODE'; return e; }

  feed(fragment) {
    const pending = this.takePendingUpstreamStatus();
    if (pending) { const e = new Error(pending.message); e.code = 'UPSTREAM_STATUS'; e.failure = pending; throw e; }
    const frag = Buffer.isBuffer(fragment) ? fragment : Buffer.from(fragment);
    if (frag.length > this.maxBufferedBytes - this.buffer.length) { const e = new Error('Upstream wire buffer exceeded maximum allowed size'); e.code = 'DECODE'; throw e; }
    this.buffer = Buffer.concat([this.buffer, frag]);
    const chunks = [];
    const XSSI = Buffer.from(")]}'");

    if (!this.prefixDone) {
      this.trimLeadingWhitespace();
      if (!this.buffer.length) return chunks;
      if (this.buffer.length < XSSI.length && XSSI.subarray(0, this.buffer.length).equals(this.buffer)) return chunks;
      if (this.buffer.length >= XSSI.length && this.buffer.subarray(0, XSSI.length).equals(XSSI)) {
        this.buffer = this.buffer.subarray(XSSI.length);
      }
      this.prefixDone = true;
    }

    let consumed = 0;
    let broke = false;
    while (this.scanned < this.buffer.length) {
      const i = this.scanned;
      const ch = this.buffer[i];
      this.scanned += 1;

      if (this.capturingStatus) {
        if (!this.statusBytes) this.statusBytes = [];
        if (this.statusBytes.length >= this.maxBufferedBytes) throw this.malformed('status too large');
        this.statusBytes.push(ch);
        consumed = i + 1;
        if (this.escape) { this.escape = false; continue; }
        if (ch === 0x5c && this.inString) { this.escape = true; continue; }
        if (ch === 0x22) { this.inString = !this.inString; continue; }
        if (this.inString) continue;
        if (ch === 0x5b || ch === 0x7b) { this.depth += 1; }
        else if (ch === 0x5d || ch === 0x7d) {
          this.depth -= 1;
          if (this.depth === this.statusTargetDepth) {
            this.capturingStatus = false;
            const statusRaw = Buffer.from(this.statusBytes).toString('utf8');
            this.statusBytes = null;
            let parsed;
            try { parsed = JSON.parse(statusRaw); } catch { throw this.malformed('invalid rpc status trailer'); }
            const code = Array.isArray(parsed) && parsed.length ? protoInt(parsed[0]) : null;
            if (code === null) throw this.malformed('invalid rpc status trailer');
            if (code !== 0) {
              const { fromRPCStatus } = require('./errors');
              const failure = fromRPCStatus(code, statusRaw);
              if (chunks.length === 0) { const e = new Error(failure.message); e.code = 'UPSTREAM_STATUS'; e.failure = failure; throw e; }
              this.pendingUpstreamStatus = failure;
              broke = true;
              break;
            }
            if (this.statusTargetDepth === 0) this.closed = true;
            else this.frames[0].needComma = true;
          }
        }
        continue;
      }

      if (this.nullTailIndex > 0) {
        const expected = 'ull'.charCodeAt(this.nullTailIndex - 1);
        if (ch !== expected) throw this.malformed('wire batch or chunk is not an array');
        consumed = i + 1;
        if (this.nullTailIndex === 3) {
          this.nullTailIndex = 0;
          this.frames[0].needComma = true;
          this.frames[0].afterComma = false;
          this.topLevelElements += 1;
        } else this.nullTailIndex += 1;
        continue;
      }

      if (this.start < 0) {
        if (ch === 0x20 || ch === 0x09 || ch === 0x0d || ch === 0x0a) { consumed = i + 1; continue; }
        if (this.closed) throw this.malformed('unexpected data after wire response');
        if (this.depth === 0) {
          if (this.opened || ch !== 0x5b) throw this.malformed('wire response is not an array');
          this.opened = true;
          this.depth = 1;
          consumed = i + 1;
          continue;
        }
        const frameIdx = this.depth - 1;
        if (ch === 0x5d && !this.frames[frameIdx].afterComma) {
          this.depth -= 1;
          if (this.depth === 0) this.closed = true;
          else this.frames[0].needComma = true;
          consumed = i + 1;
          continue;
        }
        if (this.frames[frameIdx].needComma) {
          if (ch !== 0x2c) throw this.malformed('missing wire array separator');
          this.frames[frameIdx].needComma = false;
          this.frames[frameIdx].afterComma = true;
          consumed = i + 1;
          continue;
        }
        const isStatusLeadByte = (ch >= 0x30 && ch <= 0x39) || ch === 0x2d;
        if (this.depth === 1 && this.topLevelElements === 0 && !this.frames[0].afterComma && ch === 0x2c) {
          this.topLevelElements = 1;
          this.frames[0].afterComma = true;
          consumed = i + 1;
          continue;
        }
        if (this.depth === 1 && ch === 0x6e) { this.nullTailIndex = 1; consumed = i + 1; continue; }
        if (this.depth === 1 && this.topLevelElements === 0 && !this.frames[0].afterComma && isStatusLeadByte) {
          this.capturingStatus = true; this.statusTargetDepth = 0;
          this.statusBytes = [0x5b, ch]; this.inString = false; this.escape = false;
          consumed = i + 1; continue;
        }
        if (this.depth === 2 && !this.batchHasFrames && !this.frames[1].afterComma && isStatusLeadByte) {
          this.capturingStatus = true; this.statusTargetDepth = 1;
          this.statusBytes = [0x5b, ch]; this.inString = false; this.escape = false;
          consumed = i + 1; continue;
        }
        if (ch !== 0x5b) throw this.malformed('wire batch or chunk is not an array');
        this.depth += 1;
        this.frames[frameIdx].afterComma = false;
        if (this.depth === 3) {
          this.batchHasFrames = true;
          this.start = i;
        } else {
          this.topLevelElements += 1;
          this.batchHasFrames = false;
          this.frames[1] = { needComma: false, afterComma: false };
          consumed = i + 1;
        }
        continue;
      }

      // inside a chunk frame (depth >= 3, collecting)
      if (this.escape) { this.escape = false; continue; }
      if (ch === 0x5c && this.inString) { this.escape = true; continue; }
      if (ch === 0x22) { this.inString = !this.inString; continue; }
      if (this.inString) continue;

      if (ch === 0x5b || ch === 0x7b) { this.depth += 1; }
      else if (ch === 0x5d || ch === 0x7d) {
        this.depth -= 1;
        if (this.depth === 2 && this.start >= 0) {
          const slice = this.buffer.subarray(this.start, i + 1);
          let parsed = null;
          try { parsed = parseChunk(slice, this.decodeState); } catch (err) {
            if (err && err.code === 'DECODE') throw err;
            throw this.malformed(err.message);
          }
          if (parsed) {
            if (parsed.finishReason) this.sawFinishReason = true;
            if (parsed.promptFeedback && parsed.promptFeedback.isBlocked) this.sawPromptBlock = true;
            chunks.push(parsed);
          }
          this.chunkCount += 1;
          this.start = -1;
          this.frames[1].needComma = true;
        }
      }
      if (this.start < 0) consumed = this.scanned;
    }

    if (consumed > 0) {
      this.buffer = this.buffer.subarray(consumed);
      this.scanned -= consumed;
      if (this.start >= 0) this.start -= consumed;
    }
    return chunks;
  }

  trimLeadingWhitespace() {
    let idx = 0;
    while (idx < this.buffer.length) {
      const b = this.buffer[idx];
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) idx += 1; else break;
    }
    if (idx > 0) this.buffer = this.buffer.subarray(idx);
  }

  finish() {
    const pending = this.takePendingUpstreamStatus();
    if (pending) { const e = new Error(pending.message); e.code = 'UPSTREAM_STATUS'; e.failure = pending; throw e; }
    const remainder = this.buffer.some((b) => b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a);
    if (!this.closed || this.depth !== 0 || this.inString || this.capturingStatus || this.nullTailIndex !== 0 || this.chunkCount === 0 || remainder) {
      throw this.malformed('empty or incomplete wire response');
    }
    if (!this.sawFinishReason && !this.sawPromptBlock) throw this.malformed('generation ended before a finish frame');
  }
}

// ---------------- Merger ----------------

function canCoalesce(part, last, coalesceSignedTail) {
  if (!last) return false;
  if (!part.isTextOnly || !last.isTextOnly) return false;
  if (part.thought !== last.thought) return false;
  if (last.thoughtSignature && last.thoughtSignature !== '') return false;
  if (!coalesceSignedTail && part.thoughtSignature && part.thoughtSignature !== '') return false;
  return true;
}

function appendMergedParts(parts, output, coalesceSignedTail) {
  for (const part of parts) {
    if (canCoalesce(part, output.length ? output[output.length - 1] : null, coalesceSignedTail) && part.text !== null) {
      const last = output[output.length - 1];
      last.text += part.text;
      if (part.thoughtSignature && part.thoughtSignature !== '') last.thoughtSignature = part.thoughtSignature;
    } else {
      output.push(part.clone());
    }
  }
}

class MakerSuiteChunkMerger {
  constructor({ coalesceSignedTail = false, maxBytes = null, maxParts = null } = {}) {
    this.coalesceSignedTail = coalesceSignedTail;
    this.maxBytes = maxBytes;
    this.maxParts = maxParts;
    this.contentBytesUsed = 0;
    this.scalarBytesUsed = 0;
    this.wasTruncated = false;
    this.hasAnyChunk = false;
    this.parts = [];
    this.finishReason = null;
    this.finishMessage = null;
    this.responseID = null;
    this.usage = emptyUsage();
    this.hasUsage = false;
    this.feedback = null;
    this.grounding = new GeminiGroundingMetadata();
  }

  get bytesUsed() { return this.contentBytesUsed + this.scalarBytesUsed; }

  append(chunk) {
    this.hasAnyChunk = true;
    if (chunk.promptFeedback) this.feedback = chunk.promptFeedback;
    if (chunk.hasCandidate) {
      if (!this.wasTruncated) this.appendParts(chunk.parts);
      if (chunk.finishReason) this.finishReason = chunk.finishReason;
      if (chunk.finishMessage) this.finishMessage = chunk.finishMessage;
    }
    if (chunk.groundingMetadata) {
      if (this.maxBytes !== null) {
        if (!this.wasTruncated) {
          const cost = 1024;
          if (this.bytesUsed + cost <= this.maxBytes) { this.grounding.merge(chunk.groundingMetadata); this.contentBytesUsed += cost; }
          else this.wasTruncated = true;
        }
      } else {
        this.grounding.merge(chunk.groundingMetadata);
      }
    }
    if (chunk.usageMetadata) {
      this.hasUsage = true;
      this.usage = mergeUsageMax(this.usage, chunk.usageMetadata);
    }
    if (chunk.responseID) this.responseID = chunk.responseID;
  }

  appendParts(incoming) {
    for (const part of incoming) {
      if (canCoalesce(part, this.parts.length ? this.parts[this.parts.length - 1] : null, this.coalesceSignedTail) && part.text !== null) {
        const cost = Buffer.byteLength(part.text) + Buffer.byteLength(part.thoughtSignature || '');
        if (this.maxBytes !== null && this.bytesUsed + cost > this.maxBytes) { this.wasTruncated = true; return; }
        const last = this.parts[this.parts.length - 1];
        last.text += part.text;
        if (part.thoughtSignature && part.thoughtSignature !== '') last.thoughtSignature = part.thoughtSignature;
        this.contentBytesUsed += cost;
      } else {
        if ((this.maxParts !== null && this.parts.length >= this.maxParts)
          || (this.maxBytes !== null && this.bytesUsed + 256 > this.maxBytes)) {
          this.wasTruncated = true; return;
        }
        this.parts.push(part.clone());
        this.contentBytesUsed += 256;
      }
    }
  }

  buildJSONValue() {
    const chunk = new GeminiDecodedChunk();
    chunk.parts = this.parts;
    chunk.finishReason = this.finishReason;
    chunk.finishMessage = this.finishMessage;
    chunk.promptFeedback = this.feedback;
    chunk.usageMetadata = this.hasUsage ? this.usage : null;
    chunk.responseID = this.responseID;
    chunk.hasCandidate = true;
    return chunk.toGeminiJSONValue(this.grounding.toJSONValue(false));
  }
}

function mergeChunks(chunks, coalesceSignedTail = false) {
  const merger = new MakerSuiteChunkMerger({ coalesceSignedTail });
  for (const c of chunks) merger.append(c);
  return merger.buildJSONValue();
}

// ---------------- Output continuation ----------------

const CONTINUATION_ERRORS = {
  unsupported: '上游要求续写，但模型目录中没有续写能力。',
  missingToken: '上游要求续写，但响应缺少续写 token。',
  repeatedToken: '上游重复返回同一续写 token，生成无法继续推进。',
  roundLimit: '长输出已达到续写轮数上限。',
};

class Round {
  constructor(continuation, responseID = null) {
    this.continuation = continuation;
    this.latestToken = null;
    this.requestedContinuation = false;
    this.pendingLengthFinish = null;
    this.lengthCheckpoint = null;
    this.roundUsage = null;
    this.responseID = responseID;
  }
  get clientResponseID() { return this.responseID; }
  get usage() {
    if (!this.roundUsage) return this.continuation ? this.continuation.previousUsage : null;
    if (!this.continuation || !this.continuation.previousUsage) return this.roundUsage;
    const prev = Object.assign({}, this.continuation.previousUsage);
    prev.candidatesTokenCount += this.roundUsage.candidatesTokenCount;
    prev.thoughtsTokenCount += this.roundUsage.thoughtsTokenCount;
    prev.toolUsePromptTokenCount += this.roundUsage.toolUsePromptTokenCount;
    prev.totalTokenCount += this.roundUsage.candidatesTokenCount + this.roundUsage.thoughtsTokenCount + this.roundUsage.toolUsePromptTokenCount;
    return prev;
  }
  process(chunk) {
    const outgoing = Object.assign(new GeminiDecodedChunk(), chunk);
    outgoing.parts = chunk.parts.slice();
    const continuation = this.continuation;
    if (!continuation) {
      if (chunk.finishReason === 'CONTINUATION') throw new Error(CONTINUATION_ERRORS.unsupported);
      return chunk;
    }
    if (chunk.continuationToken) {
      this.latestToken = chunk.continuationToken;
      if (this.pendingLengthFinish) this.lengthCheckpoint = chunk.continuationToken;
    }
    if (chunk.finishReason === 'CONTINUATION') {
      this.requestedContinuation = true;
      this.pendingLengthFinish = null;
    } else if (chunk.finishReason === 'MAX_TOKENS' && continuation.roundLimit < continuation.totalLimit) {
      if (!this.pendingLengthFinish) {
        const finish = new GeminiDecodedChunk();
        finish.finishReason = chunk.finishReason;
        finish.finishMessage = chunk.finishMessage;
        finish.hasCandidate = true;
        this.pendingLengthFinish = finish;
        this.lengthCheckpoint = chunk.continuationToken;
      }
    } else if (chunk.finishReason) {
      this.pendingLengthFinish = null;
      this.lengthCheckpoint = null;
    }
    if (this.requestedContinuation || this.pendingLengthFinish) {
      outgoing.finishReason = null;
      outgoing.finishMessage = null;
    }
    outgoing.continuationToken = null;
    outgoing.hasCandidate = outgoing.parts.length > 0 || outgoing.finishReason !== null || outgoing.groundingMetadata !== null;
    if (chunk.responseID) {
      if (!this.responseID) this.responseID = chunk.responseID;
      outgoing.responseID = this.responseID;
    }
    if (chunk.usageMetadata) {
      const current = this.roundUsage || emptyUsage();
      const rep = chunk.usageMetadata;
      current.promptTokenCount = Math.max(current.promptTokenCount, rep.promptTokenCount);
      current.cachedContentTokenCount = Math.max(current.cachedContentTokenCount, rep.cachedContentTokenCount);
      current.candidatesTokenCount = Math.max(current.candidatesTokenCount, rep.candidatesTokenCount);
      current.thoughtsTokenCount = Math.max(current.thoughtsTokenCount, rep.thoughtsTokenCount);
      current.toolUsePromptTokenCount = Math.max(current.toolUsePromptTokenCount, rep.toolUsePromptTokenCount);
      current.totalTokenCount = Math.max(current.totalTokenCount, rep.totalTokenCount);
      this.roundUsage = current;
      outgoing.usageMetadata = this.usage;
    }
    if (!outgoing.hasCandidate && !outgoing.promptFeedback && !outgoing.usageMetadata && !outgoing.responseID) return null;
    return outgoing;
  }
  nextToken() {
    if (this.requestedContinuation) {
      if (!this.latestToken) throw new Error(CONTINUATION_ERRORS.missingToken);
      return this.latestToken;
    }
    return this.pendingLengthFinish ? this.lengthCheckpoint : null;
  }
  finalChunk() {
    if (this.requestedContinuation || this.lengthCheckpoint !== null || !this.pendingLengthFinish) return null;
    const finish = this.pendingLengthFinish;
    finish.responseID = this.responseID;
    return finish;
  }
}

class MakerSuiteOutputContinuation {
  constructor({ totalLimit, defaultLimit, wire }) {
    this.roundSize = 32768;
    this.maxRounds = 64;
    this.roundNumber = 1;
    this.token = null;
    this.previousUsage = null;
    this.sentTokenLimits = {};
    if (!totalLimit || totalLimit <= 0) return; // caller checks `instance.valid`
    const outputLimit = Array.isArray(wire) && Array.isArray(wire[RequestSlot.config])
      ? wire[RequestSlot.config][ConfigSlot.maxTokens] : undefined;
    let requestedLimit;
    if (outputLimit !== undefined && outputLimit !== null) {
      const n = protoInt(outputLimit);
      if (n === null || n <= 0) return;
      requestedLimit = n;
    } else {
      requestedLimit = (defaultLimit && defaultLimit > 0) ? defaultLimit : this.roundSize;
    }
    this.valid = true;
    this.totalLimit = Math.min(totalLimit, requestedLimit);
    this.roundLimit = Math.min(this.totalLimit, this.roundSize);
  }

  encodeRound(originalWire) {
    const wire = originalWire.slice();
    const requiredCount = RequestSlot.requestFlag + 1;
    while (wire.length < requiredCount) wire.push(null);
    let config = Array.isArray(wire[RequestSlot.config]) ? wire[RequestSlot.config].slice() : [];
    const enableIndex = ConfigSlot.continueOutput;
    while (config.length <= enableIndex) config.push(null);
    config[enableIndex] = 1;
    config[ConfigSlot.maxTokens] = this.roundLimit;
    wire[RequestSlot.config] = config;
    wire[RequestSlot.requestFlag] = null;
    if (this.token) {
      while (wire.length <= RequestSlot.checkpoint) wire.push(null);
      wire[RequestSlot.checkpoint] = this.token;
    }
    return wire;
  }

  advance(token, usage) {
    if (this.roundNumber >= this.maxRounds) throw new Error(CONTINUATION_ERRORS.roundLimit);
    const nextLimit = this.roundLimit + Math.min(this.roundSize, this.totalLimit - this.roundLimit);
    if (this.sentTokenLimits[token] === nextLimit) throw new Error(CONTINUATION_ERRORS.repeatedToken);
    this.sentTokenLimits[token] = nextLimit;
    this.token = token;
    this.roundNumber += 1;
    this.roundLimit = nextLimit;
    if (usage) this.previousUsage = usage;
  }
}

module.exports = {
  RequestSlot, ConfigSlot, PartSlot, SchemaSlot,
  encodeRequest, contentDigest, sha256Hex,
  GeminiPart, GeminiDecodedChunk,
  WireStreamDecoder, parseChunk, mergeChunks, MakerSuiteChunkMerger,
  appendMergedParts, canCoalesce,
  MakerSuiteOutputContinuation, Round,
  finishReasonName, isSafetyFinishReason,
  usageToJSON, emptyUsage, mergeUsageMax,
};
