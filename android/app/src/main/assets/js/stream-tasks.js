import { getActiveConvId } from './conversation-manager.js?v=1213';
import { sendMessage } from './chat-engine.js?v=1213';
import { renderChatMessages, setSendButtonNormal, setSendButtonStop, setStatus, showThinkBlock, updateThinkText, updateStreamText, appendAiPlaceholder } from './ui-renderer.js?v=1213';

const tasks = new Map();
export const hasTasks = () => tasks.size > 0;
export const isStreaming = () => tasks.has(getActiveConvId());
export const stopCurrent = () => tasks.get(getActiveConvId())?.abort();
export function beginTask(controller) {
  const id = getActiveConvId();
  if (tasks.has(id)) throw new Error('当前对话正在生成');
  tasks.set(id, controller);
  setSendButtonStop();
  return id;
}
export function finishTask(id) {
  tasks.delete(id);
  if (id === getActiveConvId()) setSendButtonNormal();
}
export function syncStreamUi() {
  if (isStreaming()) setSendButtonStop(); else setSendButtonNormal();
  setStatus(true, isStreaming() ? '生成中…' : tasks.size ? `${tasks.size} 个会话正在后台生成` : '就绪');
}
export async function runTextTask(model, controller, params, options) {
  const id = getActiveConvId();
  const current = () => getActiveConvId() === id && tasks.get(id) === controller;
  function target() {
    if (!current() || document.hidden) return null;
    const groups = document.querySelectorAll('#chatInner .msg-group');
    const group = groups[groups.length - 1];
    if (!group?.querySelector('.msg.ai') || (Number.isInteger(options.reviseIndex) && !group.querySelector('.streaming'))) return appendAiPlaceholder().group;
    return group;
  }
  let error = '';
  try {
    await sendMessage(model, controller, {
      onThink(text) {
        const group = target();
        const block = group?.querySelector('.think-block');
        if (block) { showThinkBlock(block); updateThinkText(group.querySelector('.think-body'), text); }
      },
      onContent(text) {
        const el = target()?.querySelector('.msg.ai');
        if (el) { el.classList.add('streaming'); updateStreamText(el, text); }
      },
      onDone() {}, onAbort() {}, onError(message) { error = message; },
    }, params, { ...options, conversationId: id });
  } catch (e) { error = e.message; }
  finally {
    const visible = current();
    finishTask(id);
    if (visible) {
      renderChatMessages();
      setStatus(!error, error || (controller.signal.aborted ? '已停止' : '就绪'));
    }
  }
}
