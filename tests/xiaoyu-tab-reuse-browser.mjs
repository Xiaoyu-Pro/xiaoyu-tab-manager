import assert from 'node:assert/strict';
import { createServer } from 'node:http';

/** 在全新测试配置中验证真实中转、移动位置、页面状态和 Chrome 手动复制。 */
export async function testXiaoyuTabReuseBrowser(page, openPage) {
  let isolatedDocument = false;
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    response.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/forward') {
      const timer = setTimeout(() => {
        response.writeHead(302, { Location: '/document?a=1&b=2#draft' });
        response.end();
      }, 2300);
      response.on('close', () => clearTimeout(timer));
      return;
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (isolatedDocument && url.pathname === '/document') response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.end(url.pathname === '/launch'
      ? '<!doctype html><title>Local test launcher</title><a id="open" href="/forward" target="_blank" rel="opener">Open slow document</a>'
      : '<!doctype html><title>Local test document</title><a id="open" style="position:fixed;top:8px;left:8px" href="/forward" target="_blank" rel="opener">Open this document again</a><textarea id="draft"></textarea><div style="height:5000px">Synthetic content</div>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const documentUrl = `${base}/document?a=1&b=2#draft`;
  const created = [];
  const connections = [];
  const before = await page.evaluate(`chrome.storage.local.get('xiaoyuExactTabReuseEnabled')`);
  try {
    await page.evaluate(`chrome.storage.local.set({xiaoyuExactTabReuseEnabled:false})`);
    for (const scenario of ['same-window', 'cross-window', 'target-is-opener', 'isolated-document']) {
      isolatedDocument = scenario === 'isolated-document';
      const target = await openPage(documentUrl);
      connections.push(target);
      await target.waitFor('document.querySelector("#draft")');
      await target.evaluate(`window.testStateToken='existing-document-state'; document.querySelector('#draft').value='unsaved synthetic input'; window.scrollTo(0,800)`);
      await page.waitFor(`chrome.tabs.query({}).then(tabs=>tabs.some(tab=>tab.url===${JSON.stringify(documentUrl)} && tab.status==='complete'))`);
      const targetId = await page.evaluate(`chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url===${JSON.stringify(documentUrl)}).id)`);
      created.push(targetId);
      if (scenario === 'cross-window') {
        await page.evaluate(`chrome.windows.create({tabId:${targetId},focused:false})`);
      }
      const launcher = scenario === 'target-is-opener' ? target : await openPage(`${base}/launch`);
      if (launcher !== target) connections.push(launcher);
      await launcher.waitFor('document.querySelector("#open")');
      if (launcher !== target) await page.waitFor(`chrome.tabs.query({}).then(tabs=>tabs.some(tab=>tab.url===${JSON.stringify(`${base}/launch`)} && tab.status==='complete'))`);
      const launcherId = scenario === 'target-is-opener' ? targetId
        : await page.evaluate(`chrome.tabs.query({}).then(tabs=>tabs.find(tab=>tab.url===${JSON.stringify(`${base}/launch`)}).id)`);
      created.push(launcherId);
      await page.evaluate(`(() => { window.reuseTestCreated=[]; window.reuseTestObserve=tab=>window.reuseTestCreated.push({id:tab.id,index:tab.index,windowId:tab.windowId,openerTabId:tab.openerTabId}); chrome.tabs.onCreated.addListener(window.reuseTestObserve); })()`);
      const old = await page.evaluate(`chrome.tabs.get(${targetId}).then(tab=>({windowId:tab.windowId,index:tab.index}))`);
      await page.evaluate(`chrome.storage.local.set({xiaoyuExactTabReuseEnabled:true})`);
      await launcher.send('Page.bringToFront');
      const position = await launcher.evaluate(`(() => { const rect=document.querySelector('#open').getBoundingClientRect(); return {x:rect.x+rect.width/2,y:rect.y+rect.height/2}; })()`);
      await launcher.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...position, button: 'left', clickCount: 1 });
      await launcher.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...position, button: 'left', clickCount: 1 });
      await page.waitFor(`window.reuseTestCreated.length===1`);
      const source = await page.evaluate('window.reuseTestCreated[0]');
      if (scenario === 'target-is-opener') assert.equal(source.openerTabId, targetId);
      created.push(source.id);
      try {
        await page.waitFor(`chrome.tabs.query({}).then(tabs=>!tabs.some(tab=>tab.id===${source.id}) && tabs.some(tab=>tab.id===${targetId} && tab.active && tab.windowId===${source.windowId}))`, 10000);
      } catch (error) {
        const remaining = await page.evaluate(`chrome.tabs.query({}).then(tabs=>tabs.filter(tab=>[${source.id},${targetId}].includes(tab.id)).map(({id,index,windowId,openerTabId,active,status,url,pendingUrl})=>({id,index,windowId,openerTabId,active,status,url,pendingUrl})))`);
        throw new Error(`${scenario}: ${error.message}; created=${JSON.stringify(source)}; remaining=${JSON.stringify(remaining)}`);
      }
      const moved = await page.evaluate(`chrome.tabs.get(${targetId}).then(tab=>({windowId:tab.windowId,index:tab.index,url:tab.url,active:tab.active}))`);
      assert.deepEqual(moved, { windowId: source.windowId,
        index: source.index - Number(old.windowId === source.windowId && old.index < source.index), url: documentUrl, active: true });
      assert.deepEqual(await target.evaluate(`({token:window.testStateToken,draft:document.querySelector('#draft').value,scroll:scrollY})`),
        { token: 'existing-document-state', draft: 'unsaved synthetic input', scroll: 800 });

      // Chrome 真正的“复制标签页”调用，不用普通 create 代替。
      const copyId = await page.evaluate(`chrome.tabs.duplicate(${targetId}).then(tab=>tab.id)`);
      created.push(copyId);
      await page.waitFor(`chrome.tabs.query({}).then(tabs=>[${targetId},${copyId}].every(id=>tabs.some(tab=>tab.id===id && tab.status==='complete')))`);
      // 在开关保持开启时给后台队列处理事件的机会，避免关掉设置掩盖误处理。
      await new Promise(resolve => setTimeout(resolve, 500));
      assert.equal(await page.evaluate(`chrome.tabs.query({}).then(tabs=>[${targetId},${copyId}].every(id=>tabs.some(tab=>tab.id===id)))`), true);
      await page.evaluate(`chrome.storage.local.set({xiaoyuExactTabReuseEnabled:false}); chrome.tabs.onCreated.removeListener(window.reuseTestObserve); delete window.reuseTestObserve; delete window.reuseTestCreated`);
      await page.evaluate(`chrome.tabs.query({}).then(tabs=>Promise.all(tabs.filter(tab=>${JSON.stringify(created)}.includes(tab.id)).map(tab=>chrome.tabs.remove(tab.id))))`);
    }
    console.log('Xiaoyu real Chrome regression passed (2300ms redirect, same/cross-window slot, same tab ID, unsaved input and scroll preserved, actual duplicate untouched).');
  } finally {
    await page.evaluate(`(() => { if(window.reuseTestObserve) chrome.tabs.onCreated.removeListener(window.reuseTestObserve); delete window.reuseTestObserve; delete window.reuseTestCreated; })()`);
    await page.evaluate(`chrome.storage.local.set({xiaoyuExactTabReuseEnabled:false})`);
    await page.evaluate(`chrome.tabs.query({}).then(tabs=>Promise.all(tabs.filter(tab=>${JSON.stringify(created)}.includes(tab.id)).map(tab=>chrome.tabs.remove(tab.id))))`);
    if ('xiaoyuExactTabReuseEnabled' in before) await page.evaluate(`chrome.storage.local.set(${JSON.stringify(before)})`);
    else await page.evaluate(`chrome.storage.local.remove('xiaoyuExactTabReuseEnabled')`);
    for (const connection of connections) connection.close();
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
  }
}
