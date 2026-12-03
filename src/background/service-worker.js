import { normalizeRefreshIntervalMinutes } from '../shared/constants.js';
import { getSettings } from '../shared/storage.js';

const NATIVE_HOST_NAME = 'com.maillens.imap_host';
const AUTO_REFRESH_ALARM_NAME = 'maillens-auto-refresh';

let nativePort = null;
let nativeReqSeq = 0;
const nativePending = new Map();

async function syncAutoRefreshAlarm(overrideConfig = null) {
  if (!chrome.alarms) return;
  try {
    const settings = overrideConfig || (await getSettings());
    const enabled = settings?.autoRefreshEnabled !== false;
    const periodInMinutes = normalizeRefreshIntervalMinutes(settings?.autoRefreshMinutes);

    await chrome.alarms.clear(AUTO_REFRESH_ALARM_NAME);
    if (enabled) {
      chrome.alarms.create(AUTO_REFRESH_ALARM_NAME, { periodInMinutes });
    }
  } catch {
    // Ignore alarm scheduling errors
  }
}

async function setupSidePanelAndMenu() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch {
    // Ignore if unavailable
  }

  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: 'maillens-open',
        title: '打开 邮简 AI 邮件侧边栏',
        contexts: ['page', 'selection'],
      });
    });
  } catch {
    // Ignore context menu errors
  }
}

function ensureNativePort() {
  if (nativePort) return nativePort;
  if (!chrome.runtime?.connectNative) {
    throw new Error('当前浏览器环境不支持 Native Messaging');
  }

  const port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  nativePort = port;

  port.onMessage.addListener((msg) => {
    const id = msg?.id;
    const entry = id ? nativePending.get(id) : null;
    if (!entry) return;
    nativePending.delete(id);
    clearTimeout(entry.timer);
    if (msg.ok) {
      entry.resolve({ ok: true, ...(msg.data || {}) });
    } else {
      // Structured failures (e.g. CERT_INVALID for an untrusted IMAP certificate) must survive
      // the hop, otherwise the side panel can only show a plain message.
      entry.resolve({
        ok: false,
        error: msg.error || 'IMAP 托管服务处理失败',
        ...(msg.code ? { code: msg.code } : {}),
        ...(msg.cert ? { cert: msg.cert } : {}),
      });
    }
  });

  port.onDisconnect.addListener(() => {
    const errMsg = chrome.runtime.lastError?.message || '';
    const notFound = /not found|forbidden|access denied|specified native messaging host/i.test(errMsg);
    for (const [id, entry] of nativePending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        ok: false,
        nativeNotRegistered: notFound || !errMsg,
        error: errMsg || '本地托管服务未注册或已断开',
      });
      nativePending.delete(id);
    }
    if (nativePort === port) {
      nativePort = null;
    }

    // Tell the side panel the pipe is gone (host uninstalled, killed or crashed) so the
    // "已连接" status does not linger after an uninstall.
    //
    // Never announce a *failed connect*: the host simply being unregistered triggers a
    // disconnect immediately, and the panel would probe again on that event — an endless
    // "检测中 ↔ 未连接" flicker.
    if (!notFound) {
      try {
        chrome.runtime.sendMessage({ type: 'NATIVE_HOST_DISCONNECTED' }).catch(() => {});
      } catch {
        // No listener (panel closed) — nothing to notify
      }
    }
  });

  return port;
}

function callNativeHost(action, payload = {}) {
  return new Promise((resolve) => {
    let port;
    try {
      port = ensureNativePort();
    } catch (err) {
      resolve({ ok: false, nativeNotRegistered: true, error: err?.message || '不支持 Native Messaging' });
      return;
    }

    nativeReqSeq += 1;
    const id = `nm_${nativeReqSeq}_${Date.now()}`;
    const timer = setTimeout(() => {
      if (nativePending.has(id)) {
        nativePending.delete(id);
        resolve({ ok: false, error: 'IMAP 托管服务请求超时' });
      }
    }, 25000);

    nativePending.set(id, { resolve, timer });
    try {
      port.postMessage({ id, action, payload });
    } catch (err) {
      clearTimeout(timer);
      nativePending.delete(id);
      nativePort = null;
      resolve({
        ok: false,
        nativeNotRegistered: true,
        error: err?.message || '无法发送消息到托管服务',
      });
    }
  });
}

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch?.(() => {});
syncAutoRefreshAlarm().catch(() => {});

chrome.action?.onClicked?.addListener(async (tab) => {
  if (!tab?.windowId) return;
  try {
    await chrome.sidePanel?.open?.({ windowId: tab.windowId });
  } catch {
    // Ignore if openPanelOnActionClick already handled it
  }
});

chrome.runtime.onInstalled.addListener(() => {
  setupSidePanelAndMenu();
  syncAutoRefreshAlarm().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  setupSidePanelAndMenu();
  syncAutoRefreshAlarm().catch(() => {});
  callNativeHost('health', {}).catch(() => {});
});

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== AUTO_REFRESH_ALARM_NAME) return;
  try {
    chrome.runtime.sendMessage({ type: 'AUTO_REFRESH_INBOX', triggeredAt: Date.now() }).catch(() => {});
  } catch {
    // Side panel is closed
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'maillens-open' && tab?.windowId) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    } catch {
      // Ignore
    }
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return false;

  if (message.type === 'NATIVE_IMAP_REQUEST') {
    callNativeHost(message.action, message.payload || {}).then(sendResponse);
    return true;
  }

  // OAuth token redemption is proxied through the native host so it is executed by Node
  // (no Origin header => Azure does not answer AADSTS90023).
  if (message.type === 'NATIVE_OAUTH_REQUEST') {
    callNativeHost('oauth_token', message.payload || {}).then(sendResponse);
    return true;
  }

  if (message.type === 'SYNC_AUTO_REFRESH_ALARM') {
    syncAutoRefreshAlarm(message.payload || null).then(() => sendResponse({ ok: true }));
    return true;
  }

  return false;
});
