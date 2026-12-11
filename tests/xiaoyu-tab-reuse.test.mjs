import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const currentService = require('../extension/services/tab-reuse.js');
const URL = 'https://example.test/document?a=1&b=2#draft';
const TRANSIT = 'https://gateway.example.test/forward';

/** 建立可验证真实索引变化、页面状态与 worker 重启的独立后台替身。 */
function fixture(service) {
  const calls = [];
  const session = {};
  const state = { time: 10_000, enabled: true, hook: null };
  const windows = new Map([[1, { id: 1, type: 'normal', focused: true }], [2, { id: 2, type: 'normal', focused: false }]]);
  const source = { id: 10, windowId: 1, index: 2, active: true, status: 'complete', url: 'chrome://newtab/' };
  const target = { id: 20, windowId: 2, index: 0, active: false, status: 'complete', url: URL, stateToken: 'unsaved draft and scroll position' };
  const tabs = new Map([
    [9, { id: 9, windowId: 1, index: 0, active: false, status: 'complete', url: 'https://opener.example.test/' }],
    [8, { id: 8, windowId: 1, index: 1, active: false, status: 'complete', url: 'https://neighbor.example.test/' }],
    [source.id, source], [target.id, target],
  ]);
  /** 模拟 Chrome 在移入和删除标签后连续更新索引。 */
  function reindex(windowId, ordered) {
    (ordered || [...tabs.values()].filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index))
      .forEach((tab, index) => { tab.index = index; });
  }
  const api = {
    runtime: { getURL: name => `chrome-extension://xiaoyu/${name}` },
    storage: {
      local: { get: async key => ({ [key]: state.enabled }) },
      session: {
        get: async key => ({ [key]: structuredClone(session[key]) }),
        set: async data => { Object.assign(session, structuredClone(data)); },
      },
    },
    action: {
      setPopup: async options => { calls.push(['setPopup', options]); },
      openPopup: async options => { calls.push(['popup', options]); },
    },
    windows: {
      get: async id => ({ ...windows.get(id) }),
      update: async () => { assert.fail('不应改变当前窗口焦点'); },
    },
    tabs: {
      query: async () => [...tabs.values()].map(tab => ({ ...tab })),
      get: async id => { if (!tabs.has(id)) throw new Error('Missing tab'); return { ...tabs.get(id) }; },
      move: async (id, options) => {
        calls.push(['move', id, options]);
        const tab = tabs.get(id);
        const oldWindow = tab.windowId;
        const destination = [...tabs.values()].filter(item => item.id !== id && item.windowId === options.windowId).sort((a, b) => a.index - b.index);
        tab.windowId = options.windowId;
        destination.splice(Math.min(options.index, destination.length), 0, tab);
        if (oldWindow !== tab.windowId) reindex(oldWindow);
        reindex(tab.windowId, destination);
        await state.hook?.('move');
        return { ...tab };
      },
      update: async (id, options) => {
        calls.push(['activate', id]);
        const tab = tabs.get(id);
        for (const item of tabs.values()) if (item.windowId === tab.windowId) item.active = item.id === id;
        await state.hook?.('activate');
        return { ...tab, ...options };
      },
      remove: async id => {
        calls.push(['close', id]);
        const tab = tabs.get(id);
        tabs.delete(id);
        reindex(tab.windowId);
      },
    },
  };
  const log = { info() {}, warn() {} };
  return { api, calls, session, state, source, target, tabs, windows,
    controller: () => service.createController(api, { now: () => state.time, log }) };
}

/** 发送带已提交完整地址的首次或后续加载事件。 */
async function loading(run, f, url = URL) {
  Object.assign(f.source, { status: 'loading', url, pendingUrl: undefined });
  await run.onUpdated(f.source.id, { url, status: 'loading' }, { ...f.source });
}

/** 创建仍在当前普通窗口中的前台链接新页。 */
async function link(run, f) {
  Object.assign(f.source, { url: '', pendingUrl: TRANSIT, status: 'loading', openerTabId: 9 });
  await run.onCreated({ ...f.source });
}

/** 验证只移动旧页到新槽位，保留旧页对象和状态，不导航或激活其它窗口。 */
function assertReused(f, expectedIndex = 2, requestedIndex = 2) {
  assert.deepEqual(f.calls.filter(([kind]) => ['move', 'activate', 'close', 'popup'].includes(kind)), [
    ['move', 20, { windowId: 1, index: requestedIndex }], ['activate', 20], ['close', 10], ['popup', { windowId: 1 }],
  ]);
  assert.equal(f.tabs.has(10), false);
  assert.equal(f.tabs.get(20), f.target);
  assert.equal(f.target.stateToken, 'unsaved draft and scroll position');
  assert.equal(f.target.url, URL);
  assert.equal(f.target.windowId, 1);
  assert.equal(f.target.index, expectedIndex);
  assert.equal(f.target.active, true);
  assert.doesNotMatch(JSON.stringify(f.session), /https?:\/\//);
}

/** 覆盖移动后来源清空、中转观察、新位置复用、手动复制及失败隔离。 */
export async function testXiaoyuTabReuse(service = currentService) {
  // 重放现场：33 号槽位的新页匹配旧页，旧页 32→33 后来源字段消失。
  for (const clearedAt of ['move', 'activate']) {
    const f = fixture(service);
    f.source.index = 33;
    Object.assign(f.target, {windowId: 1, index: 32});
    for (let index = 2; index < 32; index++) {
      f.tabs.set(100 + index, {id: 100 + index, windowId: 1, index, active: false,
        status: 'complete', url: `https://neighbor.example.test/${index}`});
    }
    const run = f.controller();
    f.state.time = 5074;
    await link(run, f);
    f.state.time = 5736;
    await loading(run, f, TRANSIT);
    f.state.time = 6817;
    await loading(run, f, `${TRANSIT}?step=2`);
    f.state.time = 7842;
    f.state.hook = phase => {
      if (phase === clearedAt) { f.state.time += 28; delete f.source.openerTabId; }
    };
    await loading(run, f);
    assertReused(f, 32, 33);
  }
  // 清空只在本次移动成功后允许；预先丢失或替换为其它来源仍须保留新页。
  for (const changeAt of ['before', 'match', 'move', 'activate']) {
    const f = fixture(service);
    const run = f.controller();
    await link(run, f);
    await loading(run, f, TRANSIT);
    if (changeAt === 'before') delete f.source.openerTabId;
    else if (changeAt === 'match') {
      const query = f.api.tabs.query;
      f.api.tabs.query = async () => { const result = await query(); delete f.source.openerTabId; return result; };
    }
    else f.state.hook = phase => { if (phase === changeAt) f.source.openerTabId = 8; };
    await loading(run, f);
    assert.equal(f.calls.some(([kind]) => kind === 'close'), false, changeAt);
    assert.equal(f.tabs.has(10), true);
  }
  for (const delay of [2020, 14_999]) {
    const f = fixture(service);
    let run = f.controller();
    await link(run, f);
    await loading(run, f, TRANSIT);
    f.state.time += 908;
    await loading(run, f, `${TRANSIT}?step=2`);
    f.state.time += delay - 908;
    run = f.controller(); // 复用同一会话存储，真正重建协调器。
    await loading(run, f);
    assertReused(f);
  }
  for (const delay of [15_000, 15_001]) {
    const f = fixture(service);
    const run = f.controller();
    await link(run, f);
    await loading(run, f, TRANSIT);
    f.state.time += 14_900;
    await loading(run, f, `${TRANSIT}?step=2`);
    f.state.time += delay - 14_900;
    await loading(run, f);
    assert.deepEqual(f.calls, [], '连续改址不能续期');
  }
  for (const oldIndex of [0, 3]) {
    const f = fixture(service);
    f.target.windowId = 1;
    f.target.index = oldIndex;
    if (oldIndex === 0) { f.tabs.get(9).index = 1; f.tabs.get(8).index = 3; }
    const run = f.controller();
    await run.onCreated({ ...f.source });
    await loading(run, f);
    assertReused(f, oldIndex < 2 ? 1 : 2);
  }
  {
    const f = fixture(service);
    const run = f.controller();
    await run.onCreated({ ...f.source });
    f.state.hook = phase => { if (phase === 'move') { f.source.active = false; f.target.active = true; } };
    await loading(run, f);
    assertReused(f); // Chrome 跨窗移入活动标签时可以自动激活目标。
  }
  for (const created of [
    { url: URL, pendingUrl: URL, openerTabId: 20 }, // 手动复制，创建时已有已提交地址。
    { url: '', pendingUrl: URL }, // 没有来源的直开不能猜测。
    { active: false }, { pinned: true }, { groupId: 4 }, { incognito: true }, { discarded: true },
  ]) {
    const f = fixture(service);
    const run = f.controller();
    Object.assign(f.source, created);
    await run.onCreated({ ...f.source });
    await loading(run, f);
    assert.deepEqual(f.calls, [], JSON.stringify(created));
  }
  for (const protectedTarget of [{ pinned: true }, { groupId: 4 }, { incognito: true }, { discarded: true }, { status: 'loading' }, { pendingUrl: `${URL}-other` }]) {
    const f = fixture(service);
    Object.assign(f.target, protectedTarget);
    const run = f.controller();
    await run.onCreated({ ...f.source });
    await loading(run, f);
    assert.deepEqual(f.calls, [], JSON.stringify(protectedTarget));
  }
  for (const url of [URL.replace('a=1', 'a=2'), URL.replace('a=1&b=2', 'b=2&a=1'), URL.replace('#draft', '#other'), URL.replace('https:', 'http:')]) {
    const f = fixture(service);
    const run = f.controller();
    await run.onCreated({ ...f.source });
    await loading(run, f, url);
    await loading(run, f);
    assert.deepEqual(f.calls, [], '不归一化网址，也不接管普通后续导航');
  }
  for (const mutate of [
    f => { f.state.time += 2000; }, f => { f.state.enabled = false; },
    f => { f.source.url = 'https://other.example.test/'; }, f => { f.source.windowId = 2; },
    f => { f.source.pinned = true; }, f => { f.target.groupId = 5; },
    f => { f.target.url += '-other'; }, f => { f.target.index += 1; },
    f => { f.windows.get(1).focused = false; }, f => { f.tabs.delete(20); },
  ]) {
    for (const phase of ['move', 'activate']) {
      const f = fixture(service);
      const run = f.controller();
      await run.onCreated({ ...f.source });
      f.state.hook = at => { if (at === phase) mutate(f); };
      await loading(run, f);
      assert.equal(f.calls.some(([kind]) => kind === 'close'), false, `${phase}: ${mutate}`);
      assert.equal(f.tabs.has(10), true);
    }
  }
  for (const failing of ['storage', 'move', 'update', 'remove']) {
    const f = fixture(service);
    const run = f.controller();
    await run.onCreated({ ...f.source });
    if (failing === 'storage') f.api.storage.session.set = async () => { throw new Error('test failure'); };
    else f.api.tabs[failing] = async () => { throw new Error('test failure'); };
    await loading(run, f);
    assert.equal(f.tabs.has(10), true, failing);
    assert.equal(f.calls.some(([kind]) => kind === 'popup'), false, failing);
  }
  {
    const f = fixture(service);
    const run = f.controller();
    await run.onCreated({ ...f.source });
    f.api.action.openPopup = async () => { throw new Error('test popup failure'); };
    await loading(run, f);
    assert.equal(f.tabs.has(10), false);
    assert.equal(f.calls.filter(([kind]) => kind === 'close').length, 1);
    assert.deepEqual(f.calls.at(-1), ['setPopup', { tabId: 20, popup: '' }]);
  }
  for (const cancel of ['complete', 'source', 'focus', 'reset']) {
    const f = fixture(service);
    const run = f.controller();
    await link(run, f);
    await loading(run, f, TRANSIT);
    if (cancel === 'complete') {
      f.source.status = 'complete';
      await run.onUpdated(10, { status: 'complete' }, { ...f.source });
    }
    if (cancel === 'source') f.source.openerTabId = 8;
    if (cancel === 'focus') f.windows.get(1).focused = false;
    if (cancel === 'reset') await run.reset();
    await loading(run, f);
    assert.deepEqual(f.calls, [], cancel);
  }
  console.log('Xiaoyu tab reuse passed (post-move opener-clear replay, strict pre-move/changed-opener guards, 2020ms/15s redirects, independent 2s execution, worker resume, exact URLs, slot move, manual copies, protected tabs, race/failure safety).');
}
