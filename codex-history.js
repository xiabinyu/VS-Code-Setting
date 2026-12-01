const vscode = require('vscode');
const { createReadStream } = require('node:fs');
const { readdir, readFile, stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const { basename, dirname, extname, join } = require('node:path');

const scheme = 'ime-codex-session';

function parseRecord(line) {
  try {
    return JSON.parse(line.replace(/^\uFEFF/, ''));
  } catch {
    // A session can end with an incomplete record while it is being saved.
    return undefined;
  }
}

async function* readRecords(file, token) {
  const stream = createReadStream(file, { encoding: 'utf8' });
  let rest = '';
  for await (const chunk of stream) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const line of lines) {
      if (token?.isCancellationRequested) return;
      const record = parseRecord(line);
      if (record) yield record;
    }
  }
  const finalRecord = parseRecord(rest);
  if (finalRecord && !token?.isCancellationRequested) yield finalRecord;
}

async function readDirectory(directory) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function listSessions(directory, source, token) {
  if (token.isCancellationRequested) return [];
  const entries = await readDirectory(directory);
  const files = [];
  for (const entry of entries) {
    if (token.isCancellationRequested) break;
    const path = join(directory, entry.name);
    if (entry.isDirectory() && source === 'Codex') {
      files.push(...await listSessions(path, source, token));
      continue;
    }
    const extension = extname(entry.name);
    if (entry.isFile() && (extension === '.jsonl' || (source === 'Copilot' && extension === '.json'))) {
      const info = await stat(path).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (info) files.push({ path, source, modified: info.mtimeMs });
    }
  }
  return files;
}

async function listCopilotSessions(context, token) {
  // globalStorageUri is under User/globalStorage or User/profiles/<id>/globalStorage.
  const profile = dirname(dirname(context.globalStorageUri.fsPath));
  const user = basename(dirname(profile)) === 'profiles' ? dirname(dirname(profile)) : profile;
  const workspaceStorage = join(user, 'workspaceStorage');
  const directories = [join(user, 'globalStorage', 'emptyWindowChatSessions')];

  for (const entry of await readDirectory(workspaceStorage)) {
    if (entry.isDirectory()) directories.push(join(workspaceStorage, entry.name, 'chatSessions'));
  }

  const groups = await Promise.all(directories.map((dir) => listSessions(dir, 'Copilot', token)));
  return groups.flat();
}

function normalizeText(text) {
  return text.replace(/\r\n?/g, '\n');
}

async function readCodexSession(file, token) {
  const messages = [];
  const legacyMessages = [];
  const roles = new Set();
  let id;
  let order = 0;
  for await (const { type, payload } of readRecords(file, token)) {
    if (type === 'session_meta') {
      id = payload?.id;
    } else if (type === 'response_item' && payload?.type === 'message') {
      const { role, content } = payload;
      if (role !== 'user' && role !== 'assistant') continue;
      const text = Array.isArray(content)
        ? content.filter((part) => typeof part?.text === 'string').map((part) => part.text).join('\n')
        : '';
      if (!text) continue;
      roles.add(role);
      messages.push({ role, text: normalizeText(text), order: order++ });
    } else if (type === 'event_msg' && typeof payload?.message === 'string') {
      if (payload.type === 'user_message' || payload.type === 'agent_message') {
        const role = payload.type === 'user_message' ? 'user' : 'assistant';
        legacyMessages.push({ role, text: normalizeText(payload.message), order: order++ });
      }
    }
  }
  for (const message of legacyMessages) {
    if (!roles.has(message.role)) messages.push(message);
  }
  if (legacyMessages.length) messages.sort((a, b) => a.order - b.order);
  return { id, messages };
}

function applyCopilotChange(session, { kind, k: keys, v: value, i: index }) {
  // Only replay properties used by the transcript. VS Code logs array additions and replacements separately.
  if (!Array.isArray(keys) || !['requests', 'customTitle'].includes(keys[0])) return;
  if (keys.some((key) => typeof key !== 'string' && !Number.isInteger(key))) return;

  let parent = session;
  for (const key of keys.slice(0, -1)) {
    if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) return;
    parent = parent[key];
  }
  const key = keys[keys.length - 1];
  if (!parent || typeof parent !== 'object' || key === '__proto__') return;

  if (kind === 1) {
    parent[key] = value;
  } else if (kind === 2 && Object.hasOwn(parent, key)) {
    const array = parent[key];
    if (!Array.isArray(array) || (value !== undefined && !Array.isArray(value))) return;
    if (Number.isInteger(index) && index >= 0 && index < array.length) array.length = index;
    for (const item of value ?? []) array.push(item);
  } else if (kind === 3) {
    delete parent[key];
  }
}

function copilotReplyPart(part) {
  if (typeof part === 'string') return part;
  if (part?.kind === 'markdownContent') {
    return typeof part.content === 'string' ? part.content : part.content?.value;
  }
  // Serialized MarkdownString has a value and no kind.
  if (!part?.kind && typeof part?.value === 'string') return part.value;
}

async function readCopilotSession(file, token) {
  let session;
  if (extname(file) === '.json') {
    const content = await readFile(file, 'utf8');
    session = JSON.parse(content.replace(/^\uFEFF/, ''));
  } else {
    for await (const record of readRecords(file, token)) {
      if (record.kind === 0) session = record.v;
      else if (session) applyCopilotChange(session, record);
    }
  }
  if (token?.isCancellationRequested) return { messages: [] };
  if (!Array.isArray(session?.requests)) throw new SyntaxError('Invalid Copilot session');

  const messages = [];
  for (const request of session.requests) {
    if (!request || request.isHidden || request.hiddenFromTranscript) continue;
    const extension = request.agent?.extensionId;
    const extensionId = typeof extension === 'string' ? extension : extension?.value;
    if (extensionId && !/^github\.copilot(?:-chat)?$/i.test(extensionId)) continue;

    const prompt = typeof request.message === 'string' ? request.message : request.message?.text;
    if (typeof prompt === 'string' && prompt.trim() && !request.requestHiddenFromTranscript) {
      messages.push({ role: 'user', text: normalizeText(prompt) });
    }

    const parts = Array.isArray(request.response) ? request.response : [request.response];
    const reply = parts.map(copilotReplyPart).filter((part) => typeof part === 'string' && part).join('\n');
    if (reply.trim()) messages.push({ role: 'assistant', text: normalizeText(reply) });
  }
  const title = session.customTitle ?? session.title;
  return { id: session.sessionId, title: typeof title === 'string' ? title.trim() : undefined, messages };
}

function readSession(file, token) {
  return file.source === 'Copilot' ? readCopilotSession(file.path, token) : readCodexSession(file.path, token);
}

function messagePrefix(role, source) {
  return role === 'user' ? '你\n' : source + '\n';
}

function snippet(text, start = 0, end = 90) {
  return (start > 0 ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim()
    + (end < text.length ? '…' : '');
}

async function readTitles(home, token) {
  const titles = new Map();
  try {
    for await (const { id, thread_name: title } of readRecords(join(home, 'session_index.jsonl'), token)) {
      if (typeof title === 'string' && title.trim()) titles.set(id, title.trim());
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
  }
  return titles;
}

async function findSessions(context, home, pattern, token) {
  const [current, archived, copilot, titles] = await Promise.all([
    listSessions(join(home, 'sessions'), 'Codex', token),
    listSessions(join(home, 'archived_sessions'), 'Codex', token),
    listCopilotSessions(context, token),
    readTitles(home, token),
  ]);
  const files = [...current, ...archived, ...copilot].sort((a, b) => b.modified - a.modified);
  const copilotIds = new Set();
  const items = [];
  let skipped = 0;
  for (const file of files) {
    if (token.isCancellationRequested) break;
    let session;
    try {
      session = await readSession(file, token);
    } catch (error) {
      if (!(error instanceof SyntaxError) && !['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      skipped++;
      continue;
    }
    if (file.source === 'Copilot' && session.id) {
      if (copilotIds.has(session.id)) continue;
      copilotIds.add(session.id);
    }
    let offset = 0;
    let count = 0;
    let firstMatch;
    for (const { role, text } of session.messages) {
      const prefix = messagePrefix(role, file.source);
      const match = pattern.exec(text);
      if (match) {
        count++;
        firstMatch ??= {
          start: offset + prefix.length + match.index,
          length: match[0].length,
          preview: snippet(text, Math.max(0, match.index - 30), match.index + match[0].length + 55),
        };
      }
      offset += prefix.length + text.length + 2;
    }
    if (firstMatch) {
      const firstMessage = session.messages.find(({ role }) => role === 'user');
      const savedTitle = file.source === 'Codex' ? titles.get(session.id) : session.title;
      const title = savedTitle || (firstMessage && snippet(firstMessage.text)) || basename(file.path);
      items.push({
        label: title,
        description: file.source + ' · ' + new Date(file.modified).toLocaleString() + ' · ' + count + ' 条匹配消息',
        detail: firstMatch.preview,
        file,
        ...firstMatch,
      });
    }
  }
  return { items, skipped };
}

async function searchHistory(context) {
  const value = await vscode.window.showInputBox({ prompt: '输入要在 Codex 和 Copilot 历史对话中搜索的关键词' });
  const query = value?.trim();
  if (!query) return;

  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  const home = process.env.CODEX_HOME || join(homedir(), '.codex');
  const result = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: '正在搜索 Codex 和 Copilot 历史对话',
    cancellable: true,
  }, async (_progress, token) => {
    const matches = await findSessions(context, home, pattern, token);
    return token.isCancellationRequested ? undefined : matches;
  });
  if (!result) return;
  if (result.skipped) {
    vscode.window.showWarningMessage('有 ' + result.skipped + ' 个会话文件无法读取。');
  }
  if (!result.items.length) {
    vscode.window.showInformationMessage('未在本地 Codex 或 Copilot 历史对话中找到匹配。');
    return;
  }

  const picked = await vscode.window.showQuickPick(result.items, {
    placeHolder: '选择一个会话，查看命中的消息',
    matchOnDetail: true,
  });
  if (!picked) return;

  const uri = vscode.Uri.from({
    scheme,
    path: '/' + picked.file.source + '/' + basename(picked.file.path, extname(picked.file.path)) + '.txt',
    query: picked.file.path,
    fragment: String(picked.file.modified),
  });
  const document = await vscode.workspace.openTextDocument(uri);
  const selection = new vscode.Range(document.positionAt(picked.start), document.positionAt(picked.start + picked.length));
  await vscode.window.showTextDocument(document, { selection });
}

function registerCodexHistory(context) {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(scheme, {
      async provideTextDocumentContent(uri, token) {
        const source = uri.path.startsWith('/Copilot/') ? 'Copilot' : 'Codex';
        const { messages } = await readSession({ path: uri.query, source }, token);
        return messages.map(({ role, text }) => messagePrefix(role, source) + text).join('\n\n');
      },
    }),
    vscode.commands.registerCommand('imePaneSwitch.searchCodexHistory', async () => {
      try {
        await searchHistory(context);
      } catch (error) {
        vscode.window.showErrorMessage('无法搜索或打开历史对话。' + error.message);
      }
    }),
  );
}

module.exports = { registerCodexHistory };
