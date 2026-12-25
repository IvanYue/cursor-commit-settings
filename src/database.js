'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const defaultSettings = "json_object('model_id', '', 'prompt', '', 'prompt_locale', 'zh-CN')";
const hasSettings = `COALESCE(json_extract(current.value_json, '$.model_id'), '') <> ''
  OR COALESCE(json_extract(current.value_json, '$.prompt'), '') <> ''`;
const nextBackupTime = 'max(excluded.saved_at_ms, commit_backups.saved_at_ms + 1)';
const snapshotFields = `model_id = excluded.model_id, model_route = excluded.model_route,
  prompt = excluded.prompt, prompt_locale = excluded.prompt_locale, saved_at_ms = ${nextBackupTime}`;
const currentSettings = `(
  SELECT COALESCE((
    SELECT value_json FROM main.service_settings WHERE setting_key = 'commit_settings'
  ), ${defaultSettings}) AS value_json
) AS current`;

function sqliteError(error, stderr) {
  if (error.code === 'ENOENT') return new Error('找不到 macOS 自带的 /usr/bin/sqlite3。');
  if (error.killed) return new Error('读取或写入桥接数据库超时，请稍后重试。');
  if (/database is (locked|busy)/i.test(stderr)) return new Error('桥接数据库正在使用，请稍后重试。');
  if (/unable to open database file/i.test(stderr)) return new Error('无法打开桥接数据库，请确认 Magpie Cursor Bridge 已初始化。');
  if (/no such (table|column)/i.test(stderr)) return new Error('此数据库缺少桥接配置表或字段，请检查桥接版本。');
  if (/malformed json/i.test(stderr)) return new Error('当前提交设置的 JSON 格式有误。');
  if (/readonly database/i.test(stderr)) return new Error('桥接数据库为只读，无法保存提交设置。');
  return new Error('无法读写桥接数据库，请检查数据库权限和完整性。');
}

function databaseUri(filename, mode) {
  const url = pathToFileURL(filename);
  url.searchParams.set('mode', mode);
  return url.href;
}

function query(databasePath, sql, writable = false) {
  return new Promise((resolve, reject) => {
    const args = ['-batch', '-bail', '-init', '/dev/null', '-json', databaseUri(databasePath, writable ? 'rw' : 'ro')];
    const options = { encoding: 'utf8', timeout: 12000, maxBuffer: 8 * 1024 * 1024 };
    const child = execFile('/usr/bin/sqlite3', args, options, (error, stdout, stderr) => {
      if (error) {
        reject(sqliteError(error, stderr));
        return;
      }
      try {
        resolve(JSON.parse(stdout)[0]);
      } catch {
        reject(new Error('无法读取桥接数据库的查询结果。'));
      }
    });
    // SQLite 无法打开数据库时可能先退出，错误由 execFile 回调处理。
    child.stdin.on('error', () => {});
    child.stdin.end(`.timeout 3000\nPRAGMA trusted_schema = OFF;\n${sql}\n`);
  });
}

// 将用户输入编码为 SQL 文本值。换行、引号和 SQLite 点命令都只进入字段。
function textValue(value) {
  return `CAST(X'${Buffer.from(value, 'utf8').toString('hex')}' AS TEXT)`;
}

function attachBackup(file, mode = 'rw') {
  return `ATTACH DATABASE ${textValue(databaseUri(file, mode))} AS backup;`;
}

async function openBackup(file) {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const handle = await fs.open(file, 'a', 0o600);
    await handle.close();
  } catch {
    throw new Error('无法打开本地备份，请检查备份目录的权限。');
  }
  return `
    ${attachBackup(file)}
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS backup.commit_backups (
      database_path TEXT PRIMARY KEY,
      model_id TEXT NOT NULL,
      model_route TEXT NOT NULL,
      prompt TEXT NOT NULL,
      prompt_locale TEXT NOT NULL,
      saved_at_ms INTEGER NOT NULL
    );
  `;
}

function backupValue(databasePath, value) {
  return `(
    SELECT ${value}
    FROM backup.commit_backups WHERE database_path = ${textValue(path.resolve(databasePath))}
  )`;
}

function backupInfo(databasePath) {
  return `${backupValue(databasePath, "json_object('route', model_route, 'modelId', model_id, 'savedAt', saved_at_ms)")} AS backup_info`;
}

function settingsMatch(previous) {
  return `COALESCE(json_extract(current.value_json, '$.model_id'), '') = ${textValue(previous.modelId)}
    AND COALESCE(json_extract(current.value_json, '$.prompt'), '') = ${textValue(previous.prompt)}
    AND COALESCE(json_extract(current.value_json, '$.prompt_locale'), 'zh-CN') = ${textValue(previous.locale)}`;
}

function snapshot(databasePath, conflict, condition = '1') {
  return `
    INSERT INTO backup.commit_backups (database_path, model_id, model_route, prompt, prompt_locale, saved_at_ms)
    SELECT ${textValue(path.resolve(databasePath))},
           COALESCE(json_extract(current.value_json, '$.model_id'), ''),
           COALESCE(models.model_id, ''),
           COALESCE(json_extract(current.value_json, '$.prompt'), ''),
           COALESCE(json_extract(current.value_json, '$.prompt_locale'), 'zh-CN'),
           ${Date.now()}
    FROM ${currentSettings}
    LEFT JOIN main.model_configs AS models
      ON models.model_hash = json_extract(current.value_json, '$.model_id')
    WHERE json_type(current.value_json) = 'object' AND (${condition})
    ON CONFLICT(database_path) ${conflict};
  `;
}

function settingUpsert(value, condition, join = '') {
  return `
    INSERT INTO main.service_settings (setting_key, value_json, updated_at_ms)
    SELECT 'commit_settings', ${value}, ${Date.now()}
    FROM ${currentSettings} ${join}
    WHERE json_type(current.value_json) = 'object' AND (${condition})
    ON CONFLICT(setting_key) DO UPDATE
    SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms;
  `;
}

function parseBackup(row) {
  return row.backup_info ? JSON.parse(row.backup_info) : null;
}

async function loadSettings(databasePath, backupPath) {
  const read = `
    SELECT
      COALESCE((
        SELECT value_json FROM main.service_settings WHERE setting_key = 'commit_settings'
      ), '{}') AS settings,
      (SELECT json_group_array(json_object(
        'id', model_hash, 'name', display_name, 'route', model_id
      )) FROM (
        SELECT model_hash, display_name, model_id FROM main.model_configs
        ORDER BY sort_order, display_name, model_id, model_hash
      )) AS models${backupPath ? `, ${backupInfo(databasePath)}` : ''};
  `;
  // 初次打开时备份现有设置。之后读取数据库不会用重置后的值覆盖备份。
  const sql = backupPath
    ? `${await openBackup(backupPath)} ${snapshot(databasePath, 'DO NOTHING', hasSettings)} ${read} COMMIT;`
    : read;
  const row = await query(databasePath, sql);
  try {
    const stored = JSON.parse(row.settings);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new TypeError();
    const modelId = stored.model_id ?? '';
    const prompt = stored.prompt ?? '';
    const locale = stored.prompt_locale ?? 'zh-CN';
    const models = JSON.parse(row.models);
    if ([modelId, prompt, locale].some(value => typeof value !== 'string') || !Array.isArray(models)) {
      throw new TypeError();
    }
    return { modelId, prompt, locale, models, ...(backupPath ? { backup: parseBackup(row) } : {}) };
  } catch {
    throw new Error('提交设置或模型目录的格式有误。');
  }
}

async function saveSetting(databasePath, field, value, previousValue, backupPath) {
  if (field !== 'modelId' && field !== 'prompt') throw new Error('未知的提交设置字段。');
  if (typeof value !== 'string' || typeof previousValue !== 'string') {
    throw new Error('提交设置的值必须为文本。');
  }
  const jsonPath = field === 'modelId' ? '$.model_id' : '$.prompt';
  const newValue = textValue(value);
  const modelAvailable = field === 'modelId'
    ? `EXISTS (SELECT 1 FROM main.model_configs WHERE model_hash = ${newValue} AND length(model_hash) > 0)`
    : '1';
  const settings = settingUpsert(
    `json_set(current.value_json, '${jsonPath}', ${newValue})`,
    `COALESCE(json_extract(current.value_json, '${jsonPath}'), '') = ${textValue(previousValue)}
      AND ${modelAvailable}`,
  );
  const cacheFields = field === 'modelId'
    ? 'model_id = excluded.model_id, model_route = excluded.model_route'
    : 'prompt = excluded.prompt, prompt_locale = excluded.prompt_locale';
  const saveBackup = snapshot(
    databasePath,
    `DO UPDATE SET ${cacheFields}, saved_at_ms = ${nextBackupTime}`,
    '(SELECT updated FROM setting_change) = 1',
  );
  // 校验原值与模型后写入，同一次保存只替换备份中的对应字段。
  const result = await query(databasePath, `
    ${backupPath ? await openBackup(backupPath) : 'BEGIN IMMEDIATE;'}
    ${settings}
    ${backupPath ? `
      CREATE TEMP TABLE setting_change AS SELECT changes() AS updated;
      ${saveBackup}
      SELECT updated, ${modelAvailable} AS modelAvailable, ${backupInfo(databasePath)} FROM setting_change;
    ` : `SELECT changes() AS updated, ${modelAvailable} AS modelAvailable;`}
    COMMIT;
  `, true);
  if (!result.modelAvailable) throw new Error('所选模型已不在桥接目录中，请刷新后重新选择。');
  if (result.updated !== 1) throw new Error('这个字段已被其他窗口修改，请刷新后再保存。');
  if (backupPath) return parseBackup(result);
}

async function backupSettings(databasePath, backupPath, previous) {
  const backupTime = previous.backup?.savedAt;
  const expectedTime = Number.isSafeInteger(backupTime) ? backupTime : 'NULL';
  const result = await query(databasePath, `
    ${await openBackup(backupPath)}
    ${snapshot(databasePath, `DO UPDATE SET ${snapshotFields}`, `
      (${hasSettings}) AND (${settingsMatch(previous)})
      AND ${backupValue(databasePath, 'saved_at_ms')} IS ${expectedTime}
    `)}
    SELECT changes() AS saved, ${backupInfo(databasePath)};
    COMMIT;
  `);
  if (result.saved !== 1) throw new Error('当前设置或本地备份已变更，请重新读取后再备份。');
  return parseBackup(result);
}

async function restoreSettings(databasePath, backupPath, previous) {
  const backupTime = previous.backup?.savedAt;
  if (!Number.isSafeInteger(backupTime)) throw new Error('当前桥接数据库还没有本地备份。');
  // 模型哈希随引擎重建可能变化。优先使用原记录，再按精确且唯一的路由查找。
  const result = await query(databasePath, `
    ${attachBackup(backupPath, 'ro')}
    BEGIN IMMEDIATE;
    CREATE TEMP TABLE restore_selection AS
    SELECT saved.prompt, saved.prompt_locale,
           CASE
             WHEN saved.model_id = '' THEN ''
             WHEN EXISTS (
               SELECT 1 FROM main.model_configs
               WHERE model_hash = saved.model_id AND (saved.model_route = '' OR model_id = saved.model_route)
             ) THEN saved.model_id
             WHEN saved.model_route <> '' THEN (
               SELECT CASE WHEN count(*) = 1 THEN max(model_hash) END
               FROM main.model_configs WHERE model_id = saved.model_route
             )
           END AS resolved_id
    FROM backup.commit_backups AS saved
    WHERE database_path = ${textValue(path.resolve(databasePath))} AND saved_at_ms = ${backupTime};
    ${settingUpsert(`
      json_set(current.value_json, '$.model_id',
        COALESCE(selected.resolved_id, json_extract(current.value_json, '$.model_id'), ''),
        '$.prompt', selected.prompt, '$.prompt_locale', selected.prompt_locale)
    `, settingsMatch(previous), 'CROSS JOIN restore_selection AS selected')}
    SELECT changes() AS restored, EXISTS(SELECT 1 FROM restore_selection) AS found,
      EXISTS(SELECT 1 FROM restore_selection WHERE resolved_id IS NOT NULL) AS modelAvailable;
    COMMIT;
  `, true);
  if (!result.found) throw new Error('本地备份已变更，请重新读取后恢复。');
  if (result.restored !== 1) throw new Error('提交设置已被其他窗口修改，请重新读取后恢复。');
  return { restoredModel: Boolean(result.modelAvailable) };
}

module.exports = { loadSettings, saveSetting, backupSettings, restoreSettings };
