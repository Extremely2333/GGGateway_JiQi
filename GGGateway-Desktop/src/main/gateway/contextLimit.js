'use strict';
// Share-key input context limit helpers.
// Counts the *input* of a normalized Gemini request (system instruction, contents, tools, media).
// Token counts are a deliberately simple, cross-platform estimate:
//   - CJK / full-width / emoji code points: 1 token each
//   - every other 4 characters: 1 token (rounded up)
//   - each inline/file media part: 258 tokens
// The same algorithm is mirrored in Android and iOS so all four builds agree.

const MAX_INPUT_TOKENS = 10_000_000;
const MEDIA_PART_TOKENS = 258;

function isCjkCodePoint(cp) {
  return (cp >= 0x2e80 && cp <= 0x9fff)
    || (cp >= 0xac00 && cp <= 0xd7af)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe30 && cp <= 0xfe4f)
    || (cp >= 0xff00 && cp <= 0xffef)
    || cp > 0xffff;
}

function estimateTextTokens(text) {
  if (text == null) return 0;
  const value = String(text);
  if (!value) return 0;
  let tokens = 0;
  let other = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (isCjkCodePoint(cp)) {
      tokens += 1;
    } else {
      other += 1;
    }
  }
  tokens += Math.ceil(other / 4);
  return tokens;
}

function scanParts(parts, addTokens) {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    if (typeof part.text === 'string' && part.text) addTokens(estimateTextTokens(part.text));
    if (part.inlineData != null || part.inline_data != null || part.fileData != null || part.file_data != null) {
      addTokens(MEDIA_PART_TOKENS);
    }
    if (part.functionCall != null || part.function_call != null) {
      const fc = part.functionCall != null ? part.functionCall : part.function_call;
      try { addTokens(estimateTextTokens(JSON.stringify(fc))); } catch { /* ignore */ }
    }
    if (part.functionResponse != null || part.function_response != null) {
      const fr = part.functionResponse != null ? part.functionResponse : part.function_response;
      try { addTokens(estimateTextTokens(JSON.stringify(fr))); } catch { /* ignore */ }
    }
  }
}

function estimateGeminiInputTokens(geminiBody) {
  if (!geminiBody || typeof geminiBody !== 'object') return 0;
  let tokens = 0;
  const add = (n) => { tokens += n; };
  const system = geminiBody.systemInstruction != null ? geminiBody.systemInstruction : geminiBody.system_instruction;
  if (system && typeof system === 'object') scanParts(system.parts, add);
  if (Array.isArray(geminiBody.contents)) {
    for (const content of geminiBody.contents) {
      if (content && typeof content === 'object') scanParts(content.parts, add);
    }
  }
  if (Array.isArray(geminiBody.tools) && geminiBody.tools.length) {
    try { add(estimateTextTokens(JSON.stringify(geminiBody.tools))); } catch { /* ignore */ }
  }
  return Math.max(0, Math.round(tokens));
}

function contextLimitRejection(sharedKey, geminiBody) {
  const limit = sharedKey && Number.isFinite(Number(sharedKey.maxInputTokens)) ? Math.trunc(Number(sharedKey.maxInputTokens)) : null;
  if (!limit || limit <= 0) return null;
  const estimated = estimateGeminiInputTokens(geminiBody);
  if (estimated <= limit) return null;
  return {
    estimated,
    limit,
    message: `输入上下文过长：估算约 ${estimated} tokens，超过该分享 Key 的上限 ${limit} tokens（未请求上游，不消耗额度）。`,
  };
}

module.exports = {
  MAX_INPUT_TOKENS,
  MEDIA_PART_TOKENS,
  estimateTextTokens,
  estimateGeminiInputTokens,
  contextLimitRejection,
};
