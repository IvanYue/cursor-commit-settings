'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const { loadSettings, saveSetting, backupSettings, restoreSettings } = require('./database');

const command = 'magpieCommitSettings.open';
const title = 'cursor-commit-settings';
const defaultBridgeRoot = path.join(os.homedir(), '.config', 'magpie-cursor-bridge');
const defaultDatabasePath = path.join(defaultBridgeRoot, 'data', 'bridge.db');
const backupPath = path.join(os.homedir(), '.config', 'magpie-commit-settings', 'backups.db');

function databasePath() {
  const setting = vscode.workspace.getConfiguration('magpieCommitSettings');
  const value = setting.inspect('databasePath')?.globalValue;
  if (value !== undefined && typeof value !== 'string') {
    throw new Error('桥接数据库路径必须是文本。');
  }
  const configured = value?.trim();
  if (!configured) return defaultDatabasePath;
  if (!path.isAbsolute(configured)) throw new Error('请在扩展设置中填写 SQLite 数据库的绝对路径。');
  return path.normalize(configured);
}

async function bridgeUsesMemory(file) {
  if (file !== defaultDatabasePath) return false;
  try {
    const status = JSON.parse(await fs.readFile(path.join(defaultBridgeRoot, 'status.json'), 'utf8'));
    return status.state === 'connected' && status.mode === 'lite';
  } catch {
    return false;
  }
}

function activate(context) {
  let panel;
  context.subscriptions.push(vscode.commands.registerCommand(command, () => {
    if (process.platform !== 'darwin' && process.platform !== 'win32') {
      return vscode.window.showErrorMessage('仅支持 macOS 与 Windows 上的 Cursor。');
    }
    if (panel) {
      panel.reveal();
      return;
    }

    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    const opened = vscode.window.createWebviewPanel(command, title, vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    opened.iconPath = vscode.Uri.joinPath(media, 'icon.png');
    panel = opened;
    let busy = false;
    let disposed = false;
    let loadedPath;
    let loadedSettings;

    async function readState(file) {
      const [settings, inMemory] = await Promise.all([loadSettings(file, backupPath), bridgeUsesMemory(file)]);
      loadedPath = file;
      loadedSettings = settings;
      return { settings, file, inMemory };
    }

    async function handleMessage(message) {
      if (message.dirty === true && (message.type === 'load' || message.type === 'restore')) {
        const action = message.type === 'restore' ? '恢复上次设置' : '重新读取';
        const choice = await vscode.window.showWarningMessage(
          `${action}会覆盖面板里未保存的更改。`,
          { modal: true },
          action,
        );
        if (choice !== action) return { type: 'cancelled' };
      }

      const file = databasePath();
      if (message.type === 'load') return { type: 'loaded', ...await readState(file) };
      if (file !== loadedPath) throw new Error('数据库路径已变化，请先点击「重新读取」。');
      if (message.type === 'restore') {
        if (!loadedSettings.backup) throw new Error('当前桥接数据库还没有本地备份。');
        const result = await restoreSettings(file, backupPath, loadedSettings);
        return { type: 'restored', ...result, ...await readState(file) };
      }
      if (message.type === 'backup') {
        if (loadedSettings.backup) {
          const choice = await vscode.window.showWarningMessage(
            '用当前已保存的提交模型和提示词替换上次备份？',
            { modal: true },
            '替换备份',
          );
          if (choice !== '替换备份') return { type: 'cancelled', message: '已保留上次备份。' };
        }
        const backup = await backupSettings(file, backupPath, loadedSettings);
        loadedSettings.backup = backup;
        return { type: 'backedUp', backup };
      }
      const backup = await saveSetting(file, message.field, message.value, message.previousValue, backupPath);
      loadedSettings[message.field] = message.value;
      loadedSettings.backup = backup;
      return { type: 'saved', backup, inMemory: await bridgeUsesMemory(file) };
    }

    const receiver = opened.webview.onDidReceiveMessage(async (message) => {
      if (busy || !['load', 'save', 'backup', 'restore'].includes(message?.type)) return;
      busy = true;
      let response;
      try {
        response = await handleMessage(message);
      } catch (error) {
        response = { type: 'error', message: error.message };
      } finally {
        busy = false;
      }
      if (!disposed) await opened.webview.postMessage(response);
    });
    opened.onDidDispose(() => {
      disposed = true;
      receiver.dispose();
      panel = undefined;
    });
    context.subscriptions.push(opened);
    opened.webview.html = panelHtml(opened.webview, media);
  }));
}

function panelHtml(webview, media) {
  const nonce = randomBytes(18).toString('base64');
  const stylesheet = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
  const icon = webview.asWebviewUri(vscode.Uri.joinPath(media, 'icon.png'));
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
  <title>${title}</title>
  <link rel="stylesheet" href="${stylesheet}">
</head>
<body>
  <main>
    <header>
      <div class="panel-title">
        <img src="${icon}" width="36" height="36" alt="">
        <h1>Git 提交设置</h1>
      </div>
      <button id="reload" class="secondary" type="button">重新读取</button>
    </header>
    <p id="mode-note" class="warning" hidden>桥接正在使用轻量模式。切回默认模式后，磁盘中的设置会生效。</p>

    <section class="settings-group backup-group" aria-labelledby="backup-label">
      <div class="backup-summary">
        <h2 id="backup-label">本地备份</h2>
        <p id="backup-note" class="hint"></p>
      </div>
      <div class="backup-actions">
        <button id="backup" class="secondary" type="button" disabled>备份已保存设置</button>
        <button id="restore" type="button" aria-describedby="backup-note" disabled>恢复上次设置</button>
      </div>
    </section>

    <section class="settings-group" aria-labelledby="model-label">
      <label id="model-label" for="model">提交模型</label>
      <div class="model-row">
        <select id="model" aria-describedby="model-note" disabled></select>
        <button id="save-model" type="button" disabled>保存模型</button>
      </div>
      <p id="model-note" class="hint"></p>
    </section>

    <section class="settings-group" aria-labelledby="prompt-label">
      <label id="prompt-label" for="prompt">提交提示词</label>
      <p id="prompt-note" class="hint">留空后使用桥接内置模板。</p>
      <textarea id="prompt" aria-describedby="prompt-note" spellcheck="false" rows="11" disabled></textarea>
      <div class="prompt-actions">
        <button id="save-prompt" type="button" disabled>保存提示词</button>
      </div>
    </section>

    <footer>
      <p id="status" role="status" aria-live="polite"></p>
      <p id="location" class="hint" hidden>数据库 <code id="database"></code></p>
    </footer>
  </main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

module.exports = { activate };
