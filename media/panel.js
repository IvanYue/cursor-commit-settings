(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const reload = document.getElementById('reload');
  const backup = document.getElementById('backup');
  const restore = document.getElementById('restore');
  const backupNote = document.getElementById('backup-note');
  const model = document.getElementById('model');
  const modelNote = document.getElementById('model-note');
  const saveModel = document.getElementById('save-model');
  const prompt = document.getElementById('prompt');
  const promptNote = document.getElementById('prompt-note');
  const savePrompt = document.getElementById('save-prompt');
  const status = document.getElementById('status');
  const modeNote = document.getElementById('mode-note');
  const location = document.getElementById('location');
  const database = document.getElementById('database');

  let settings;
  let savedEditorText = '';
  let pending;

  function announce(text, tone = '') {
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function modelChanged() {
    return Boolean(settings && model.value && model.value !== settings.modelId);
  }

  function promptChanged() {
    return Boolean(settings && prompt.value !== savedEditorText);
  }

  function updateControls() {
    reload.disabled = Boolean(pending);
    backup.disabled = Boolean(pending) || !(settings?.modelId || settings?.prompt);
    restore.disabled = Boolean(pending) || !settings?.backup;
    model.disabled = Boolean(pending || !settings?.models.length);
    prompt.disabled = !settings;
    prompt.readOnly = Boolean(pending);
    saveModel.disabled = Boolean(pending) || !modelChanged();
    savePrompt.disabled = Boolean(pending) || !promptChanged();
  }

  function showBackup(snapshot) {
    settings.backup = snapshot;
    if (!snapshot) {
      backupNote.textContent = '保存模型或提示词时自动备份。';
      return;
    }
    const date = new Date(snapshot.savedAt).toLocaleString('zh-CN', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
    backupNote.textContent = snapshot.route ? `上次备份 ${date} · ${snapshot.route}` : `上次备份 ${date}`;
  }

  function showCurrentModel() {
    if (settings.modelId && !settings.models.some(item => item.id === settings.modelId)) {
      modelNote.textContent = `已保存的模型 ${settings.modelId} 已失效。请选择一个可用模型。`;
    } else if (!settings.models.length) {
      modelNote.textContent = '模型目录为空。请在 Magpie 连接模型后重新读取。';
    } else if (!settings.modelId) {
      modelNote.textContent = '当前未指定提交模型。';
    } else {
      modelNote.textContent = '';
    }
    modelNote.hidden = !modelNote.textContent;
  }

  function showSettings(next) {
    settings = next;
    showBackup(settings.backup);
    const placeholder = new Option('选择一个可用模型', '');
    placeholder.disabled = true;
    model.replaceChildren(placeholder);
    for (const item of settings.models) {
      const name = item.name === item.route ? item.route : `${item.name} · ${item.route}`;
      model.add(new Option(name, item.id));
    }
    model.value = settings.models.some(item => item.id === settings.modelId) ? settings.modelId : '';
    showCurrentModel();

    prompt.value = settings.prompt;
    savedEditorText = prompt.value;
    promptNote.textContent = settings.locale === 'en-US'
      ? '留空后使用桥接内置的英文模板。'
      : '留空后使用桥接内置的中文模板。';
  }

  function send(message, activity) {
    if (pending) return;
    pending = message;
    updateControls();
    announce(activity);
    vscode.postMessage(message);
  }

  reload.addEventListener('click', () => {
    send({ type: 'load', dirty: modelChanged() || promptChanged() }, '正在读取提交设置…');
  });
  backup.addEventListener('click', () => {
    send({ type: 'backup' }, '正在备份已保存设置…');
  });
  restore.addEventListener('click', () => {
    send({ type: 'restore', dirty: modelChanged() || promptChanged() }, '正在恢复上次设置…');
  });
  model.addEventListener('change', updateControls);
  prompt.addEventListener('input', updateControls);
  saveModel.addEventListener('click', () => {
    if (modelChanged()) {
      send({
        type: 'save',
        field: 'modelId',
        value: model.value,
        previousValue: settings.modelId,
      }, '正在保存模型…');
    }
  });
  savePrompt.addEventListener('click', () => {
    if (promptChanged()) {
      send({
        type: 'save',
        field: 'prompt',
        value: prompt.value,
        previousValue: settings.prompt,
      }, '正在保存提示词…');
    }
  });

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'loaded' || data.type === 'restored') {
      showSettings(data.settings);
      modeNote.hidden = !data.inMemory;
      database.textContent = data.file;
      location.hidden = false;
      if (data.type === 'loaded') {
        announce('已读取提交设置。');
      } else if (data.restoredModel) {
        announce('已恢复提交模型与提示词。');
      } else {
        announce('已恢复提交提示词。备份中的模型路由当前不可用，请选择可用模型。', 'warning');
      }
    } else if (data.type === 'backedUp') {
      showBackup(data.backup);
      announce('已备份当前提交设置。');
    } else if (data.type === 'saved' && pending?.type === 'save') {
      const { field, value } = pending;
      settings[field] = value;
      showBackup(data.backup);
      modeNote.hidden = !data.inMemory;
      if (field === 'modelId') {
        showCurrentModel();
        announce('提交模型已保存。');
      } else {
        savedEditorText = prompt.value;
        announce('提交提示词已保存。');
      }
    } else if (data.type === 'error') {
      announce(data.message, 'error');
    } else if (data.type === 'cancelled') {
      announce(data.message || '已保留未保存的更改。');
    }
    pending = undefined;
    updateControls();
  });

  send({ type: 'load' }, '正在读取提交设置…');
})();
