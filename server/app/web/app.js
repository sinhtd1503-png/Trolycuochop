'use strict';
/* Trợ lý cuộc họp — bản web. Không dùng thư viện ngoài.
 * Bản ghi âm được lưu dần vào IndexedDB mỗi 5 giây: lỡ đóng tab / mất mạng cũng không mất. */

const $view = document.getElementById('view');
const $title = document.getElementById('title');
const $back = document.getElementById('back');
document.getElementById('gear').onclick = () => go('settings');
$back.onclick = () => (history.length > 1 ? history.back() : go(''));

// ------------------------------------------------------------------ tiện ích
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (v) => { const n = v || 0; return '$' + (n < 1 ? n.toFixed(4) : n.toFixed(2)); };
const vnd = (v, r) => Math.round((v || 0) * (r || 26000)).toLocaleString('vi-VN') + ' ₫';
const pad = (x) => String(x).padStart(2, '0');
const dur = (sec) => { sec = Math.floor(sec || 0); const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`; };
const viDate = (iso) => { const [y, m, d] = String(iso || '').slice(0, 10).split('-'); return d ? `${d}/${m}/${y}` : iso || ''; };
const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const STATUS = { queued: 'Đang chờ', transcribing: 'Đang chép lời', writing: 'Đang soạn biên bản', done: 'Hoàn tất', failed: 'Lỗi' };
const go = (r) => { location.hash = '#/' + r; };

function toast(msg, ms = 3000) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

// ------------------------------------------------------------------ API
const getToken = () => localStorage.getItem('token') || '';

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + getToken(), 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  if (res.status === 401) { go('settings'); throw new Error('Sai hoặc chưa nhập mã truy cập.'); }
  if (!res.ok) {
    let msg = 'Lỗi ' + res.status;
    try { msg = (await res.json()).detail || msg; } catch {}
    throw new Error(msg);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res;
}

function uploadAudio(blob, filename, fields, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => fd.append(k, v));
    fd.append('audio', blob, filename);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/meetings');
    xhr.setRequestHeader('Authorization', 'Bearer ' + getToken());
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(body);
      else reject(new Error(body.detail || 'Tải lên lỗi ' + xhr.status));
    };
    xhr.onerror = () => reject(new Error('Mất kết nối mạng'));
    xhr.send(fd);
  });
}

// ------------------------------------------------------------------ IndexedDB (lưu bản ghi trên máy)
const idb = new Promise((resolve, reject) => {
  const req = indexedDB.open('bienban', 1);
  req.onupgradeneeded = () => {
    const db = req.result;
    db.createObjectStore('recs', { keyPath: 'recId' });
    db.createObjectStore('chunks', { autoIncrement: true }).createIndex('recId', 'recId');
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function tx(stores, mode, fn) {
  const db = await idb;
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode);
    let out;
    Promise.resolve(fn(t)).then((v) => { out = v; });
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

const recs = {
  put: (rec) => tx(['recs'], 'readwrite', (t) => { t.objectStore('recs').put(rec); }),
  all: () => tx(['recs'], 'readonly', (t) => reqP(t.objectStore('recs').getAll())),
  addChunk: (recId, blob) => tx(['chunks'], 'readwrite', (t) => { t.objectStore('chunks').add({ recId, blob }); }),
  async blob(rec) {
    const chunks = await tx(['chunks'], 'readonly', (t) => reqP(t.objectStore('chunks').index('recId').getAll(rec.recId)));
    return new Blob(chunks.map((c) => c.blob), { type: rec.mime });
  },
  remove: (recId) => tx(['recs', 'chunks'], 'readwrite', async (t) => {
    t.objectStore('recs').delete(recId);
    const keys = await reqP(t.objectStore('chunks').index('recId').getAllKeys(recId));
    keys.forEach((k) => t.objectStore('chunks').delete(k));
  }),
};

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ------------------------------------------------------------------ router
let cleanup = null;
async function route() {
  if (cleanup) { cleanup(); cleanup = null; }
  const h = location.hash.replace(/^#\/?/, '');
  $back.hidden = h === '' || h === 'budget';
  window.scrollTo(0, 0);
  try {
    if (!getToken() && h !== 'settings') return go('settings');
    if (h === '') await home();
    else if (h === 'record') await recordScreen();
    else if (h === 'settings') await settings();
    else if (h === 'budget') await budgetScreen();
    else if (h.startsWith('m/')) await meeting(h.slice(2));
    else go('');
  } catch (e) {
    $view.innerHTML = `<div class="card err">${esc(e.message)}</div>`;
  }
}
addEventListener('hashchange', route);

// ------------------------------------------------------------------ màn hình: trang chủ
const tabs = (active) => `<nav class="tabs no-print">
    <a href="#/" class="${active === 'meetings' ? 'on' : ''}">📋 Cuộc họp</a>
    <a href="#/budget" class="${active === 'budget' ? 'on' : ''}">💰 Quản trị ngân sách</a></nav>`;

function budgetCard(b) {
  if (!b) return '';
  const pct = b.budget_usd > 0 ? Math.max(0, b.remaining_usd / b.budget_usd) : 0;
  const color = pct > 0.3 ? 'var(--ok)' : pct > 0.1 ? 'var(--warn)' : 'var(--accent)';
  return `<div class="card">
    <div class="muted">Ngân sách còn lại</div>
    <div class="big" style="color:${color}">${usd(b.remaining_usd)} <span class="muted">≈ ${vnd(b.remaining_usd, b.usd_vnd)}</span></div>
    <div class="bar"><div style="width:${pct * 100}%;background:${color}"></div></div>
    <div class="muted">Đã dùng ${usd(b.spent_usd)} / ${usd(b.budget_usd)} · Tháng này ${usd(b.spent_this_month_usd)}</div>
  </div>`;
}

async function home() {
  $title.textContent = 'Trợ lý cuộc họp';
  $view.innerHTML = tabs('meetings') + `<button class="btn danger" id="rec">●&nbsp; Bắt đầu ghi âm cuộc họp</button>
    <div id="pending"></div>
    <h2 style="margin-top:16px">Cuộc họp gần đây</h2><div id="list"><div class="spinner"></div></div>`;
  document.getElementById('rec').onclick = () => go('record');
  await renderPending();

  const load = async () => {
    const list = await api('/meetings');
    const el = document.getElementById('list');
    if (!el) return;
    el.innerHTML = list.length ? list.map((m) => {
      const cls = m.status === 'done' ? 'status-done' : m.status === 'failed' ? 'status-failed' : 'status-run';
      const st = ['done', 'failed'].includes(m.status) ? STATUS[m.status] : m.progress || STATUS[m.status];
      return `<div class="card item" data-id="${esc(m.id)}">
        <div style="font-weight:600">${esc(m.title || 'Cuộc họp')}</div>
        <div class="muted">${viDate(m.meeting_date)} · ${dur(m.duration_sec)}</div>
        <div class="${cls}">${esc(st)}</div></div>`;
    }).join('') : '<div class="muted">Chưa có cuộc họp nào.</div>';
    el.querySelectorAll('.item').forEach((c) => (c.onclick = () => go('m/' + c.dataset.id)));
  };
  await load();
  const t = setInterval(() => load().catch(() => {}), 8000);
  cleanup = () => clearInterval(t);
}

async function renderPending() {
  const box = document.getElementById('pending');
  const list = (await recs.all()).filter((r) => r.recId !== activeRecId);
  box.innerHTML = list.map((r) => `<div class="card notice" data-id="${r.recId}">
      <h2>Chưa tải lên: ${esc(r.title || 'Cuộc họp')}</h2>
      <div class="muted">${viDate(r.date)} · ${dur(r.durationSec)}${r.status === 'recording' ? ' · (bị ngắt khi đang ghi)' : ''}</div>
      <div class="muted up-progress"></div>
      <button class="btn up">Tải lên &amp; tạo biên bản</button>
      <div class="row"><button class="btn secondary dl">Lưu file ghi âm</button><button class="btn secondary del">Xoá</button></div>
    </div>`).join('');
  box.querySelectorAll('.card').forEach((card) => {
    const r = list.find((x) => x.recId === card.dataset.id);
    card.querySelector('.up').onclick = async (e) => {
      e.target.disabled = true;
      try {
        const id = await uploadRec(r, (p) => (card.querySelector('.up-progress').textContent = `Đang tải lên… ${p}%`));
        go('m/' + id);
      } catch (err) { alert('Tải lên thất bại: ' + err.message); e.target.disabled = false; }
    };
    card.querySelector('.dl').onclick = async () => downloadBlob(await recs.blob(r), `ghi-am-${r.date}.${r.ext}`);
    card.querySelector('.del').onclick = async () => {
      if (confirm('Xoá bản ghi này khỏi máy? Không thể khôi phục.')) { await recs.remove(r.recId); renderPending(); }
    };
  });
}

async function uploadRec(r, onProgress) {
  const blob = await recs.blob(r);
  if (!blob.size) throw new Error('Bản ghi rỗng');
  const { id } = await uploadAudio(blob, `rec.${r.ext}`,
    { title: r.title, participants: r.participants, meeting_date: r.date }, onProgress);
  await recs.remove(r.recId);
  return id;
}

// ------------------------------------------------------------------ màn hình: ghi âm
let activeRecId = null;

function pickMime() {
  const opts = [['audio/mp4', 'm4a'], ['audio/webm;codecs=opus', 'webm'], ['audio/webm', 'webm'], ['audio/ogg;codecs=opus', 'ogg']];
  for (const [m, ext] of opts) if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return { mime: m, ext };
  return { mime: '', ext: 'webm' };
}

async function recordScreen() {
  $title.textContent = 'Ghi âm cuộc họp';
  if (!window.MediaRecorder || !navigator.mediaDevices) {
    $view.innerHTML = `<div class="card err">Trình duyệt này không hỗ trợ ghi âm. Trên iPhone/iPad hãy dùng Safari (iOS 14.5 trở lên).</div>`;
    return;
  }
  $view.innerHTML = `<div class="card">
      <label>Chủ đề cuộc họp (không bắt buộc)</label>
      <input id="t" placeholder="VD: Họp kế hoạch Q1">
      <label>Người tham dự — giúp AI nhận đúng tên (không bắt buộc)</label>
      <textarea id="p" placeholder="VD: Anh Minh (PM), Chị Lan (Kế toán), Tuấn"></textarea>
      <div class="muted" style="margin-bottom:12px">Mẹo: đề nghị mọi người tự giới thiệu tên ở đầu buổi họp.</div>
      <button class="btn danger" id="start">●&nbsp; Bắt đầu ghi âm</button>
    </div>
    <div class="card notice muted"><b>Lưu ý trên iPhone/iPad:</b> giữ màn hình sáng và để trang này mở trong suốt cuộc họp
    (không khoá máy, không chuyển sang app khác) — Safari sẽ dừng micro nếu trang bị ẩn. Nên cắm sạc khi họp lâu.</div>`;
  document.getElementById('start').onclick = () =>
    startRecording(document.getElementById('t').value.trim(), document.getElementById('p').value.trim());
}

async function startRecording(title, participants) {
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (e) {
    alert('Không truy cập được micro. Hãy cho phép quyền Micro cho trang này (Safari: biểu tượng "Aa" → Cài đặt trang web).');
    return;
  }
  const { mime, ext } = pickMime();
  const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32000 });
  const rec = { recId: Date.now().toString(36), title, participants, date: todayIso(), mime: recorder.mimeType || mime,
    ext, durationSec: 0, status: 'recording', startedAt: new Date().toISOString() };
  activeRecId = rec.recId;
  await recs.put(rec);

  let elapsed = 0, lastTick = Date.now(), paused = false, wakeLock = null, stopped = false;
  const writes = [];
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) writes.push(recs.addChunk(rec.recId, e.data)); };

  const lock = async () => { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {} };
  const onVis = () => { if (document.visibilityState === 'visible' && !stopped) lock(); };
  document.addEventListener('visibilitychange', onVis);
  const onUnload = (e) => { if (!stopped) { e.preventDefault(); e.returnValue = ''; } };
  addEventListener('beforeunload', onUnload);
  await lock();
  const $gear = document.getElementById('gear');
  $back.hidden = true; $gear.hidden = true; // không rời màn hình khi đang ghi

  recorder.start(5000); // cứ 5 giây lưu một đoạn vào máy

  $view.innerHTML = `<div class="card center" style="padding:32px 16px">
      <div id="st" class="rec-dot">● ĐANG GHI ÂM</div>
      <div class="timer" id="tm">00:00</div>
      <div>${esc(title)}</div>
      <div class="muted" id="warn" style="margin-top:8px">Giữ màn hình sáng, không chuyển app.</div>
    </div>
    <button class="btn secondary" id="pause">Tạm dừng</button>
    <button class="btn danger" id="stop">■&nbsp; Kết thúc &amp; tạo biên bản</button>`;
  const $tm = document.getElementById('tm'), $st = document.getElementById('st');

  const tick = setInterval(() => {
    const now = Date.now();
    if (!paused) elapsed += (now - lastTick) / 1000;
    lastTick = now;
    $tm.textContent = dur(elapsed);
    if (Math.floor(elapsed) % 10 === 0) { rec.durationSec = elapsed; recs.put(rec); }
  }, 500);

  stream.getAudioTracks()[0].onended = () => {
    const w = document.getElementById('warn');
    if (w && !stopped) { w.className = 'err'; w.textContent = '⚠ Micro bị ngắt (máy khoá/chuyển app?). Phần đã ghi vẫn được lưu — bấm Kết thúc để tạo biên bản.'; }
  };

  document.getElementById('pause').onclick = (e) => {
    paused = !paused;
    if (paused) { recorder.pause(); $st.textContent = '❚❚ TẠM DỪNG'; $st.className = 'status-run'; e.target.textContent = 'Tiếp tục'; }
    else { recorder.resume(); $st.textContent = '● ĐANG GHI ÂM'; $st.className = 'rec-dot'; e.target.textContent = 'Tạm dừng'; }
  };

  const finish = async () => {
    stopped = true;
    clearInterval(tick);
    $gear.hidden = false;
    document.removeEventListener('visibilitychange', onVis);
    removeEventListener('beforeunload', onUnload);
    try { wakeLock?.release(); } catch {}
    if (recorder.state !== 'inactive') {
      await new Promise((r) => { recorder.onstop = r; recorder.stop(); });
    }
    stream.getTracks().forEach((t) => t.stop());
    await Promise.all(writes);
    rec.durationSec = elapsed; rec.status = 'pending';
    await recs.put(rec);
    activeRecId = null;

    $view.innerHTML = `<div class="card"><h2 id="up">Đang tải bản ghi lên… 0%</h2>
      <div class="bar"><div id="upbar" style="width:0;background:var(--primary)"></div></div>
      <div class="muted">Vui lòng giữ trang này mở cho đến khi xong.</div></div>`;
    try {
      const id = await uploadRec(rec, (p) => {
        document.getElementById('up').textContent = `Đang tải bản ghi lên… ${p}%`;
        document.getElementById('upbar').style.width = p + '%';
      });
      location.replace('#/m/' + id);
    } catch (e) {
      alert(`Chưa tải lên được: ${e.message}\n\nBản ghi đã được lưu trên máy. Bạn có thể tải lên lại ở màn hình chính.`);
      location.replace('#/');
    }
  };
  document.getElementById('stop').onclick = () => { if (confirm('Kết thúc cuộc họp và tạo biên bản?')) finish(); };
  cleanup = () => { if (!stopped) finish(); };
}

// ------------------------------------------------------------------ màn hình: biên bản
async function fetchFile(id, kind) {
  const res = await api(`/meetings/${id}/${kind}`);
  return res.blob();
}

function minutesHtml(m) {
  const mn = m.minutes;
  const list = (arr) => `<ul>${arr.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  return `<div class="card">
      <div class="doc-title">BIÊN BẢN CUỘC HỌP</div>
      ${titleBlock(m)}
      <div class="kv"><b>Ngày họp</b><span>${viDate(m.meeting_date)}</span></div>
      <div class="kv"><b>Thời lượng</b><span>${dur(m.duration_sec)}</span></div>
      <div class="kv"><b>Thành phần</b><span>${esc(mn.participants.map((p) => p.name + (p.role ? ` (${p.role})` : '')).join('\n'))}</span></div>
    </div>
    <div class="card"><h2>I. Tóm tắt</h2><div>${esc(mn.summary)}</div></div>
    <div class="card"><h2>II. Nội dung chia sẻ</h2>${mn.shared_info.map((t, i) => `<div class="topic">
        <b>${i + 1}. ${esc(t.topic)}</b>
        ${t.contributions.map((c) => `<div class="speaker">▸ ${esc(c.speaker)}</div>${list(c.points)}`).join('')}
      </div>`).join('')}</div>
    ${mn.decisions?.length ? `<div class="card"><h2>III. Quyết định / thống nhất</h2>${list(mn.decisions)}</div>` : ''}
    <div class="card"><h2>IV. Hành động tiếp theo</h2>
      ${mn.action_items.length ? `<div class="tbl-wrap"><table>
        <tr><th style="width:44px">STT</th><th>Hành động</th><th>Mô tả</th><th>PIC</th><th style="width:100px">Deadline</th></tr>
        ${mn.action_items.map((a) => `<tr><td>${esc(a.no)}</td><td>${esc(a.title)}</td><td>${esc(a.description)}</td>
          <td>${esc(a.pic)}</td><td>${esc(a.deadline)}</td></tr>`).join('')}
      </table></div>` : '<div class="muted">Không có hành động nào.</div>'}
    </div>
    ${mn.open_issues?.length ? `<div class="card"><h2>V. Vấn đề còn bỏ ngỏ</h2>${list(mn.open_issues)}</div>` : ''}
    <div class="copyright">${esc(m.copyright)}</div>`;
}

function titleBlock(m) {
  return `<div class="doc-sub"><span id="ttl">${esc(m.minutes?.title || m.title || 'Cuộc họp')}</span>
    <button class="icon-btn no-print" id="editTitle" title="Sửa chủ đề" aria-label="Sửa chủ đề">✎</button></div>
    <div id="titleForm" class="no-print" hidden>
      <textarea id="ttlInput" style="min-height:60px"></textarea>
      <div class="row"><button class="btn secondary" id="ttlCancel">Huỷ</button><button class="btn" id="ttlSave">Lưu chủ đề</button></div>
    </div>`;
}

async function meeting(id) {
  $title.textContent = 'Biên bản';
  $view.innerHTML = '<div class="spinner" style="margin-top:40px"></div>';
  let timer = null, showTx = false;
  cleanup = () => clearTimeout(timer);

  const render = async () => {
    const [m, b] = await Promise.all([api('/meetings/' + id), api('/budget')]);
    const processing = !['done', 'failed'].includes(m.status);
    $view.innerHTML = `
      ${!m.minutes ? `<div class="card no-print">${titleBlock(m)}</div>` : ''}
      ${processing ? `<div class="card center"><div class="spinner"></div><div>${esc(m.progress || STATUS[m.status])}</div>
        <div class="muted">Cuộc họp 1 giờ thường mất 2–5 phút. Có thể đóng trang, máy chủ vẫn xử lý.</div></div>` : ''}
      ${m.status === 'failed' ? `<div class="card" style="border-color:var(--accent)"><h2 class="err">Xử lý lỗi</h2>
        <div class="muted">${esc(m.error)}</div><button class="btn" id="retry">Thử lại</button></div>` : ''}
      ${m.minutes ? minutesHtml(m) + `
        <div class="no-print">
          <h2 style="margin-top:16px">Chia sẻ biên bản</h2>
          <button class="btn" id="email">✉︎&nbsp; Gửi qua email</button>
          <div id="emailBox"></div>
          <div class="row"><button class="btn secondary" id="dlDocx">⬇︎ Tải Word</button>
            <button class="btn secondary" id="print">⎙ In / Lưu PDF</button></div>
          <div class="row"><button class="btn secondary" id="share">Chia sẻ…</button>
            <button class="btn secondary" id="copy">Sao chép văn bản</button></div>
        </div>` : ''}
      <div class="no-print">
        ${m.transcript ? `<button class="btn secondary" id="tx">${showTx ? 'Ẩn' : 'Xem'} bản ghi lời thoại</button>
          ${showTx ? `<div class="card"><pre class="transcript">${esc(m.transcript)}</pre></div>` : ''}
          ${!processing ? `<button class="btn secondary" id="regen">Soạn lại biên bản (tốn thêm ~$0.02)</button>` : ''}` : ''}
        <a class="muted" href="#/budget" style="display:block;margin:12px 0;text-align:center">
          Chi phí xử lý: ${usd(m.cost_usd)} · Ngân sách còn lại: ${usd(b.remaining_usd)} — xem Quản trị ngân sách ›</a>
        ${!processing ? `<button class="btn danger" id="del">Xoá cuộc họp</button>` : ''}
      </div>`;

    const on = (sel, fn) => { const el = document.getElementById(sel); if (el) el.onclick = fn; };
    const busy = (fn) => async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try { await fn(); } catch (err) { alert(err.message); } finally { btn.disabled = false; }
    };
    const filename = `bien-ban-${m.meeting_date}-${id}`;

    on('retry', busy(async () => { await api(`/meetings/${id}/retry`, { method: 'POST' }); render(); }));
    on('regen', busy(async () => { await api(`/meetings/${id}/regenerate`, { method: 'POST' }); render(); }));
    on('tx', () => { showTx = !showTx; render(); });
    on('print', () => window.print());
    on('editTitle', () => {
      document.getElementById('titleForm').hidden = false;
      const inp = document.getElementById('ttlInput');
      inp.value = m.minutes?.title || m.title || ''; inp.focus();
    });
    on('ttlCancel', () => { document.getElementById('titleForm').hidden = true; });
    on('ttlSave', busy(async () => {
      const title = document.getElementById('ttlInput').value.trim();
      if (!title) throw new Error('Chủ đề không được để trống');
      await api('/meetings/' + id, { method: 'PATCH', body: JSON.stringify({ title }) });
      toast('Đã cập nhật chủ đề'); render();
    }));
    on('dlDocx', busy(async () => downloadBlob(await fetchFile(id, 'docx'), filename + '.docx')));
    on('copy', busy(async () => {
      const text = await (await fetchFile(id, 'markdown')).text();
      await navigator.clipboard.writeText(text);
      toast('Đã sao chép biên bản');
    }));
    on('share', busy(async () => {
      const blob = await fetchFile(id, 'docx');
      const file = new File([blob], filename + '.docx', { type: blob.type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: 'Biên bản: ' + (m.minutes.title || '') }); }
        catch (e) { if (e.name !== 'AbortError') throw e; }
      } else {
        downloadBlob(blob, filename + '.docx');
        toast('Trình duyệt không hỗ trợ chia sẻ — đã tải file về.');
      }
    }));
    on('email', () => emailForm(m, b));
    on('del', busy(async () => {
      if (!confirm('Xoá cuộc họp? Biên bản và file ghi âm trên máy chủ sẽ bị xoá.')) return;
      await api('/meetings/' + id, { method: 'DELETE' });
      go('');
    }));

    if (processing) timer = setTimeout(() => render().catch(() => {}), 4000);
  };
  await render();
}

function emailForm(m, b) {
  const enabled = b.email_enabled;
  const box = document.getElementById('emailBox');
  const saved = localStorage.getItem('lastEmails') || '';
  if (!enabled) {
    // Server chưa cấu hình SMTP -> mở ứng dụng Mail của máy với nội dung tóm tắt
    const mn = m.minutes;
    const lines = [`Biên bản cuộc họp: ${mn.title} (${viDate(m.meeting_date)})`, '', mn.summary, '', 'HÀNH ĐỘNG TIẾP THEO:',
      ...mn.action_items.map((a) => `${a.no}. ${a.title} — PIC: ${a.pic} — Deadline: ${a.deadline}`),
      '', '(Đính kèm file Word: bấm "Tải Word" rồi đính kèm vào email này.)'];
    location.href = `mailto:?subject=${encodeURIComponent('Biên bản: ' + mn.title)}&body=${encodeURIComponent(lines.join('\n'))}`;
    return;
  }
  box.innerHTML = `<div class="card">
      <div class="muted" style="margin-bottom:8px">Gửi từ: <b>${esc(b.email_from)}</b></div>
      <label>Gửi tới (nhiều địa chỉ cách nhau bằng dấu phẩy)</label>
      <input id="to" type="email" multiple inputmode="email" autocomplete="email" value="${esc(saved)}" placeholder="a@congty.com, b@congty.com">
      <label>Lời nhắn (không bắt buộc)</label>
      <textarea id="note" placeholder="Gửi anh chị biên bản cuộc họp hôm nay."></textarea>
      <button class="btn" id="send">Gửi (kèm file Word)</button>
    </div>`;
  document.getElementById('send').onclick = async (e) => {
    const to = document.getElementById('to').value.split(/[,;\s]+/).filter(Boolean);
    if (!to.length) return alert('Nhập ít nhất một địa chỉ email');
    e.target.disabled = true; e.target.textContent = 'Đang gửi…';
    try {
      await api(`/meetings/${m.id}/email`, { method: 'POST', body: JSON.stringify({ to, note: document.getElementById('note').value }) });
      localStorage.setItem('lastEmails', to.join(', '));
      box.innerHTML = '';
      toast('Đã gửi biên bản tới ' + to.join(', '), 4000);
    } catch (err) {
      alert(err.message); e.target.disabled = false; e.target.textContent = 'Gửi (kèm file Word)';
    }
  };
}

// ------------------------------------------------------------------ màn hình: cài đặt
async function settings() {
  $title.textContent = 'Cài đặt';
  $view.innerHTML = `<div class="card">
      <h2>Mã truy cập</h2>
      <label>Nhập APP_TOKEN (chỉ cần nhập một lần trên mỗi máy)</label>
      <input id="tk" type="password" autocomplete="off" autocapitalize="off" value="${esc(getToken())}">
      <button class="btn" id="save">Lưu &amp; kiểm tra kết nối</button>
    </div>
    <div id="info"></div>
    <div class="card muted"><b>Dùng như app:</b> trên iPhone/iPad mở trang này bằng Safari → nút Chia sẻ ⬆︎ →
      <b>Thêm vào MH chính</b>. Trên Android (Chrome): menu ⋮ → <b>Thêm vào màn hình chính</b>.</div>`;
  const showInfo = async () => {
    const b = await api('/budget');
    document.getElementById('info').innerHTML = `<div class="card muted">
      Model: ${esc(b.transcribe_model)} (chép lời) · ${esc(b.minutes_model)} (biên bản)<br>
      Email: ${b.email_enabled ? 'gửi từ <b>' + esc(b.email_from) + '</b>' : 'chưa cấu hình mật khẩu ứng dụng Gmail (dùng ứng dụng Mail của máy)'}</div>`;
  };
  document.getElementById('save').onclick = async () => {
    localStorage.setItem('token', document.getElementById('tk').value.trim());
    try { await showInfo(); toast('Kết nối thành công'); setTimeout(() => go(''), 800); }
    catch (e) { alert('Không kết nối được: ' + e.message); }
  };
  if (getToken()) showInfo().catch(() => {});
}

// ------------------------------------------------------------------ màn hình: quản trị ngân sách
async function budgetScreen() {
  $title.textContent = 'Quản trị ngân sách';
  $view.innerHTML = tabs('budget') + '<div id="bc"><div class="spinner"></div></div>';
  const render = async () => {
    const [b, list] = await Promise.all([api('/budget'), api('/meetings')]);
    const r = b.usd_vnd;
    const audioSec = list.reduce((a, m) => a + (m.duration_sec || 0), 0);
    const listSpent = list.reduce((a, m) => a + (m.cost_usd || 0), 0);
    const perHour = audioSec > 0 ? listSpent / (audioSec / 3600) : 0;
    document.getElementById('bc').innerHTML = budgetCard(b) + `
      <div class="card">
        <div class="row" style="flex-wrap:wrap">
          <div><div class="muted">Số cuộc họp</div><div class="big" style="font-size:20px">${list.length}</div></div>
          <div><div class="muted">Tổng thời lượng</div><div class="big" style="font-size:20px">${dur(audioSec)}</div></div>
          <div><div class="muted">Chi phí TB / giờ họp</div><div class="big" style="font-size:20px">${usd(perHour)}</div></div>
        </div>
      </div>
      <div class="card"><h2>Chi phí theo từng biên bản</h2>
        <div class="tbl-wrap"><table class="cost">
          <tr><th>Ngày</th><th>Cuộc họp</th><th>Thời lượng</th><th style="text-align:right">USD</th><th style="text-align:right">VND</th></tr>
          ${list.map((m) => `<tr class="item" data-id="${esc(m.id)}"><td>${viDate(m.meeting_date)}</td>
            <td>${esc(m.title || 'Cuộc họp')}${['done', 'failed'].includes(m.status) ? '' : ' <span class="status-run">(đang xử lý)</span>'}</td>
            <td>${dur(m.duration_sec)}</td><td class="num">${usd(m.cost_usd)}</td><td class="num">${vnd(m.cost_usd, r)}</td></tr>
            <tr class="detail" id="d-${esc(m.id)}" hidden><td colspan="5"></td></tr>`).join('')}
          ${b.deleted_spent_usd > 0 ? `<tr><td></td><td class="muted">Các cuộc họp đã xoá</td><td></td>
            <td class="num">${usd(b.deleted_spent_usd)}</td><td class="num">${vnd(b.deleted_spent_usd, r)}</td></tr>` : ''}
          <tr class="total"><td></td><td>Tổng cộng</td><td>${dur(audioSec)}</td>
            <td class="num">${usd(b.spent_usd)}</td><td class="num">${vnd(b.spent_usd, r)}</td></tr>
        </table></div>
        <div class="muted" style="margin-top:6px">Bấm vào một dòng để xem chi tiết từng lần gọi API.</div>
      </div>
      <div class="card">
        <h2>Đặt tổng ngân sách (USD)</h2>
        <input id="nb" inputmode="decimal" placeholder="${b.budget_usd}">
        <button class="btn secondary" id="setb">Cập nhật ngân sách</button>
        <div class="muted">Tỷ giá quy đổi: 1 USD = ${Number(r).toLocaleString('vi-VN')} ₫ · Model: ${esc(b.transcribe_model)} / ${esc(b.minutes_model)}</div>
      </div>`;
    document.querySelectorAll('tr.item').forEach((tr) => (tr.onclick = async () => {
      const d = document.getElementById('d-' + tr.dataset.id);
      if (!d.hidden) { d.hidden = true; return; }
      d.hidden = false; d.firstElementChild.innerHTML = '<span class="muted">Đang tải…</span>';
      const m = await api('/meetings/' + tr.dataset.id);
      d.firstElementChild.innerHTML = (m.cost_detail || []).map((c) =>
        `<div class="muted">${esc(c.step)} · ${esc(c.model)} · ${(c.audio_tokens || 0).toLocaleString('vi-VN')} token audio, ${(c.text_tokens || 0).toLocaleString('vi-VN')} token chữ, ${(c.output_tokens || 0).toLocaleString('vi-VN')} token ra: <b>${usd(c.usd)}</b></div>`).join('')
        + `<a href="#/m/${esc(m.id)}">Mở biên bản ›</a>`;
    }));
    document.getElementById('setb').onclick = async () => {
      const v = parseFloat(document.getElementById('nb').value.replace(',', '.'));
      if (!(v >= 0)) return alert('Số không hợp lệ');
      await api('/budget', { method: 'PUT', body: JSON.stringify({ budget_usd: v }) });
      toast('Đã cập nhật ngân sách'); render();
    };
  };
  await render();
}

route();
