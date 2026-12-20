'use strict';
// Protocol converters: OpenAI Chat Completions <-> Gemini native <-> MakerSuite.
// Port of APIConverters.swift (excluding pieces handled in wire.js/schema.js).

const crypto = require('crypto');
const { clean } = require('./schema');
const models = require('./models');
const { appendMergedParts } = require('./wire');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function genID(prefix, len) {
  return prefix + crypto.randomBytes(16).toString('hex').slice(0, len);
}

class ThoughtSignatureCache {
  constructor() {
    this.entries = new Map();
    this.ttl = 2 * 3600 * 1000;
    this.fallbackSignature = 'context_engineering_is_the_way_to_go';
  }
  set(upstreamModel, toolCallID, signature) {
    const m = String(upstreamModel || '').trim();
    const id = String(toolCallID || '').trim();
    const sig = String(signature || '').trim();
    if (!m || !id || !sig) return;
    this.entries.set(`pg/${m}:${id}`, { signature: sig, expiresAt: Date.now() + this.ttl });
  }
  get(upstreamModel, toolCallID) {
    const m = String(upstreamModel || '').trim();
    const id = String(toolCallID || '').trim();
    if (!m || !id) return null;
    const key = `pg/${m}:${id}`;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) { this.entries.delete(key); return null; }
    return entry.signature;
  }
  static requiresFunctionCallSignature(upstreamModel, supportedThinkingLevels) {
    const lower = String(upstreamModel || '').trim().toLowerCase();
    if (!lower.startsWith('gemini-')) return false;
    if (lower.startsWith('gemini-3') || lower.startsWith('gemini-4') || lower === 'gemini-helium' || lower.startsWith('gemini-helium-')) {
      return true;
    }
    if (lower.startsWith('gemini-1') || lower.startsWith('gemini-2') || lower.startsWith('gemini-omni')) return false;
    if (supportedThinkingLevels !== undefined && supportedThinkingLevels !== null) {
      return Array.isArray(supportedThinkingLevels) && supportedThinkingLevels.length > 0;
    }
    return true;
  }
}

ThoughtSignatureCache.fallbackSignature = 'context_engineering_is_the_way_to_go';

const sharedCache = new ThoughtSignatureCache();

// ---------------- Gemini native request normalization ----------------

const GEMINI_ALIASES = {
  request: {
    system_instruction: 'systemInstruction', safety_settings: 'safetySettings',
    generation_config: 'generationConfig', tool_config: 'toolConfig',
  },
  generation: {
    stop_sequences: 'stopSequences', max_output_tokens: 'maxOutputTokens', top_p: 'topP', top_k: 'topK',
    candidate_count: 'candidateCount', response_mime_type: 'responseMimeType', response_schema: 'responseSchema',
    response_json_schema: 'responseJsonSchema', response_modalities: 'responseModalities',
    media_resolution: 'mediaResolution', thinking_config: 'thinkingConfig',
  },
  thinking: { include_thoughts: 'includeThoughts', thinking_level: 'thinkingLevel', thinking_budget: 'thinkingBudget' },
  part: {
    inline_data: 'inlineData', file_data: 'fileData', function_call: 'functionCall',
    function_response: 'functionResponse', executable_code: 'executableCode',
    code_execution_result: 'codeExecutionResult', thought_signature: 'thoughtSignature',
  },
  media: { mime_type: 'mimeType', file_uri: 'fileUri' },
  tool: {
    function_declarations: 'functionDeclarations', google_search: 'googleSearch', code_execution: 'codeExecution',
    google_maps: 'googleMaps', url_context: 'urlContext',
  },
  declaration: { parameters_json_schema: 'parametersJsonSchema' },
  toolConfig: { function_calling_config: 'functionCallingConfig' },
  functionCalling: { allowed_function_names: 'allowedFunctionNames' },
  content: {}, functionResponse: {},
};

const CHILD_CONTEXT = {
  request: { generationConfig: 'generation', contents: 'content', systemInstruction: 'content', tools: 'tool', toolConfig: 'toolConfig' },
  generation: { thinkingConfig: 'thinking' },
  content: { parts: 'part' },
  functionResponse: { parts: 'part' },
  part: { inlineData: 'media', fileData: 'media', functionResponse: 'functionResponse' },
  tool: { functionDeclarations: 'declaration' },
  toolConfig: { functionCallingConfig: 'functionCalling' },
};

function normalizeGeminiObj(obj, context) {
  const aliases = GEMINI_ALIASES[context] || {};
  const normalized = {};
  for (const [key, value] of Object.entries(obj)) {
    const canonical = aliases[key] || key;
    if (canonical !== key && obj[canonical] !== undefined && obj[canonical] !== null) continue;
    if (canonical === key && (value === null || value === undefined)) {
      const hasAliasValue = Object.entries(aliases).some(([a, c]) => c === key && obj[a] !== undefined && obj[a] !== null);
      if (hasAliasValue) continue;
    }
    const child = (CHILD_CONTEXT[context] || {})[canonical];
    if (child) {
      if (isObj(value)) normalized[canonical] = normalizeGeminiObj(value, child);
      else if (Array.isArray(value)) normalized[canonical] = value.map((item) => (isObj(item) ? normalizeGeminiObj(item, child) : item));
      else normalized[canonical] = value;
    } else {
      normalized[canonical] = value;
    }
  }
  return normalized;
}

function parseDataURI(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('data:')) return null;
  const comma = uri.indexOf(',');
  if (comma < 0) return null;
  const meta = uri.slice(5, comma);
  if (!meta.endsWith(';base64')) return null;
  const mime = meta.slice(0, -';base64'.length) || 'application/octet-stream';
  const body = uri.slice(comma + 1);
  if (!body) return null;
  return { mimeType: mime, base64: body };
}

const UNSUPPORTED_FILE_URI_MESSAGE = '不支持通过 file_data 传入外部链接或文件 URI，请改用 inline_data（Base64）传入';

function isSupportedFileURI(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  let url;
  try { url = new URL(trimmed); } catch { return false; }
  const scheme = url.protocol.replace(':', '').toLowerCase();
  if ((scheme !== 'https' && scheme !== 'http') || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host)) {
    return url.pathname.length > 0 && url.pathname !== '/';
  }
  return false;
}

function validateGeminiParts(parts) {
  for (const part of parts || []) {
    if (!isObj(part)) continue;
    if (part.fileData !== undefined && part.fileData !== null) {
      if (!isObj(part.fileData) || !isSupportedFileURI(part.fileData.fileUri)) throw conversionError(UNSUPPORTED_FILE_URI_MESSAGE);
    }
    const nested = part.functionResponse && Array.isArray(part.functionResponse.parts) ? part.functionResponse.parts : null;
    if (nested && nested.length) validateGeminiParts(nested);
  }
}

function validateGeminiMedia(contents, systemInstruction) {
  for (const content of contents) {
    if (isObj(content) && Array.isArray(content.parts)) validateGeminiParts(content.parts);
  }
  if (isObj(systemInstruction) && Array.isArray(systemInstruction.parts)) validateGeminiParts(systemInstruction.parts);
}

function applyBrowserThinkingDefaults(genConfig, spec) {
  const thinking = Object.assign({}, isObj(genConfig.thinkingConfig) ? genConfig.thinkingConfig
    : (isObj(genConfig.thinking_config) ? genConfig.thinking_config : {}));
  delete genConfig.thinking_config;
  if (typeof thinking.includeThoughts !== 'boolean') thinking.includeThoughts = true;
  const rawLevel = thinking.thinkingLevel !== undefined ? thinking.thinkingLevel : thinking.thinking_level;
  delete thinking.thinking_level;
  const upperLevel = typeof rawLevel === 'string' ? rawLevel.trim().toUpperCase() : null;
  let explicitBudget = thinking.thinkingBudget !== undefined ? thinking.thinkingBudget : thinking.thinking_budget;
  delete thinking.thinking_budget;
  if (explicitBudget !== undefined && explicitBudget !== null) explicitBudget = protoInt(explicitBudget);
  else explicitBudget = null;
  if (explicitBudget !== null) thinking.thinkingBudget = explicitBudget;
  const explicitlyDisabled = upperLevel === 'NONE' || explicitBudget === 0;

  if (spec.thinkingLevel) {
    thinking.thinkingLevel = models.clampThinkingLevel(spec, spec.thinkingLevel) || spec.thinkingLevel;
    delete thinking.thinkingBudget;
  } else if (explicitlyDisabled) {
    const levels = spec.supportedThinkingLevels || [];
    if (levels.length) {
      thinking.thinkingLevel = levels[0];
      delete thinking.thinkingBudget;
    } else {
      delete thinking.thinkingLevel;
      thinking.includeThoughts = false;
      thinking.thinkingBudget = 0;
    }
  } else if (upperLevel) {
    const clamped = models.clampThinkingLevel(spec, upperLevel);
    if (clamped) { thinking.thinkingLevel = clamped; delete thinking.thinkingBudget; }
    else delete thinking.thinkingLevel;
  }
  genConfig.thinkingConfig = thinking;
}

function protoInt(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return null;
}

function conversionError(message) { const e = new Error(message); e.code = 'CONVERSION'; return e; }

function prepareNativeGeminiRequest(rawBody, spec, cache = sharedCache) {
  if (!isObj(rawBody)) throw conversionError('Request body must be a JSON object');
  let root = normalizeGeminiObj(rawBody, 'request');
  const contents = Array.isArray(root.contents) ? root.contents : null;
  if (!contents || !contents.length) throw conversionError('contents must be a non-empty array');
  validateGeminiMedia(contents, root.systemInstruction);
  const genConfig = Object.assign({}, isObj(root.generationConfig) ? root.generationConfig : {});
  delete genConfig.presencePenalty;
  delete genConfig.frequencyPenalty;
  delete genConfig.presence_penalty;
  delete genConfig.frequency_penalty;
  for (const key of ['responseSchema', 'responseJsonSchema']) {
    if (genConfig[key] !== undefined && genConfig[key] !== null) genConfig[key] = clean(genConfig[key]);
  }
  applyBrowserThinkingDefaults(genConfig, spec);
  root.generationConfig = genConfig;
  if (Array.isArray(root.tools)) root.tools = cleanToolsArray(root.tools);
  root.contents = injectThoughtSignatures(contents, spec.upstreamModel, spec.supportedThinkingLevels, cache);
  return root;
}

function cleanToolsArray(tools) {
  return tools.map((tool) => {
    if (!isObj(tool)) return tool;
    const obj = Object.assign({}, tool);
    if (Array.isArray(obj.functionDeclarations)) {
      obj.functionDeclarations = obj.functionDeclarations.map((decl) => {
        if (!isObj(decl)) return decl;
        const d = Object.assign({}, decl);
        if (d.parameters !== undefined) d.parameters = clean(d.parameters);
        if (d.parametersJsonSchema !== undefined) d.parametersJsonSchema = clean(d.parametersJsonSchema);
        return d;
      });
    }
    return obj;
  });
}

// ---------------- OpenAI -> Gemini ----------------

function mapEffortToControl(effort, spec) {
  const lower = String(effort || '').trim().toLowerCase();
  const levels = spec.supportedThinkingLevels || [];
  if (lower === 'none') {
    if (levels.length) return { key: 'thinkingLevel', val: levels[0] };
    return { key: 'thinkingBudget', val: 0 };
  }
  if (levels.length) {
    const clamped = models.clampThinkingLevel(spec, lower);
    if (clamped) return { key: 'thinkingLevel', val: clamped };
    return { key: null, val: null };
  }
  switch (lower) {
    case 'minimal': return { key: 'thinkingBudget', val: 1 };
    case 'low': return { key: 'thinkingBudget', val: 1024 };
    case 'medium': return { key: 'thinkingBudget', val: 16000 };
    case 'high': case 'xhigh': case 'max': return { key: 'thinkingBudget', val: 32000 };
    default: return { key: null, val: null };
  }
}

function openAIThinkingConfig(obj, spec) {
  const extra = isObj(obj.extra_body) ? obj.extra_body : {};
  const extraGoogleObj = isObj(extra.google) ? extra.google : null;
  const extraGoogleThinking = extraGoogleObj && isObj(extraGoogleObj.thinking_config) ? extraGoogleObj.thinking_config
    : (extraGoogleObj && isObj(extraGoogleObj.thinkingConfig) ? extraGoogleObj.thinkingConfig : {});
  const firstBool = (...vals) => { for (const v of vals) if (typeof v === 'boolean') return v; return undefined; };
  let includeThoughts = firstBool(
    obj.include_thoughts, obj.includeThoughts, extra.include_thoughts, extra.includeThoughts,
    extraGoogleThinking.include_thoughts, extraGoogleThinking.includeThoughts,
  );
  if (spec.thinkingLevel) {
    return includeThoughts === undefined ? null : { includeThoughts };
  }
  const firstStr = (...vals) => { for (const v of vals) if (typeof v === 'string' && v.length) return v; return null; };
  const rawLevel = firstStr(
    obj.thinking_level, obj.thinkingLevel, extra.thinking_level, extra.thinkingLevel,
    extraGoogleThinking.thinking_level, extraGoogleThinking.thinkingLevel,
  );
  const firstInt = (...vals) => { for (const v of vals) { const n = protoInt(v); if (n !== null) return n; } return null; };
  const budgetVal = firstInt(
    obj.thinking_budget, obj.thinkingBudget, extra.thinking_budget, extra.thinkingBudget,
    extraGoogleThinking.thinking_budget, extraGoogleThinking.thinkingBudget,
  );
  const effortVal = firstStr(
    obj.reasoning_effort,
    isObj(obj.reasoning) && typeof obj.reasoning.effort === 'string' ? obj.reasoning.effort : null,
    extra.reasoning_effort,
    isObj(extra.reasoning) && typeof extra.reasoning.effort === 'string' ? extra.reasoning.effort : null,
  );
  const levels = spec.supportedThinkingLevels || [];
  const lowestLevel = levels.length ? levels[0] : null;
  let controlKey = null;
  let controlVal;

  const thinkingObj = isObj(obj.thinking) ? obj.thinking : (isObj(extra.thinking) ? extra.thinking : null);
  if (thinkingObj) {
    const t = String(thinkingObj.type || '').trim().toLowerCase();
    if (t === 'disabled') {
      if (lowestLevel) {
        controlKey = 'thinkingLevel'; controlVal = lowestLevel;
        if (includeThoughts === undefined) includeThoughts = true;
      } else {
        controlKey = 'thinkingBudget'; controlVal = 0; includeThoughts = false;
      }
    } else if (t === 'enabled') {
      const b = firstInt(thinkingObj.budget_tokens, thinkingObj.budgetTokens);
      if (b !== null) {
        if (b === 0 && lowestLevel) {
          controlKey = 'thinkingLevel'; controlVal = lowestLevel;
          if (includeThoughts === undefined) includeThoughts = true;
        } else {
          controlKey = 'thinkingBudget'; controlVal = b;
          if (includeThoughts === undefined) includeThoughts = b !== 0;
        }
      } else if (levels.length) {
        controlKey = 'thinkingLevel';
        controlVal = levels.includes('HIGH') ? 'HIGH' : levels[levels.length - 1];
        if (includeThoughts === undefined) includeThoughts = true;
      } else {
        controlKey = 'thinkingBudget'; controlVal = 1024;
        if (includeThoughts === undefined) includeThoughts = true;
      }
    } else if (t === 'adaptive') {
      const mapped = mapEffortToControl(effortVal || 'high', spec);
      controlKey = mapped.key; controlVal = mapped.val;
      if (includeThoughts === undefined && mapped.key !== null) {
        includeThoughts = mapped.key === 'thinkingLevel' || mapped.val !== 0;
      }
    }
  } else if (rawLevel) {
    const mapped = mapEffortToControl(rawLevel, spec);
    controlKey = mapped.key; controlVal = mapped.val;
    if (includeThoughts === undefined && mapped.key !== null) includeThoughts = mapped.key === 'thinkingLevel' || mapped.val !== 0;
  } else if (budgetVal !== null) {
    if (budgetVal === 0 && lowestLevel) {
      controlKey = 'thinkingLevel'; controlVal = lowestLevel;
      if (includeThoughts === undefined) includeThoughts = true;
    } else {
      controlKey = 'thinkingBudget'; controlVal = budgetVal;
      if (includeThoughts === undefined) includeThoughts = budgetVal !== 0;
    }
  } else if (effortVal) {
    const mapped = mapEffortToControl(effortVal, spec);
    controlKey = mapped.key; controlVal = mapped.val;
    if (includeThoughts === undefined && mapped.key !== null) includeThoughts = mapped.key === 'thinkingLevel' || mapped.val !== 0;
  }
  if (controlKey === null && includeThoughts === undefined) return null;
  const out = {};
  if (controlKey !== null) out[controlKey] = controlVal;
  if (includeThoughts !== undefined) out.includeThoughts = includeThoughts;
  return out;
}

function extractOpenAITextContent(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((item) => isObj(item) && item.type === 'text' && typeof item.text === 'string').map((item) => item.text).join('\n');
  }
  if (isObj(content) && typeof content.text === 'string') return content.text;
  return '';
}

function openAIContentToGeminiParts(content) {
  if (content === null || content === undefined) return [];
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (!isObj(item)) continue;
      const type = item.type || '';
      if (type === 'text' || type === 'input_text') {
        const t = typeof item.text === 'string' ? item.text : '';
        if (t) parts.push({ text: t });
      } else if (type === 'image_url' || type === 'input_image') {
        const url = isObj(item.image_url) && typeof item.image_url.url === 'string' ? item.image_url.url
          : (typeof item.image_url === 'string' ? item.image_url : null);
        const parsed = parseDataURI(url || '');
        if (!parsed) throw conversionError('请使用 Base64 data URL 传入图片');
        parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.base64 } });
      } else if (type === 'input_audio' && isObj(item.input_audio)) {
        const audio = item.input_audio;
        const rawData = String(audio.data || '').trim();
        if (rawData) {
          const parsed = parseDataURI(rawData);
          if (parsed) parts.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.base64 } });
          else {
            const fmt = String(audio.format || 'wav').toLowerCase();
            const mime = audio.mime_type || audio.mimeType || `audio/${fmt}`;
            parts.push({ inlineData: { mimeType: mime, data: rawData } });
          }
        }
      }
    }
    return parts;
  }
  if (isObj(content) && typeof content.text === 'string' && content.text) return [{ text: content.text }];
  return [];
}

function normalizeToolResponseOutput(content) {
  if (content === null || content === undefined) return { result: '' };
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (!trimmed) return { result: '' };
    try {
      const parsed = JSON.parse(trimmed);
      return isObj(parsed) ? parsed : { result: parsed };
    } catch {
      return { result: content };
    }
  }
  return isObj(content) ? content : { result: content };
}

function normalizeOpenAIToolResult(content) {
  if (content === null || content === undefined) return [{ result: '' }, []];
  if (Array.isArray(content)) {
    const texts = [];
    const images = [];
    for (const item of content) {
      if (!isObj(item)) continue;
      const t = item.type || '';
      if ((t === 'text' || t === 'input_text') && typeof item.text === 'string') texts.push(item.text);
      else if (t === 'image_url' || t === 'input_image') {
        const url = isObj(item.image_url) && typeof item.image_url.url === 'string' ? item.image_url.url
          : (typeof item.image_url === 'string' ? item.image_url : null);
        const parsed = parseDataURI(url || '');
        if (!parsed) throw conversionError('请使用 Base64 data URL 传入图片');
        images.push({ inlineData: { mimeType: parsed.mimeType, data: parsed.base64 } });
      }
    }
    return [normalizeToolResponseOutput(texts.join('\n')), images];
  }
  return [normalizeToolResponseOutput(content), []];
}

function parseToolArguments(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return {};
  try { return JSON.parse(trimmed); } catch { return { input: String(raw) }; }
}

function openAIToolsToGemini(tools) {
  const declarations = [];
  const extraTools = [];
  for (const tool of tools || []) {
    if (!isObj(tool)) continue;
    const type = String(tool.type || '').trim().toLowerCase();
    if (type === 'google_search' || tool.googleSearch !== undefined) { extraTools.push({ googleSearch: {} }); continue; }
    if (type !== 'function' || !isObj(tool.function)) continue;
    const fn = tool.function;
    const name = String(fn.name || '').trim();
    if (!name) continue;
    const decl = { name };
    if (typeof fn.description === 'string' && fn.description.trim()) decl.description = fn.description.trim();
    if (fn.parameters !== undefined && fn.parameters !== null) decl.parameters = clean(fn.parameters);
    declarations.push(decl);
  }
  const out = extraTools.slice();
  if (declarations.length) out.push({ functionDeclarations: declarations });
  return out;
}

function openAIToolChoiceToGemini(choice) {
  if (choice === null || choice === undefined) return null;
  let mode = 'VALIDATED';
  let allowed = [];
  if (typeof choice === 'string') {
    switch (choice.trim().toLowerCase()) {
      case 'none': mode = 'NONE'; break;
      case 'required': mode = 'ANY'; break;
      case 'auto': mode = 'AUTO'; break;
      default: break;
    }
  } else if (isObj(choice) && String(choice.type || '').toLowerCase() === 'function'
    && isObj(choice.function) && typeof choice.function.name === 'string' && choice.function.name) {
    mode = 'ANY';
    allowed = [choice.function.name];
  }
  const cfg = { mode };
  if (allowed.length) cfg.allowedFunctionNames = allowed;
  return { functionCallingConfig: cfg };
}

function injectThoughtSignatures(contents, upstreamModel, supportedThinkingLevels, cache) {
  const requiresSig = ThoughtSignatureCache.requiresFunctionCallSignature(upstreamModel, supportedThinkingLevels);
  let currentTurnStart = -1;
  for (let idx = contents.length - 1; idx >= 0; idx--) {
    const c = contents[idx];
    if (isObj(c) && String(c.role || '').toLowerCase() === 'user') {
      const parts = Array.isArray(c.parts) ? c.parts : [];
      if (parts.length && !parts.some((p) => isObj(p) && isObj(p.functionResponse))) { currentTurnStart = idx; break; }
    }
  }
  return contents.map((content, ci) => {
    if (!isObj(content) || !Array.isArray(content.parts)) return content;
    const cObj = Object.assign({}, content);
    let firstFC = true;
    const newParts = [];
    for (const p of content.parts) {
      if (!isObj(p) || !isObj(p.functionCall)) { newParts.push(p); continue; }
      const needFallback = requiresSig && ci > currentTurnStart && firstFC;
      firstFC = false;
      if (typeof p.thoughtSignature === 'string' && p.thoughtSignature.trim()) { newParts.push(p); continue; }
      const callID = typeof p.functionCall.id === 'string' ? p.functionCall.id.trim() : '';
      const pObj = Object.assign({}, p);
      if (callID) {
        const cached = cache.get(upstreamModel, callID);
        if (cached) pObj.thoughtSignature = cached;
        else if (needFallback) pObj.thoughtSignature = ThoughtSignatureCache.fallbackSignature;
      } else if (needFallback) {
        pObj.thoughtSignature = ThoughtSignatureCache.fallbackSignature;
      }
      newParts.push(pObj);
    }
    cObj.parts = newParts;
    return cObj;
  });
}

function openAIToGeminiRequest(req, spec, cache = sharedCache) {
  if (!isObj(req)) throw conversionError('Request body must be a JSON object');
  const messages = Array.isArray(req.messages) ? req.messages : null;
  if (!messages || !messages.length) throw conversionError('messages must be a non-empty array');
  const onlySystem = messages.every((msg) => {
    const role = String((msg && msg.role) || '').trim().toLowerCase();
    return role === 'system' || role === 'developer';
  });
  const systemInstructions = [];
  const contents = [];
  const toolCallNameByID = {};
  let collectingSystem = true;

  for (const msg of messages) {
    if (!isObj(msg)) continue;
    const role = String(msg.role || '').trim().toLowerCase();
    if ((role === 'system' || role === 'developer') && collectingSystem && !onlySystem) {
      const text = extractOpenAITextContent(msg.content);
      if (text.trim()) systemInstructions.push(text);
      continue;
    }
    collectingSystem = false;

    if (role === 'tool') {
      const callID = String(msg.tool_call_id || '').trim();
      let fnName = String(msg.name || '').trim();
      if (!fnName && callID) fnName = toolCallNameByID[callID] || '';
      if (!fnName) fnName = 'tool';
      const [responseVal, mediaParts] = normalizeOpenAIToolResult(msg.content);
      const fr = { name: fnName, response: responseVal };
      if (callID) fr.id = callID;
      const frPart = { functionResponse: fr };
      const last = contents.length ? contents[contents.length - 1] : null;
      if (isObj(last) && last.role === 'user' && Array.isArray(last.parts)
        && isObj(last.parts[0]) && last.parts[0].functionResponse !== undefined) {
        last.parts.push(frPart, ...mediaParts);
      } else {
        contents.push({ role: 'user', parts: [frPart, ...mediaParts] });
      }
      continue;
    }

    const parts = openAIContentToGeminiParts(msg.content);
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!isObj(tc) || !isObj(tc.function)) continue;
        const fnName = String(tc.function.name || '').trim();
        if (!fnName) continue;
        const tcID = String(tc.id || '').trim();
        if (tcID) toolCallNameByID[tcID] = fnName;
        const parsedArgs = isObj(tc.function.arguments) ? tc.function.arguments : parseToolArguments(tc.function.arguments);
        const fcObj = { name: fnName, args: parsedArgs };
        if (tcID) fcObj.id = tcID;
        const part = { functionCall: fcObj };
        const extraGoogle = (isObj(tc.extra_content) && isObj(tc.extra_content.google)) ? tc.extra_content.google
          : ((isObj(tc.extraContent) && isObj(tc.extraContent.google)) ? tc.extraContent.google : null);
        const rawSig = (extraGoogle && typeof extraGoogle.thought_signature === 'string' && extraGoogle.thought_signature)
          || (extraGoogle && typeof extraGoogle.thoughtSignature === 'string' && extraGoogle.thoughtSignature)
          || (typeof tc.thought_signature === 'string' && tc.thought_signature)
          || (typeof tc.thoughtSignature === 'string' && tc.thoughtSignature)
          || '';
        const sig = String(rawSig).trim();
        if (sig) part.thoughtSignature = sig;
        parts.push(part);
      }
    }
    if (!parts.length) continue;
    const geminiRole = (role === 'assistant' || role === 'model') ? 'model' : 'user';
    contents.push({ role: geminiRole, parts });
  }
  if (!contents.length) throw conversionError('No valid conversation messages found');

  const genConfig = { candidateCount: 1 };
  const thinkingCfg = openAIThinkingConfig(req, spec);
  if (thinkingCfg) genConfig.thinkingConfig = thinkingCfg;
  if (req.temperature !== undefined && req.temperature !== null) genConfig.temperature = req.temperature;
  if (req.top_p !== undefined && req.top_p !== null) genConfig.topP = req.top_p;
  if (req.top_k !== undefined && req.top_k !== null) genConfig.topK = req.top_k;
  if (req.max_completion_tokens !== undefined && req.max_completion_tokens !== null) genConfig.maxOutputTokens = req.max_completion_tokens;
  else if (req.max_tokens !== undefined && req.max_tokens !== null) genConfig.maxOutputTokens = req.max_tokens;
  const stops = normalizeStopSequences(req.stop);
  if (stops && stops.length) genConfig.stopSequences = stops;
  if (isObj(req.response_format)) {
    const fmt = req.response_format;
    const fmtType = String(fmt.type || '').trim().toLowerCase();
    if (fmtType === 'json_object') genConfig.responseMimeType = 'application/json';
    else if (fmtType === 'json_schema') {
      genConfig.responseMimeType = 'application/json';
      if (isObj(fmt.json_schema) && fmt.json_schema.schema !== undefined && fmt.json_schema.schema !== null) {
        genConfig.responseSchema = clean(fmt.json_schema.schema);
      }
    }
  }
  applyBrowserThinkingDefaults(genConfig, spec);

  const root = {
    contents: injectThoughtSignatures(contents, spec.upstreamModel, spec.supportedThinkingLevels, cache),
    generationConfig: genConfig,
  };
  if (systemInstructions.length) {
    root.systemInstruction = { parts: [{ text: systemInstructions.join('\n\n') }] };
  }
  const geminiTools = openAIToolsToGemini(Array.isArray(req.tools) ? req.tools : []);
  if (isObj(req.web_search_options) && !geminiTools.some((t) => t.googleSearch !== undefined)) {
    geminiTools.push({ googleSearch: {} });
  }
  if (geminiTools.length) {
    root.tools = geminiTools;
    const tc = openAIToolChoiceToGemini(req.tool_choice);
    if (tc) root.toolConfig = tc;
  }
  return root;
}

function normalizeStopSequences(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val.trim() ? [val] : null;
  if (Array.isArray(val)) {
    const list = val.filter((s) => typeof s === 'string' && s.trim());
    return list.length ? list : null;
  }
  return null;
}

// ---------------- Response conversion helpers ----------------

function isBlockedPrompt(gemini) {
  const reason = gemini && isObj(gemini.promptFeedback) ? gemini.promptFeedback.blockReason : null;
  return typeof reason === 'string' && reason.length > 0 && reason.toUpperCase() !== 'BLOCK_REASON_UNSPECIFIED';
}

function responseCandidates(gemini) {
  if (isObj(gemini) && Array.isArray(gemini.candidates) && gemini.candidates.length) return gemini.candidates;
  if (isObj(gemini) && isBlockedPrompt(gemini) && isObj(gemini.promptFeedback)) {
    const pf = gemini.promptFeedback;
    let text = `blockReason: ${pf.blockReason}`;
    if (pf.blockReasonMessage) text += `\nblockReasonMessage: ${pf.blockReasonMessage}`;
    return [{
      content: { role: 'model', parts: [{ text }] },
      finishReason: 'SAFETY',
    }];
  }
  return [];
}

function extractPartsToOpenAI(parts, upstreamModel, cache) {
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  for (const part of parts || []) {
    if (!isObj(part)) continue;
    if (isObj(part.functionCall) && typeof part.functionCall.name === 'string' && part.functionCall.name.trim()) {
      const fc = part.functionCall;
      const name = fc.name.trim();
      const id = (typeof fc.id === 'string' && fc.id.length) ? fc.id : genID('call_', 24).toLowerCase();
      const args = JSON.stringify(isObj(fc.args) ? fc.args : {});
      const toolCall = { id, type: 'function', function: { name, arguments: args } };
      const sig = typeof part.thoughtSignature === 'string' ? part.thoughtSignature.trim() : '';
      if (sig) {
        cache.set(upstreamModel, id, sig);
        toolCall.extra_content = { google: { thought_signature: sig } };
      }
      toolCalls.push(toolCall);
      continue;
    }
    if (typeof part.text === 'string' && part.text.length) {
      if (part.thought === true) reasoning += part.text;
      else content += part.text;
    }
  }
  return { content, reasoning, toolCalls };
}

function extractOpenAIUsage(raw) {
  if (!isObj(raw)) return null;
  const prompt = protoInt(raw.promptTokenCount) ?? 0;
  const candidates = protoInt(raw.candidatesTokenCount) ?? 0;
  const thoughts = protoInt(raw.thoughtsTokenCount) ?? 0;
  const cached = protoInt(raw.cachedContentTokenCount) ?? 0;
  const completionTotal = candidates + thoughts;
  const total = protoInt(raw.totalTokenCount) ?? (prompt + completionTotal);
  const usage = {
    prompt_tokens: prompt,
    completion_tokens: completionTotal,
    total_tokens: total,
    completion_tokens_details: { reasoning_tokens: thoughts },
  };
  if (cached > 0) usage.prompt_tokens_details = { cached_tokens: cached };
  return usage;
}

function mapOpenAIFinishReason(reason) {
  const r = String(reason || '').trim().toUpperCase();
  if (!r || r === 'FINISH_REASON_UNSPECIFIED') return { mapped: '', terminal: false };
  if (r === 'STOP') return { mapped: 'stop', terminal: true };
  if (r === 'MAX_TOKENS') return { mapped: 'length', terminal: true };
  if (require('./wire').isSafetyFinishReason(r)) return { mapped: 'content_filter', terminal: true };
  return { mapped: 'stop', terminal: true };
}

function finishMessageFallback(content, finishReason, finishMessage) {
  if (content && content.trim()) return content;
  const msg = String(finishMessage || '').trim();
  if (!msg) return '';
  const r = String(finishReason || '').trim();
  return r ? `finishReason: ${r}\nfinishMessage: ${msg}` : `finishMessage: ${msg}`;
}

// citation annotations for Google Search grounding.
function openAIAnnotations(grounding, parts) {
  if (!isObj(grounding) || !Array.isArray(grounding.groundingChunks) || !Array.isArray(grounding.groundingSupports)) return [];
  const sources = grounding.groundingChunks;
  const supports = grounding.groundingSupports;
  const visibleParts = new Map();
  let offset = 0;
  parts.forEach((part, index) => {
    if (!isObj(part) || part.thought === true || typeof part.text !== 'string') return;
    visibleParts.set(index, { text: part.text, offset });
    offset += Array.from(part.text).length;
  });
  const annotations = [];
  for (const support of supports) {
    if (!isObj(support) || !isObj(support.segment)) continue;
    const seg = support.segment;
    const part = visibleParts.get(seg.partIndex ?? 0);
    if (!part || typeof seg.endIndex !== 'number') continue;
    const start = seg.startIndex ?? 0;
    const end = seg.endIndex;
    const bytes = Buffer.from(part.text, 'utf8');
    if (!(start >= 0 && start < end && end <= bytes.length)) continue;
    // convert byte offsets to code point offsets
    const before = bytes.subarray(0, start).toString('utf8');
    const until = bytes.subarray(0, end).toString('utf8');
    const startIdx = Array.from(before).length;
    const endIdx = Array.from(until).length;
    if (typeof seg.text === 'string' && seg.text.length) {
      const slice = bytes.subarray(start, end).toString('utf8');
      if (slice !== seg.text) continue;
    }
    for (const slot of Array.isArray(support.groundingChunkIndices) ? support.groundingChunkIndices : []) {
      const src = sources[slot];
      if (!src || !isObj(src.web) || typeof src.web.uri !== 'string') continue;
      const annotation = {
        type: 'url_citation',
        url_citation: {
          url: src.web.uri,
          title: src.web.title || '',
          start_index: part.offset + startIdx,
          end_index: part.offset + endIdx,
        },
      };
      if (!annotations.some((a) => JSON.stringify(a) === JSON.stringify(annotation))) annotations.push(annotation);
    }
  }
  return annotations;
}

function openAINonStreamResponse(mergedGemini, requestedModel, upstreamModel, cache = sharedCache) {
  const now = Math.floor(Date.now() / 1000);
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  const candidates = responseCandidates(mergedGemini);
  const choices = [];
  candidates.forEach((cand, idx) => {
    const parts = isObj(cand) && isObj(cand.content) && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    const extracted = extractPartsToOpenAI(parts, upstreamModel, cache);
    const finishReasonRaw = (isObj(cand) && cand.finishReason) || '';
    const finishMessage = (isObj(cand) && cand.finishMessage) || '';
    const finalContent = finishMessageFallback(extracted.content, finishReasonRaw, finishMessage);
    let finishReason = mapOpenAIFinishReason(finishReasonRaw).mapped;
    if (!finishReason) finishReason = 'stop';
    if (isBlockedPrompt(mergedGemini)) finishReason = 'content_filter';
    else if (extracted.toolCalls.length && String(finishReasonRaw).toUpperCase() === 'STOP') finishReason = 'tool_calls';
    const message = { role: 'assistant', content: finalContent };
    if (extracted.reasoning) message.reasoning_content = extracted.reasoning;
    if (extracted.toolCalls.length) message.tool_calls = extracted.toolCalls;
    const annotations = openAIAnnotations(isObj(cand) ? cand.groundingMetadata : null, parts);
    if (annotations.length) message.annotations = annotations;
    choices.push({ index: idx, message, finish_reason: finishReason });
  });
  if (!choices.length) choices.push({ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' });
  const usage = extractOpenAIUsage(mergedGemini && mergedGemini.usageMetadata) || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  return {
    id, object: 'chat.completion', created: now, model: requestedModel, choices, usage,
  };
}

class OpenAIStreamConverter {
  constructor({ requestedModel, upstreamModel, includeUsage = true, includeGrounding = false, cache = sharedCache }) {
    this.id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
    this.created = Math.floor(Date.now() / 1000);
    this.requestedModel = requestedModel;
    this.upstreamModel = upstreamModel;
    this.includeUsage = includeUsage;
    this.includeGrounding = includeGrounding;
    this.cache = cache;
    this.sentRole = false;
    this.emittedContent = false;
    this.didFinish = false;
    this.emittedUsage = false;
    this.emittedToolCall = false;
    this.nextToolCallIndex = 0;
    this.toolIndexByID = {};
    // grounding accumulator
    const { GeminiGroundingMetadata } = require('./grounding');
    this.grounding = new GeminiGroundingMetadata();
    this.groundedParts = [];
    this.cumulativeUsage = require('./wire').emptyUsage();
    this.hasCumulativeUsage = false;
    this.pendingFinishReason = null;
  }

  convert(chunk) {
    if (this.didFinish) return null;
    if (this.includeGrounding) {
      const { appendMergedParts } = require('./wire');
      appendMergedParts(chunk.parts, this.groundedParts, true);
      if (chunk.groundingMetadata) this.grounding.merge(chunk.groundingMetadata);
    }
    if (chunk.usageMetadata) {
      this.hasCumulativeUsage = true;
      const u = chunk.usageMetadata;
      const c = this.cumulativeUsage;
      c.promptTokenCount = Math.max(c.promptTokenCount, u.promptTokenCount);
      c.candidatesTokenCount = Math.max(c.candidatesTokenCount, u.candidatesTokenCount);
      c.thoughtsTokenCount = Math.max(c.thoughtsTokenCount, u.thoughtsTokenCount);
      c.cachedContentTokenCount = Math.max(c.cachedContentTokenCount, u.cachedContentTokenCount);
      c.totalTokenCount = Math.max(c.totalTokenCount, u.totalTokenCount);
    }
    const geminiJSON = chunk.toGeminiJSONValue();
    const candidates = responseCandidates(geminiJSON);
    if (!candidates.length) return null;
    const cand = candidates[0];
    const delta = {};
    const parts = isObj(cand.content) && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    const extracted = extractPartsToOpenAI(parts, this.upstreamModel, this.cache);
    if (extracted.content) {
      delta.content = extracted.content;
      if (extracted.content.trim()) this.emittedContent = true;
    }
    if (extracted.reasoning) delta.reasoning_content = extracted.reasoning;
    if (extracted.toolCalls.length) {
      this.emittedToolCall = true;
      const chunkCalls = [];
      for (const tc of extracted.toolCalls) {
        const callID = tc.id || '';
        let idx;
        if (callID && this.toolIndexByID[callID] !== undefined) idx = this.toolIndexByID[callID];
        else {
          idx = this.nextToolCallIndex++;
          if (callID) this.toolIndexByID[callID] = idx;
        }
        chunkCalls.push(Object.assign({ index: idx }, tc));
      }
      delta.tool_calls = chunkCalls;
    }
    const rawReason = cand.finishReason || '';
    const mapped = mapOpenAIFinishReason(rawReason);
    if (chunk.promptFeedback && chunk.promptFeedback.isBlocked) this.pendingFinishReason = 'content_filter';
    else if (mapped.terminal && this.pendingFinishReason !== 'content_filter') {
      this.pendingFinishReason = (this.emittedToolCall && mapped.mapped === 'stop' && String(rawReason).toUpperCase() === 'STOP')
        ? 'tool_calls' : mapped.mapped;
    }
    if (!this.emittedContent && mapped.terminal) {
      const fallback = finishMessageFallback('', rawReason, cand.finishMessage || '');
      if (fallback) { delta.content = fallback; this.emittedContent = true; }
    }
    if (!Object.keys(delta).length) return null;
    this.addRoleIfNeeded(delta);
    return this.choiceChunk(delta, null);
  }

  addRoleIfNeeded(delta) {
    if (this.sentRole) return;
    this.sentRole = true;
    delta.role = 'assistant';
  }

  choiceChunk(delta, finishReason) {
    const payload = {
      id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.requestedModel,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (this.includeUsage) payload.usage = null;
    return payload;
  }

  finish() {
    if (this.didFinish) return null;
    this.didFinish = true;
    const delta = {};
    this.addRoleIfNeeded(delta);
    if (this.includeGrounding) {
      const metadata = this.grounding.toJSONValue();
      if (metadata) {
        const parts = this.groundedParts.map((p) => p.toJSONValue());
        const annotations = openAIAnnotations(metadata, parts);
        if (annotations.length) delta.annotations = annotations;
      }
    }
    const finishReason = this.pendingFinishReason || (this.emittedToolCall ? 'tool_calls' : 'stop');
    return this.choiceChunk(delta, finishReason);
  }

  trailingUsageChunkIfNeeded() {
    if (!this.didFinish || !this.includeUsage || !this.hasCumulativeUsage || this.emittedUsage) return null;
    this.emittedUsage = true;
    const payload = { id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.requestedModel, choices: [] };
    const usage = extractOpenAIUsage(require('./wire').usageToJSON(this.cumulativeUsage));
    if (usage) payload.usage = usage;
    return payload;
  }
}

module.exports = {
  ThoughtSignatureCache, sharedCache,
  prepareNativeGeminiRequest, openAIToGeminiRequest,
  openAINonStreamResponse, OpenAIStreamConverter,
  extractPartsToOpenAI, extractOpenAIUsage, mapOpenAIFinishReason, finishMessageFallback,
  isBlockedPrompt, responseCandidates, openAIAnnotations,
  parseDataURI, validateGeminiParts, validateGeminiMedia, cleanToolsArray,
  normalizeToolResponseOutput, openAIContentToGeminiParts,
};
