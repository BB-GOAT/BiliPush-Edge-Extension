import {
  KINDS, KIND_LABELS, LIVE_ORIGIN, LIVE_PERMISSION, ISSUE_LIMITS, CheckError, normalizeSettings,
  videoFromItem, dynamicFromItem, dynamicFeedId, liveFromResponse, itemUrl, scanFeed, matches,
  numericId, followingFromItem
} from './core.js';
import { describeIssue, readLogHistory, recordIssue, recordLog, updateLogHistory } from './diagnostics.js';

const ALARM = 'check-videos';
const QUICK_ALARM = 'check-feed-updates';
const QUICK_INTERVAL = 30000;
// 使用扩展根目录下的完整地址，避免通知图标随后台脚本目录解析。
const NOTIFICATION_ICON = chrome.runtime.getURL('assets/icon.png');
const API = 'https://api.bilibili.com';
const emptyState = () => ({
  account: '', seen: [], baseline: false, dynamicSeen: [], dynamicBaseline: false,
  liveRooms: null, sources: {}, globalIssues: {}, diagnosticScope: null, pending: [], history: [], failures: 0
});
const enabledKinds = settings => KINDS.filter(kind => settings.rules[kind].mode !== 'off');
const isPost = kind => kind !== 'live';
const lane = kind => isPost(kind) ? 'content' : 'live';
const postReady = (state, kind) => kind === 'video' ? state.baseline : state.dynamicBaseline;
const quickType = settings => settings.rules.dynamic.mode !== 'off' ? 'all' : 'video';
const feed = (type, offset = '') => api(`/x/polymer/web-dynamic/v1/feed/all?type=${type}&timezone_offset=-480`
  + (offset ? `&offset=${encodeURIComponent(offset)}` : ''));
const sourceErrors = (state, kinds) => kinds.filter(kind => state.sources[kind]?.error)
  .map(kind => `${KIND_LABELS[kind]}：${state.sources[kind].error}`).join('；');
let queue = Promise.resolve();
function serial(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}
async function read() {
  const stored = await chrome.storage.local.get(['settings', 'state']);
  return { settings: normalizeSettings(stored.settings), state: { ...emptyState(), ...stored.state } };
}
async function status() {
  const current = await read();
  return { ...current, diagnostics: await readLogHistory(current.settings.issueLimit, current.state.diagnosticScope) };
}
function requestFailure(signal, error) {
  return signal.aborted || error?.name === 'TimeoutError'
    ? new CheckError('timeout', '请求超时。')
    : new CheckError('network', '网络请求失败，请检查网络连接。');
}
async function api(path, origin = API) {
  const signal = AbortSignal.timeout(20000);
  let response;
  try {
    // Cookie 由浏览器自动附带；不读取、复制或保存登录凭据。
    response = await fetch(origin + path, {
      credentials: 'include', cache: 'no-store', signal
    });
  } catch (error) {
    throw requestFailure(signal, error);
  }
  if (!response.ok) {
    const code = `HTTP ${response.status}`;
    if (response.status === 429) throw new CheckError('rate-limit', `B 站限制了请求（${code}）。`, code);
    if (response.status === 412) throw new CheckError('rejected', `B 站拒绝了请求（${code}）。`, code);
    throw new CheckError('http', `B 站请求失败（${code}）。`, code);
  }
  let body;
  try { body = await response.json(); }
  catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError' || error instanceof TypeError) {
      throw requestFailure(signal, error);
    }
    throw new CheckError('response', 'B 站返回了无法读取的响应，可打开 B 站网页确认是否需要验证。');
  }
  if (!Number.isSafeInteger(body?.code)) throw new CheckError('response', 'B 站响应缺少有效的状态码。');
  if (body.code !== 0) {
    const code = String(body.code);
    if (body.code === -101) {
      throw new CheckError('login', 'B 站登录已失效，请在当前 Edge 配置文件中重新登录 B 站。', code);
    }
    if (body.code === -412) throw new CheckError('rejected', `B 站拒绝了请求（${code}）。`, code);
    throw new CheckError('api', `B 站接口返回错误（${code}）。`, code);
  }
  return body.data;
}
async function currentAccount() {
  const account = await api('/x/web-interface/nav');
  if (!account?.isLogin || !account.mid) {
    throw new CheckError('login', '请先在当前 Edge 配置文件中登录 B 站。');
  }
  return account;
}
async function followingPage(page, expectedAccount) {
  if (!Number.isSafeInteger(page) || page < 1 || (page > 1 && !expectedAccount)) {
    throw new Error('关注列表页码无效，请重新打开选择面板。');
  }
  const account = numericId((await currentAccount()).mid);
  if (!account) throw new Error('B站未返回有效的登录账号。');
  if (expectedAccount && account !== expectedAccount) return { accountChanged: true };
  const pageSize = 50;
  const data = await api(`/x/relation/followings?vmid=${account}&pn=${page}&ps=${pageSize}&order=desc`);
  if (!Array.isArray(data?.list) || !Number.isSafeInteger(data.total) || data.total < 0) {
    throw new Error('B站未返回有效的关注列表。');
  }
  return { account, total: data.total, people: data.list.map(followingFromItem).filter(Boolean),
    hasMore: page * pageSize < data.total };
}
async function whisperFollowings(expectedAccount) {
  if (!expectedAccount || numericId(expectedAccount) !== expectedAccount) {
    throw new Error('无法确认当前账号，请重新打开选择面板。');
  }
  if (numericId((await currentAccount()).mid) !== expectedAccount) return { accountChanged: true };
  const data = await api('/x/relation/whispers');
  const list = data?.list === null ? [] : data?.list;
  if (!Array.isArray(list)) throw new Error('B站未返回有效的悄悄关注列表。');
  const people = list.map(followingFromItem).filter(Boolean);
  // 旧接口按登录状态返回名单，交付前再确认期间没有切换账号。
  if (people.length && numericId((await currentAccount()).mid) !== expectedAccount) return { accountChanged: true };
  return { people };
}
async function badge(text, color = '#d55435') {
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}
async function setAlarm(name, when) {
  const existing = await chrome.alarms.get(name);
  if (when == null) {
    if (existing) await chrome.alarms.clear(name);
  } else if (existing?.scheduledTime !== when) {
    await chrome.alarms.create(name, { when });
  }
}

async function schedule(settings, state, reset = ['content', 'live']) {
  const kinds = settings.enabled ? enabledKinds(settings) : [];
  const posts = kinds.filter(isPost);
  // 升级前只有一个闹钟。沿用原定时间，执行后再分别安排完整检查和直播。
  const previous = state.plan ?? { content: state.nextCheck, live: state.nextCheck };
  const now = Date.now();
  const next = (name, enabled, minutes) => {
    if (!enabled) return null;
    if (!reset.includes(name) && Number.isFinite(previous[name])) return previous[name];
    return now + Math.min(60, minutes * 2 ** Math.min(state.failures || 0, 6)) * 60000;
  };
  const fullInterval = settings.quickCheck && posts.every(kind => postReady(state, kind))
    ? settings.fullInterval : settings.interval;
  state.plan = {
    content: next('content', posts.length, fullInterval),
    live: next('live', kinds.includes('live'), settings.interval)
  };
  const deadlines = Object.values(state.plan).filter(Number.isFinite);
  state.nextCheck = deadlines.length ? Math.min(...deadlines) : null;
  await setAlarm(ALARM, state.nextCheck);
}

async function scheduleQuick(settings, state, preserve = false) {
  const posts = enabledKinds(settings).filter(isPost);
  const quick = state.quick ??= {};
  const available = settings.enabled && settings.quickCheck && posts.length && !state.failures
    && quick.type === quickType(settings) && quick.cursor && posts.every(kind => postReady(state, kind));
  if (available) {
    const failures = state.globalIssues.quick?.failures ?? 0;
    const delay = Math.min(3600000, QUICK_INTERVAL * 2 ** Math.min(failures, 7));
    quick.next = Math.max(preserve && Number.isFinite(quick.next) ? quick.next : Date.now() + delay,
      ...posts.map(kind => state.sources[kind]?.retryAt ?? 0));
  } else {
    quick.next = null;
  }
  await setAlarm(QUICK_ALARM, quick.next);
}
function notify(item, id, silent, prefix = '') {
  const kind = item.kind ?? 'video';
  const verb = { video: '投稿了新视频', dynamic: '发布了新动态', live: '开播了' }[kind];
  return chrome.notifications.create(id, {
    type: 'basic', iconUrl: NOTIFICATION_ICON, title: `${prefix}${item.author} ${verb}`,
    message: item.title, silent
  });
}

async function liveRooms() {
  if (!await chrome.permissions.contains(LIVE_PERMISSION)) {
    throw new CheckError('permission', '请在设置中允许访问 B站直播接口。');
  }
  return liveFromResponse(await api('/xlive/web-ucenter/v1/xfetter/GetWebList?hit_ab=true', LIVE_ORIGIN));
}
async function flush(state, settings, liveChecked, events, trigger) {
  const sent = {};
  try {
    await flushPending(state, settings, liveChecked, sent);
  } finally {
    for (const [kind, accepted] of Object.entries(sent)) {
      recordLog(events, 'notification', `${KIND_LABELS[kind]}：Edge 已接受 ${accepted.length} 条通知。`, {
        trigger, items: { accepted }
      });
    }
  }
  return Object.keys(sent).length > 0;
}

async function flushPending(state, settings, liveChecked, sent) {
  for (let index = 0; index < state.pending.length;) {
    const item = state.pending[index];
    const kind = item.kind ?? 'video';
    // 设置变更后尚未发送的通知也遵循最新筛选规则。
    if (matches(item, settings, state.account) && itemUrl(kind, item.id)) {
      // 直播列表读取失败时保留待发项，等下一次确认还在播再通知。
      if (kind === 'live' && !liveChecked) {
        index++;
        continue;
      }
      const session = kind === 'live' ? `:${item.session}` : '';
      try {
        await notify(item, `${kind}:${item.id}${session}`, settings.silent);
      } catch {
        throw new CheckError('notification', '无法发送 Windows 通知，请检查 Edge 和 Windows 的通知设置。');
      }
      (sent[kind] ??= []).push(item);
    }
    state.pending.splice(index, 1);
    await chrome.storage.local.set({ state });
  }
}

async function scanKind(kind, settings, state, firstPage) {
  if (kind === 'live') {
    const rooms = await liveRooms();
    const previous = new Set(state.liveRooms ?? []);
    const ready = state.liveRooms !== null;
    const fresh = ready ? rooms.filter(room => !previous.has(room.id)) : [];
    return { records: fresh, fresh, ready, liveRooms: rooms.map(room => room.id) };
  }
  const video = kind === 'video';
  const ready = postReady(state, kind);
  const seen = video ? state.seen : state.dynamicSeen;
  let cursor;
  const scan = await scanFeed(async offset => {
    const data = await (!offset && firstPage ? firstPage : feed(video ? 'video' : 'all', offset));
    if (!offset) cursor = numericId(data?.update_baseline);
    return data;
  }, ready ? seen : [], settings.maxPages,
    video ? videoFromItem : dynamicFromItem, video ? undefined : dynamicFeedId);
  const known = new Set(seen);
  return { ready, records: scan.items.filter(item => !known.has(item.id)), fresh: ready ? scan.fresh : [],
    seen: [...new Set([...scan.seen, ...seen])].slice(0, 3000), gap: scan.gap, pages: scan.pages, cursor };
}

function recordScan(kind, result, state, settings) {
  if (kind === 'video') {
    state.baseline = true;
    state.seen = result.seen;
  } else if (kind === 'dynamic') {
    state.dynamicBaseline = true;
    state.dynamicSeen = result.seen;
  } else {
    state.liveRooms = result.liveRooms;
    const active = new Set(result.liveRooms);
    state.pending = state.pending.filter(item => item.kind !== 'live' || active.has(item.id));
  }
  const detected = Date.now();
  const queued = [];
  const filtered = [];
  for (const item of result.fresh) {
    (matches(item, settings, state.account) ? queued : filtered).push(item);
  }
  state.pending.push(...queued.sort((a, b) => (a.published ?? 0) - (b.published ?? 0))
    .map(item => kind === 'live' ? { ...item, session: crypto.randomUUID() } : item));
  const records = result.records.map(item => ({ ...item, detected }));
  const note = !result.ready ? '已建立基线' : `${queued.length} 条新提醒${result.gap ? '，页数不足，可能遗漏更早更新' : ''}`;
  return { records, note, filtered, queued };
}

function setGlobalIssue(state, events, source, issue, trigger) {
  const previous = state.globalIssues[source];
  const at = Date.now();
  recordIssue(events, source, issue, previous, at, { trigger });
  if (issue) state.globalIssues[source] = { ...issue, at, failures: (previous?.failures ?? 0) + 1 };
  else delete state.globalIssues[source];
}

async function check(trigger, scheduledTime, context) {
  const manual = trigger === 'manual';
  const { settings, state: saved, events = [] } = context ?? await read();
  let state = saved;
  if (!settings.enabled && !manual) return;
  const kinds = enabledKinds(settings);
  if (!kinds.length) return;
  const startedAt = Date.now();
  const timed = trigger === 'alarm' || trigger === 'startup';
  if (timed && (state.nextCheck == null || scheduledTime < state.nextCheck)) return;
  const deadline = Math.max(startedAt, scheduledTime ?? 0);
  const targets = kinds.filter(kind => trigger === 'quick' ? isPost(kind)
    : !timed || (state.plan[lane(kind)] ?? Infinity) <= deadline);
  if (!targets.length) return;
  const checkedLanes = [...new Set(targets.map(lane))];
  state.lastAttempt = startedAt;
  state.lastTrigger = trigger;
  let refreshedCursor = false;
  let phase = 'account';
  try {
    const account = await currentAccount();
    const mid = String(account.mid);
    if (state.account !== mid) {
      const resetHistory = Boolean(state.account);
      if (resetHistory) {
        events.length = 0;
        recordLog(events, 'account', '确认切换了 B 站账号，开始为当前账号重新建立基线。', { trigger });
      }
      const globalIssues = resetHistory ? {} : state.globalIssues;
      // 用随机标记隔离会话历史，换号时即使会话存储写入失败，也不会显示上一账号的异常。
      const diagnosticScope = resetHistory ? crypto.randomUUID() : state.diagnosticScope;
      state = { ...emptyState(), account: mid, lastAttempt: state.lastAttempt, lastTrigger: trigger,
        globalIssues, diagnosticScope, plan: state.plan };
    }
    state.accountName = String(account.uname ?? mid);
    setGlobalIssue(state, events, 'account', null, trigger);
    phase = 'check';
    // 各来源并行读取、分别记录错误，直播或动态接口失败不阻塞投稿检查。
    const due = targets.filter(kind => manual || !(state.sources[kind]?.retryAt > Date.now()));
    for (const kind of targets.filter(kind => !due.includes(kind))) {
      recordLog(events, kind, '仍在等待重试，本轮跳过。', {
        level: 'warning', retryAt: state.sources[kind].retryAt, trigger
      });
    }
    const type = quickType(settings);
    const anchor = type === 'all' ? 'dynamic' : 'video';
    const dynamicFirst = settings.quickCheck && due.includes('dynamic') && due.includes('video') ? feed('all') : null;
    const scans = await Promise.allSettled(due.map(async kind => {
      // 先取得全部动态的基线，再读投稿，避免基线跨过投稿请求取不到的新内容。
      if (kind === 'video' && dynamicFirst) await dynamicFirst.catch(() => {});
      return scanKind(kind, settings, state, kind === 'dynamic' ? dynamicFirst : null);
    }));
    if (settings.quickCheck && due.includes(anchor) && kinds.filter(isPost).every(kind =>
      scans[due.indexOf(kind)]?.status === 'fulfilled')) {
      const cursor = scans[due.indexOf(anchor)].value.cursor;
      state.quick = { ...state.quick, type, cursor };
      refreshedCursor = true;
      if (!cursor) {
        recordLog(events, 'quick', 'B 站未返回可用的快速检查基线，等待下次完整检查。', { level: 'warning', trigger });
      }
    }
    const records = [];
    let liveChecked = false;
    for (const [index, kind] of due.entries()) {
      const scan = scans[index];
      const previous = state.sources[kind];
      const checkedAt = Date.now();
      if (scan.status === 'rejected') {
        const failures = (previous?.failures ?? 0) + 1;
        const delay = Math.min(60, settings.interval * 2 ** Math.min(failures, 6));
        const issue = describeIssue(scan.reason, { category: 'check', message: '检查此项目时发生异常。', code: null });
        state.sources[kind] = { failures, lastAttempt: checkedAt, lastSuccess: previous?.lastSuccess,
          retryAt: checkedAt + delay * 60000, error: issue.message, issue };
        recordIssue(events, kind, issue, previous?.issue, checkedAt, { retryAt: state.sources[kind].retryAt, trigger });
        continue;
      }
      const result = recordScan(kind, scan.value, state, settings);
      if (kind === 'live') liveChecked = true;
      records.push(...result.records);
      state.sources[kind] = { note: result.note, lastAttempt: checkedAt, lastSuccess: checkedAt };
      state.lastSuccess = checkedAt;
      const { ready, fresh, pages, gap } = scan.value;
      const { filtered, queued } = result;
      const pageInfo = pages ? `读取 ${pages} 页，` : '';
      const summary = !ready ? '已建立基线，已有内容不推送。' : fresh.length
        ? `发现 ${fresh.length} 条新内容，筛掉 ${filtered.length} 条，${queued.length} 条加入待发队列。`
        : kind === 'live' ? '没有新开播。' : '没有新内容。';
      recordLog(events, kind, pageInfo + summary, { trigger, items: { filtered, queued },
        repeat: ready && !fresh.length && !gap && trigger === 'alarm' ? 'message' : null });
      if (gap) recordLog(events, kind, '已达到检查页数上限，可能遗漏更早的更新。', { level: 'warning', trigger });
      recordIssue(events, kind, null, previous?.issue, checkedAt, { trigger });
    }
    records.sort((a, b) => (b.published || b.detected / 1000) - (a.published || a.detected / 1000));
    state.history = [...records, ...state.history].slice(0, 100);
    state.note = kinds.map(kind => `${KIND_LABELS[kind]}：${state.sources[kind]?.note ?? '等待重试'}`).join('；');
    state.failures = 0;
    state.error = sourceErrors(state, kinds);
    // 先落盘待发送列表，避免后台休眠时丢失整批通知。
    await chrome.storage.local.set({ state });
    if (await flush(state, settings, liveChecked, events, trigger)) setGlobalIssue(state, events, 'notification', null, trigger);
    else if (!state.pending.length) delete state.globalIssues.notification;
    setGlobalIssue(state, events, 'check', null, trigger);
    if (state.error || Object.keys(state.globalIssues).length) await badge('!');
    else await badge(settings.enabled ? '' : '停', '#64748b');
  } catch (error) {
    const source = error instanceof CheckError && error.category === 'notification' ? 'notification' : phase;
    const issue = describeIssue(error, { category: 'check', message: '扩展运行异常，请重新打开设置页后重试。', code: null });
    setGlobalIssue(state, events, source, issue, trigger);
    state.failures = (state.failures || 0) + 1;
    state.error = issue.message;
    await badge('!');
  }
  const reset = state.failures ? undefined : trigger === 'quick' && !refreshedCursor ? [] : checkedLanes;
  await schedule(settings, state, reset);
  await scheduleQuick(settings, state, trigger !== 'quick' && (!refreshedCursor || Boolean(state.globalIssues.quick)));
  await chrome.storage.local.set({ state });
  const failure = state.failures && events.findLast(event => event.issue);
  if (failure) failure.retryAt = state.nextCheck;
  await updateLogHistory(settings.issueLimit, state.diagnosticScope, events);
}

async function checkQuick(scheduledTime) {
  const { settings, state } = await read();
  const quick = state.quick;
  if (!settings.enabled || !settings.quickCheck || !quick?.next || scheduledTime < quick.next) return;
  // 完整检查也到期时，由它拉取列表并更新基线，省去一次计数请求。
  const deadline = Math.max(Date.now(), scheduledTime);
  if (state.plan.content != null && state.plan.content <= deadline) {
    await check('alarm', deadline);
    return;
  }
  const events = [];
  const hadIssue = Boolean(state.globalIssues.quick);
  let count = 0;
  let issue = null;
  try {
    const query = new URLSearchParams({ type: quick.type, update_baseline: quick.cursor });
    const data = await api(`/x/polymer/web-dynamic/v1/feed/all/update?${query}`);
    if (!Number.isSafeInteger(data?.update_num) || data.update_num < 0) {
      throw new CheckError('response', 'B 站没有返回有效的新动态数量。');
    }
    count = data.update_num;
  } catch (error) {
    issue = describeIssue(error, { category: 'check', message: '快速检查发生异常。', code: null });
  }
  setGlobalIssue(state, events, 'quick', issue);
  if (count > 0) {
    recordLog(events, 'quick', `B 站报告 ${count} 条更新，开始读取内容列表。`, { repeat: 'message' });
    await check('quick', undefined, { settings, state, events });
    return;
  }
  await scheduleQuick(settings, state);
  await chrome.storage.local.set({ state });
  if (issue) events.at(-1).retryAt = quick.next;
  else recordLog(events, 'quick', 'B 站返回 0 条更新，本轮未读取内容列表。', { repeat: 'message' });
  await updateLogHistory(settings.issueLimit, state.diagnosticScope, events);
  if (issue || hadIssue) await badge(state.error || Object.keys(state.globalIssues).length ? '!' : '');
}

async function saveSettings(input) {
  const { settings: current, state } = await read();
  const settings = normalizeSettings({ ...input, issueLimit: current.issueLimit });
  for (const kind of KINDS) {
    if (settings.rules[kind].mode !== 'off') continue;
    delete state.sources[kind];
    if (kind === 'video') state.baseline = false;
    if (kind === 'dynamic') state.dynamicBaseline = false;
    if (kind === 'live') state.liveRooms = null;
  }
  state.pending = state.pending.filter(item => matches(item, settings, state.account));
  if (!state.pending.length) delete state.globalIssues.notification;
  const kinds = enabledKinds(settings);
  if (!state.failures) state.error = sourceErrors(state, kinds);
  if (!settings.quickCheck || !kinds.some(isPost)) delete state.globalIssues.quick;
  await schedule(settings, state);
  await scheduleQuick(settings, state, true);
  await chrome.storage.local.set({ settings, state });
  const warning = state.error || Object.keys(state.globalIssues).length;
  await badge(settings.enabled && kinds.length ? (warning ? '!' : '') : '停', '#64748b');
  const events = [];
  recordLog(events, 'check', !settings.enabled ? '设置已保存，已暂停自动检查。'
    : !kinds.length ? '设置已保存，所有提醒类别均已关闭。'
      : `设置已保存，自动检查已启用，快速检查${state.quick?.next ? '已排期' : '未排期'}。`);
  await updateLogHistory(settings.issueLimit, state.diagnosticScope, events);
}

async function saveIssueLimit(limit) {
  if (!ISSUE_LIMITS.includes(limit)) throw new Error('请选择有效的日志保留上限。');
  const { settings, state } = await read();
  await chrome.storage.local.set({ settings: { ...settings, issueLimit: limit } });
  await updateLogHistory(limit, state.diagnosticScope);
  return status();
}

async function latestTestPost(kind, account) {
  const video = kind === 'video';
  const maxPages = video ? 1 : (await read()).settings.maxPages;
  const offsets = new Set();
  let offset = '';
  for (let page = 1; page <= maxPages; page++) {
    const data = await feed(video ? 'video' : 'all', offset);
    if (!Array.isArray(data?.items)) throw new Error('B站未返回有效的关注动态列表。');
    const latest = data.items.map(video ? videoFromItem : dynamicFromItem).filter(item => item && item.uid !== account)
      .sort((a, b) => b.published - a.published)[0];
    if (latest) return latest;
    if (!data.has_more || page === maxPages) break;
    if (!data.offset || offsets.has(String(data.offset))) throw new Error('B站关注流分页异常，请稍后重试。');
    offset = String(data.offset);
    offsets.add(offset);
  }
  throw new CheckError('no-sample', video ? '关注流里没有可用于测试的视频。' : '已检查的关注流里没有可用于测试的普通动态。');
}

async function testNotification(kind, demo) {
  let item;
  if (demo) {
    item = { kind, id: 'demo', author: '示例 UP 主', title: '示例直播间 · 点击返回扩展设置' };
  } else {
    const account = String((await currentAccount()).mid);
    item = kind === 'live' ? (await liveRooms()).find(room => room.uid !== account) : await latestTestPost(kind, account);
    if (!item) return { noLive: true };
  }
  // 仅替换同类型的测试横幅，正式通知与检查状态均不受影响。
  const active = await chrome.notifications.getAll();
  for (const id of Object.keys(active)) {
    if (id.startsWith(`test:${kind}:`) || (kind === 'video' && (id === 'test' || id.startsWith('test:BV')))) {
      await chrome.notifications.clear(id);
    }
  }
  await notify(item, `test:${kind}:${item.id}:${crypto.randomUUID()}`, false, demo ? '【测试·演示样例】' : '【测试】');
  return { title: item.title };
}
async function runNotificationTest(kind = 'video', demo) {
  if (!KINDS.includes(kind) || (demo && kind !== 'live')) throw new Error('测试类型无效。');
  const { settings, state } = await read();
  const events = [];
  try {
    const result = await testNotification(kind, demo);
    recordLog(events, 'test', result.noLive ? '当前没有关注的 UP 主开播，可发送演示通知。'
      : `${KIND_LABELS[kind]}测试：Edge 已接受通知。`);
    return result;
  } catch (error) {
    const issue = describeIssue(error, { category: 'test', message: `${KIND_LABELS[kind]}测试通知未完成，请查看测试按钮旁的提示。` });
    recordIssue(events, 'test', issue, null, Date.now());
    throw error;
  } finally {
    await updateLogHistory(settings.issueLimit, state.diagnosticScope, events);
  }
}

async function initialize() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const { settings, state } = await read();
  await schedule(settings, state, []);
  await scheduleQuick(settings, state, true);
  await chrome.storage.local.set({ settings, state });
}
async function resumeChecks() {
  await initialize();
  const { settings, state } = await read();
  const events = [];
  recordLog(events, 'check', '收到 Edge 启动事件，已恢复检查排期。');
  await updateLogHistory(settings.issueLimit, state.diagnosticScope, events);
  await check('startup', Date.now(), { settings, state });
}

async function openNotificationPage(url) {
  let window;
  try {
    window = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    await chrome.tabs.create({ url, windowId: window.id });
  } catch {
    // 关掉最后一个窗口后，Edge 仍可能在后台接收通知点击。
    await chrome.windows.create({ url, type: 'normal', focused: true });
    return;
  }
  if (window.state === 'minimized') {
    await chrome.windows.update(window.id, { state: 'normal', focused: true });
  } else if (!window.focused) {
    await chrome.windows.update(window.id, { focused: true });
  }
}

async function handleNotificationClick(id) {
  const [kind, itemId, testId] = id.split(':');
  const test = kind === 'test';
  const url = test && KINDS.includes(itemId) ? itemUrl(itemId, testId) : itemUrl(test ? 'video' : kind, itemId);
  try {
    if (url) await openNotificationPage(url);
    else if (test) await chrome.runtime.openOptionsPage();
    await chrome.notifications.clear(id);
  } catch (error) {
    console.warn('无法处理通知点击。', error);
  }
}

chrome.runtime.onInstalled.addListener(() => { void serial(async () => { await initialize(); await check('installed'); }); });
chrome.runtime.onStartup.addListener(() => { void serial(resumeChecks); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) void serial(() => check('alarm', alarm.scheduledTime));
  if (alarm.name === QUICK_ALARM) void serial(() => checkQuick(alarm.scheduledTime));
});
chrome.action.onClicked.addListener(() => { void chrome.runtime.openOptionsPage(); });
chrome.notifications.onClicked.addListener(handleNotificationClick);
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  // 设置面板作为标签页打开时也可能带有 sender.tab，不能据此拒绝。
  // 按扩展身份和完整页面地址校验，只接受本扩展的设置页。
  let trusted = false;
  try {
    const page = new URL(sender.url);
    page.search = '';
    page.hash = '';
    trusted = page.href === chrome.runtime.getURL('src/options/settings.html');
  } catch {}
  if (!trusted) {
    respond({ error: '消息来源不是本扩展的设置页，请关闭此页后重新点击扩展图标打开。' });
    return;
  }
  // 关注面板只读取数据，无需排队等待状态写入。
  let operation;
  if (message.type === 'followings') operation = followingPage(message.page, message.account);
  else if (message.type === 'whispers') operation = whisperFollowings(message.account);
  else operation = serial(async () => {
    switch (message.type) {
      case 'status': return status();
      case 'check': await check('manual'); return status();
      case 'save': await saveSettings(message.settings); return status();
      case 'issue-limit': return saveIssueLimit(message.limit);
      case 'test': return runNotificationTest(message.kind, message.demo === true);
      default: throw new Error('未知操作');
    }
  });
  operation.then(result => respond({ result }), error => respond({ error: error.message }));
  return true;
});
// 后台可能被浏览器回收；每次唤醒都确认定时任务仍然存在。
void serial(initialize);
