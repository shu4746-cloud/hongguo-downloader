const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const test = require('node:test');
const { getEventListeners } = require('node:events');

const html = fs.readFileSync(require('node:path').join(__dirname, 'src/gui/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].split('// ---------- 启动 ----------')[0];

function setup() {
  const ids = new Map();
  class Element extends EventTarget {
    constructor(id) {
      super(); this.id = id; this.value = ''; this.textContent = ''; this.style = {}; this.dataset = {}; this.children = []; this.disabled = false;
      const classes = new Set();
      this.classList = {
        add: (...names) => names.forEach(x => classes.add(x)),
        remove: (...names) => names.forEach(x => classes.delete(x)),
        contains: x => classes.has(x),
        toggle: (x, force) => { const add = force ?? !classes.has(x); add ? classes.add(x) : classes.delete(x); return add; },
      };
    }
    set innerHTML(value) {
      this.html = value;
      if(this.id === 'taskBox') {
        this.taskButtons = [...value.matchAll(/<button ([^>]+)>([^<]*)<\/button>/g)].map(m => {
          const el = new Element('');
          el.dataset.act = m[1].match(/data-act="([^"]+)"/)?.[1];
          el.dataset.id = m[1].match(/data-id="([^"]+)"/)?.[1];
          el.disabled = /\bdisabled\b/.test(m[1]); el.textContent = m[2];
          return el;
        });
        this.failureDetails = [...value.matchAll(/<details ([^>]+)>/g)].map(m => {
          const el = new Element('');
          el.dataset.failuresId = m[1].match(/data-failures-id="([^"]+)"/)?.[1];
          el.open = /\bopen\b/.test(m[1]); return el;
        });
      }
      if(this.id !== 'content') return;
      for(const id of this.childIds || []) ids.delete(id);
      this.childIds = [];
      for(const match of value.matchAll(/id="([^"]+)"/g)) {
        ids.set(match[1], new Element(match[1]));
        this.childIds.push(match[1]);
      }
      if(ids.has('qsel')) ids.get('qsel').value = '1080p';
      const grid = ids.get('eps');
      if(grid) grid.children = [...value.matchAll(/class="ep ([^"]*)" data-idx="(\d+)"/g)].map(m => {
        const el = new Element(''); el.dataset.idx = m[2]; el.classList.add('ep');
        for(const c of m[1].split(' ').filter(Boolean)) el.classList.add(c);
        return el;
      });
    }
    get innerHTML() { return this.html || ''; }
    querySelectorAll(selector) {
      if(selector === '.ep') return this.children;
      if(selector === '.ep.drag') return this.children.filter(x => x.classList.contains('drag'));
      if(selector === 'button[data-act]') return this.taskButtons || [];
      if(selector === 'details[data-failures-id]') return this.failureDetails || [];
      return [];
    }
    focus() {} select() {}
  }
  for(const m of html.split('<script>')[0].matchAll(/id="([^"]+)"/g)) ids.set(m[1], new Element(m[1]));
  const document = new EventTarget();
  document.body = new Element('body');
  document.getElementById = id => ids.get(id) || null;
  document.querySelector = selector => selector.startsWith('#') ? ids.get(selector.slice(1)) || null : null;
  document.querySelectorAll = selector => selector === '.ep' ? ids.get('eps')?.children || [] : [];
  const window = new EventTarget();
  let taskResponse = [];
  let customFetch = null;
  const context = vm.createContext({
    document, window, AbortController, setTimeout: () => 1, clearTimeout: () => {},
    fetch: async (...args) => customFetch ? customFetch(...args) : ({ ok: true, status: 200, json: async () => args[0] === '/api/tasks' ? taskResponse : ({ok: true}) }),
  });
  vm.runInContext(script, context);
  const run = source => vm.runInContext(source, context);
  const render = (sid = 'series1') => run(`curSeries = {sid: '${sid}', title: '测试', intro: '', episodes: [{idx:1},{idx:2},{idx:3}]}; have = new Set(); sel = new Set(); renderDetail();`);
  const mouse = (el, type, buttons = 0) => {
    const event = new Event(type, {cancelable: true});
    Object.defineProperties(event, {button: {value: 0}, buttons: {value: buttons}});
    el.dispatchEvent(event);
    if(type === 'mouseup') document.dispatchEvent(new Event('mouseup'));
  };
  const selected = () => JSON.parse(run('JSON.stringify([...sel].sort())'));
  return { ids, run, render, mouse, selected, document, window, setTasks: list => { taskResponse = list; }, setFetch: fn => { customFetch = fn; } };
}

test('single click selects once and a second click deselects', () => {
  const h = setup(); h.render();
  const ep = h.ids.get('eps').children[0];
  h.mouse(ep, 'mousedown', 1); h.mouse(ep, 'mouseup');
  assert.deepEqual(h.selected(), [1]);
  assert.equal(h.ids.get('count').textContent, '已选 1 集');
  assert.equal(h.ids.get('startBtn').disabled, false);
  h.mouse(ep, 'mousedown', 1); h.mouse(ep, 'mouseup');
  assert.deepEqual(h.selected(), []);
  assert.equal(h.ids.get('startBtn').disabled, true);
});

test('drag adds or removes every crossed episode and stops on mouseup or blur', () => {
  const h = setup(); h.render();
  const [a,b,c] = h.ids.get('eps').children;
  h.mouse(a, 'mousedown', 1); h.mouse(b, 'mouseenter', 1); h.mouse(b, 'mouseup');
  h.mouse(c, 'mouseenter', 0);
  assert.deepEqual(h.selected(), [1,2]);
  h.mouse(a, 'mousedown', 1); h.mouse(b, 'mouseenter', 1); h.window.dispatchEvent(new Event('blur'));
  h.mouse(c, 'mouseenter', 1);
  assert.deepEqual(h.selected(), []);
  assert.equal(a.classList.contains('drag'), false);
});

test('repeated detail rendering replaces document listeners and keeps default quality', () => {
  const h = setup(); h.run("appSettings.quality = '720p'"); h.render();
  const old = h.ids.get('eps').children[0];
  for(let i = 0; i < 10; i++) h.render();
  assert.equal(getEventListeners(h.document, 'mouseup').length, 1);
  assert.equal(getEventListeners(h.window, 'blur').length, 1);
  assert.equal(h.ids.get('qsel').value, '720p');
  h.mouse(old, 'mousedown', 1);
  assert.deepEqual(h.selected(), []);
  h.run('cleanupEpisodeGrid()');
  assert.equal(getEventListeners(h.document, 'mouseup').length, 0);
});

test('completion updates downloaded markers and catch-up selection only for the matching series', async () => {
  const h = setup(); h.render();
  h.setTasks([{id: 'task1', sid: 'series1', total: 3, done: 1, failed: 0, bytes: 10, title: '测试'}]);
  await h.run("onEpisodeComplete({taskId: 'task1', idx: 1, ok: true, skip: true})");
  assert.equal(h.ids.get('eps').children[0].classList.contains('has'), true);
  assert.equal(h.ids.get('downloadedCount').textContent, '已下载 1');
  h.ids.get('selRest').onclick();
  assert.deepEqual(h.selected(), [2,3]);
  await h.run("onEpisodeComplete({sid: 'another', idx: 2, ok: true, skip: true})");
  assert.equal(h.ids.get('eps').children[1].classList.contains('has'), false);
});

test('cancelled and finished tasks have no pause or cancel controls; empty queue disappears', () => {
  const h = setup();
  h.run("renderTasks([{id:'t',title:'测试',quality:'720p',total:3,done:1,failed:0,bytes:0,paused:true,status:'cancelled'}])");
  assert.match(h.ids.get('taskBox').innerHTML, /已取消/);
  assert.doesNotMatch(h.ids.get('taskBox').innerHTML, /已暂停|data-act="(?:pause|resume|cancel)"/);
  h.run("renderTasks([{id:'t',title:'测试',quality:'720p',total:3,done:3,failed:0,bytes:0,paused:true,status:'completed'}])");
  assert.match(h.ids.get('taskBox').innerHTML, /已完成/);
  assert.doesNotMatch(h.ids.get('taskBox').innerHTML, /data-act="(?:pause|resume|cancel)"/);
  h.run('renderTasks([])');
  assert.equal(h.ids.get('taskWrap').classList.contains('show'), false);
  assert.equal(h.ids.get('taskBox').innerHTML, '');
});

test('successful submission clears submitted selection and leaves download disabled', async () => {
  const h = setup(); h.render(); h.ids.get('selAll').onclick();
  await h.run('startDownload()');
  assert.deepEqual(h.selected(), []);
  assert.equal(h.ids.get('startBtn').disabled, true);
  assert.equal(h.ids.get('startBtn').textContent, '开始下载');
});

test('paused task explains a current episode may finish before the pause', () => {
  const h = setup();
  h.run("renderTasks([{id:'t',title:'测试',quality:'720p',total:3,done:1,failed:0,bytes:0,paused:true,current:2,status:'paused'}])");
  assert.match(h.ids.get('taskBox').innerHTML, /当前集完成后暂停/);
  h.run("renderTasks([{id:'t',title:'测试',quality:'720p',total:3,done:1,failed:0,bytes:0,paused:true,current:null,status:'paused'}])");
  assert.match(h.ids.get('taskBox').innerHTML, /已暂停/);
  assert.doesNotMatch(h.ids.get('taskBox').innerHTML, /当前集完成后暂停/);
});

test('settings load and save reject HTTP failures and API error bodies without success UI', async () => {
  for(const response of [
    {ok:false, status:500, body:{error:'目录不可写'}},
    {ok:true, status:200, body:{error:'目录不可写'}},
    {ok:false, status:503, body:{}},
  ]) {
    const h = setup();
    h.setFetch(async () => ({...response, json:async () => response.body}));
    h.run("appSettings.quality = '720p'");
    assert.equal(await h.run('loadSettings()'), false);
    assert.equal(h.run('appSettings.quality'), '720p');
    assert.match(h.ids.get('toast').textContent, /读取设置失败/);
    h.ids.get('settingsModal').classList.add('show');
    h.ids.get('qualitySel').value = '360p';
    await h.ids.get('saveSettingsBtn').onclick();
    assert.match(h.ids.get('toast').textContent, /保存失败/);
    assert.equal(h.run('appSettings.quality'), '720p');
    assert.equal(h.ids.get('settingsModal').classList.contains('show'), true);
    assert.equal(h.ids.get('saveSettingsBtn').disabled, false);
  }
});

const failedTask = { id:'failed1', sid:'series1', title:'测试剧', quality:'1080p', status:'failed', total:3, done:1, failed:2, bytes:1024, dir:'C:\\test', failures:[
  {idx:2, message:'注册设备失败 <script>alert(1)</script> https://private.example/video?token=secret', stage:'register', attempts:3},
  {idx:3, message:'下载超时', stage:'download', attempts:2},
] };
function drawTask(h, task = failedTask) { h.run(`renderTasks(${JSON.stringify([task])})`); }
function taskButton(h, act) { return h.ids.get('taskBox').querySelectorAll('button[data-act]').find(b => b.dataset.act === act); }

test('failed task lists per-episode reasons in a persistent disclosure with URLs hidden and HTML escaped', () => {
  const h = setup(); drawTask(h);
  const box = h.ids.get('taskBox');
  assert.match(box.innerHTML, /查看失败原因（2 集）/);
  assert.match(box.innerHTML, /第 2 集[\s\S]*注册设备[\s\S]*已尝试 3 次/);
  assert.match(box.innerHTML, /第 3 集[\s\S]*下载超时/);
  assert.match(box.innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(box.innerHTML, /<script>|private\.example|token=secret|https:\/\//);
  assert.match(box.innerHTML, /链接已隐藏/);
  assert.equal(box.querySelectorAll('details[data-failures-id]')[0].open, false);
  box.querySelectorAll('details[data-failures-id]')[0].open = true;
  drawTask(h);
  assert.equal(box.querySelectorAll('details[data-failures-id]')[0].open, true);
});

test('retry button is offered only for a failed terminal task with failed episodes', () => {
  const h = setup(); drawTask(h);
  assert.equal(taskButton(h, 'retry').textContent, '重试失败');
  for(const status of ['running','paused','cancelled','completed']) {
    drawTask(h, {...failedTask, status});
    assert.equal(taskButton(h, 'retry'), undefined);
  }
  drawTask(h, {...failedTask, failed:0});
  assert.equal(taskButton(h, 'retry'), undefined);
});

test('retry posts task id once, stays disabled during refreshes, then shows the running task', async () => {
  const h = setup(); drawTask(h);
  let retryCalls = 0, release;
  h.setFetch(async (url, options) => {
    if(url === '/api/task/retry') {
      retryCalls++;
      assert.equal(options.method, 'POST');
      assert.deepEqual(JSON.parse(options.body), {id:'failed1'});
      return new Promise(resolve => { release = () => resolve({ok:true, status:200, json:async () => ({ok:true})}); });
    }
    assert.equal(url, '/api/tasks');
    return {ok:true, status:200, json:async () => [{...failedTask, status:'running', failed:0, failures:[]}]};
  });
  const pending = taskButton(h, 'retry').onclick();
  assert.equal(taskButton(h, 'retry').disabled, true);
  drawTask(h);
  assert.equal(taskButton(h, 'retry').disabled, true);
  assert.equal(taskButton(h, 'retry').textContent, '重试中…');
  await taskButton(h, 'retry').onclick();
  assert.equal(retryCalls, 1);
  release(); await pending;
  assert.equal(taskButton(h, 'retry'), undefined);
  assert.equal(taskButton(h, 'pause').disabled, false);
  assert.equal(h.ids.get('toast').textContent, '失败集已重新加入下载队列');
});

test('task actions surface HTTP and API errors, hide URLs and restore the retry button', async () => {
  for(const response of [
    {ok:false,status:409,body:{error:'任务尚未结束 https://private.example/?token=secret'}},
    {ok:true,status:200,body:{error:'任务不可重试'}},
    {ok:false,status:500,body:{}},
  ]) {
    const h = setup(); drawTask(h);
    h.setFetch(async () => ({...response,json:async () => response.body}));
    await taskButton(h, 'retry').onclick();
    assert.match(h.ids.get('toast').textContent, /^操作失败：/);
    assert.doesNotMatch(h.ids.get('toast').textContent, /private\.example|token=secret|重新加入/);
    assert.equal(taskButton(h, 'retry').disabled, false);
    assert.equal(taskButton(h, 'retry').textContent, '重试失败');
  }
});

test('single-episode failure updates the task card without flooding toasts', async () => {
  const h = setup(); h.render(); h.setTasks([failedTask]);
  h.ids.get('toast').textContent = 'existing message';
  await h.run("onEpisodeComplete({taskId:'failed1',sid:'series1',idx:2,ok:false})");
  assert.match(h.ids.get('taskBox').innerHTML, /查看失败原因（2 集）/);
  assert.equal(h.ids.get('toast').textContent, 'existing message');
  assert.equal(h.ids.get('eps').children[1].classList.contains('has'), false);
});
