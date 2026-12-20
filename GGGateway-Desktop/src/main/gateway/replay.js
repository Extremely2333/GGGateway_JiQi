'use strict';
// RequestReplayStore.swift port — one saved response answers the next matching inference call.

const { CaptureText } = require('./capture');

function inferDelivery(protocolKind, stream, response) {
  if (!stream) return 'Sync';
  if (protocolKind === 'OpenAI') return 'SSE';
  if (protocolKind === 'Gemini') {
    return String(response || '').trim().startsWith('[') ? 'JSON 流' : 'SSE';
  }
  return null;
}

class RequestReplayStore {
  constructor({ onChange } = {}) {
    this.current = null;
    this.onChange = onChange || (() => {});
  }

  get armed() {
    if (!this.current) return null;
    const { captureID, protocolKind, delivery, model } = this.current.info;
    return { captureID, protocolKind, delivery, model };
  }

  armEntry(capture) {
    if (!capture) return '找不到保存的请求与响应。';
    if (capture.category !== 'chat' || capture.method !== 'POST') return '只有对话请求可以补发。';
    const errText = capture.errorMessage == null ? '' : String(capture.errorMessage).trim();
    if (capture.httpStatus !== 200 || errText.length > 0) return '只能补发完整成功的请求。';
    let protocolKind;
    if (capture.protocolKind === 'OpenAI') protocolKind = 'OpenAI';
    else if (capture.protocolKind === 'Gemini') protocolKind = 'Gemini';
    else return '这条记录不是受支持的对话协议。';
    const response = capture.clientRawResponse || '';
    if (!response.trim()) return '这条记录没有可补发的响应内容。';
    if (response.endsWith(CaptureText.truncationNotice)) return '这条响应在保存时已被截断，无法完整补发。';
    const delivery = inferDelivery(protocolKind, !!capture.stream, response);
    if (!delivery) return '无法识别这条响应的传输格式。';
    if (delivery === 'Sync') {
      if (!response.trim().startsWith('{')) return '响应内容不是完整的 JSON。';
    } else if (delivery === 'JSON 流') {
      const trimmed = response.trim();
      if (!(trimmed.startsWith('[') && trimmed.endsWith(']'))) return '响应内容不是完整的 JSON 流。';
    } else if (delivery === 'SSE') {
      if (protocolKind === 'OpenAI') {
        if (!response.trim().endsWith('data: [DONE]')) return '这条流式响应没有正常结束。';
      }
    }
    const info = { captureID: capture.id, protocolKind, delivery, model: capture.model || '' };
    this.current = { info, response };
    this.onChange(this.armed);
    return null;
  }

  arm(captureID, store) {
    return this.armEntry(store ? store.get(captureID) : null);
  }

  cancel() {
    this.current = null;
    this.onChange(null);
  }

  cancelCapture(captureID) {
    if (this.current && this.current.info.captureID === captureID) {
      this.current = null;
      this.onChange(null);
    }
  }

  consume(protocolKind, delivery) {
    if (!this.current) return null;
    if (this.current.info.protocolKind !== protocolKind || this.current.info.delivery !== delivery) return null;
    const response = this.current.response;
    this.current = null;
    this.onChange(null);
    return response;
  }
}

module.exports = { RequestReplayStore, inferDelivery };
