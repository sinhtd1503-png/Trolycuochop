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
const STATUS = { review: '📝 Chờ rà soát & phê duyệt', recording: 'Đang ghi âm', queued: 'Đang chờ', transcribing: 'Đang chép lời', writing: 'Đang soạn biên bản', done: 'Hoàn tất', failed: 'Lỗi' };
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
    let detail = null;
    try { detail = (await res.json()).detail; } catch {}
    const err = new Error((detail && (detail.message || (typeof detail === 'string' ? detail : ''))) || 'Lỗi ' + res.status);
    err.status = res.status; err.detail = detail;
    throw err;
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : res;
}

// Tải file lên kèm tiến độ (fetch không báo được tiến độ upload)
function xhrUpload(method, url, fields, blob, filename, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    Object.entries(fields).forEach(([k, v]) => fd.append(k, v));
    fd.append('audio', blob, filename);
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.setRequestHeader('Authorization', 'Bearer ' + getToken());
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
      const d = body.detail;
      const err = new Error((d && (d.message || (typeof d === 'string' ? d : ''))) || 'Tải lên lỗi ' + xhr.status);
      err.status = xhr.status;
      reject(err);
    };
    xhr.onerror = () => reject(new Error('Mất kết nối mạng'));
    xhr.ontimeout = () => reject(new Error('Hết thời gian chờ mạng'));
    xhr.send(fd);
  });
}
const uploadAudio = (blob, filename, fields, onProgress) => xhrUpload('POST', '/meetings', fields, blob, filename, onProgress);

// ------------------------------------------------------------------ IndexedDB (lưu bản ghi trên máy)
const idb = new Promise((resolve, reject) => {
  const req = indexedDB.open('bienban', 2);
  req.onupgradeneeded = (e) => {
    const db = req.result;
    if (e.oldVersion < 1) {
      db.createObjectStore('recs', { keyPath: 'recId' });
      db.createObjectStore('chunks', { autoIncrement: true }).createIndex('recId', 'recId');
    }
    if (e.oldVersion < 2) req.transaction.objectStore('chunks').createIndex('recSeq', ['recId', 'seq']);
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
  put: (rec) => tx(['recs'], 'readwrite', (t) => { t.objectStore('recs').put(JSON.parse(JSON.stringify(rec))); }),
  all: () => tx(['recs'], 'readonly', (t) => reqP(t.objectStore('recs').getAll())),
  addChunk: (recId, seq, blob) => tx(['chunks'], 'readwrite', (t) => { t.objectStore('chunks').add({ recId, seq, blob }); }),
  async blob(rec) { // bản ghi kiểu cũ (một file)
    const chunks = await tx(['chunks'], 'readonly', (t) => reqP(t.objectStore('chunks').index('recId').getAll(rec.recId)));
    return new Blob(chunks.map((c) => c.blob), { type: rec.mime });
  },
  async segBlob(rec, seq) {
    const chunks = await tx(['chunks'], 'readonly', (t) => reqP(t.objectStore('chunks').index('recSeq').getAll([rec.recId, seq])));
    return new Blob(chunks.map((c) => c.blob), { type: rec.mime });
  },
  dropSeg: (recId, seq) => tx(['chunks'], 'readwrite', async (t) => {
    const keys = await reqP(t.objectStore('chunks').index('recSeq').getAllKeys([recId, seq]));
    keys.forEach((k) => t.objectStore('chunks').delete(k));
  }),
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
    else if (h === 'upload') await uploadScreen();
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
    <button class="btn secondary" id="upl">⬆︎&nbsp; Tải file ghi âm lên (m4a, mp3, wav…)</button>
    <div id="pending"></div>
    <h2 style="margin-top:16px">Cuộc họp gần đây</h2><div id="list"><div class="spinner"></div></div>`;
  document.getElementById('rec').onclick = () => go('record');
  document.getElementById('upl').onclick = () => go('upload');
  await renderPending();

  const load = async () => {
    const list = await api('/meetings');
    const el = document.getElementById('list');
    if (!el) return;
    el.innerHTML = list.length ? list.map((m) => {
      const cls = m.status === 'done' ? 'status-done' : m.status === 'failed' ? 'status-failed' : 'status-run';
      const st = ['done', 'failed', 'review'].includes(m.status) ? STATUS[m.status] : m.progress || STATUS[m.status];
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
  if (!box) return;
  const list = (await recs.all()).filter((r) => r.recId !== activeRecId);
  box.innerHTML = list.map((r) => {
    const live = r.kind === 'live';
    const segs = live ? r.segments.filter((x) => !x.empty) : [];
    const up = segs.filter((x) => x.uploaded).length;
    return `<div class="card notice" data-id="${r.recId}">
      <h2>Chưa tạo biên bản: ${esc(r.title || 'Cuộc họp')}</h2>
      <div class="muted">${viDate(r.date)} · ${dur(live ? r.activeSec : r.durationSec)}
        ${r.status === 'recording' ? ' · bị ngắt khi đang ghi' : ''}
        ${live ? ` · đã lưu lên máy chủ ${up}/${segs.length} đoạn` : ''}</div>
      <div class="muted up-progress"></div>
      <button class="btn up">Tải lên &amp; tạo biên bản</button>
      <div class="row"><button class="btn secondary dl">Lưu file ghi âm</button><button class="btn secondary del">Xoá</button></div>
    </div>`;
  }).join('');
  box.querySelectorAll('.card').forEach((card) => {
    const r = list.find((x) => x.recId === card.dataset.id);
    const $p = card.querySelector('.up-progress');
    card.querySelector('.up').onclick = async (e) => {
      e.target.disabled = true;
      try {
        const id = r.kind === 'live'
          ? await finishLive(r, (t) => ($p.textContent = t))
          : await uploadRec(r, (p) => ($p.textContent = `Đang tải lên… ${p}%`));
        go('m/' + id);
      } catch (err) { alert('Chưa tải lên được: ' + err.message); e.target.disabled = false; }
    };
    card.querySelector('.dl').onclick = async () => {
      if (r.kind !== 'live') return downloadBlob(await recs.blob(r), `ghi-am-${r.date}.${r.ext}`);
      const left = r.segments.filter((x) => !x.uploaded);
      if (!left.length) return toast('Các đoạn đã nằm trên máy chủ, trên máy không còn bản nào.');
      for (const sg of left) downloadBlob(await recs.segBlob(r, sg.seq), `ghi-am-${r.date}-doan-${sg.seq}.${r.ext}`);
    };
    card.querySelector('.del').onclick = async () => {
      if (confirm('Xoá bản ghi này khỏi máy? Phần chưa tải lên sẽ mất vĩnh viễn.')) { await recs.remove(r.recId); renderPending(); }
    };
  });
}

async function uploadRec(r, onProgress) { // bản ghi kiểu cũ (một file)
  const blob = await recs.blob(r);
  if (!blob.size) throw new Error('Bản ghi rỗng');
  const { id } = await uploadAudio(blob, `rec.${r.ext}`,
    { title: r.title, participants: r.participants, meeting_date: r.date }, onProgress);
  await recs.remove(r.recId);
  return id;
}

// ------------------------------------------------------------------ màn hình: tải file ghi âm có sẵn lên
async function uploadScreen() {
  $title.textContent = 'Tải file ghi âm lên';
  $view.innerHTML = `<div class="card">
      <label>File ghi âm (m4a, mp3, wav, webm, ogg, aac…)</label>
      <input id="file" type="file" accept="audio/*,.m4a,.mp3,.wav,.webm,.ogg,.oga,.aac,.caf,.mp4,.3gp,.amr,.flac">
      <div class="muted" id="finfo" style="margin:-6px 0 12px"></div>
      <label>Chủ đề cuộc họp (không bắt buộc)</label>
      <input id="t" placeholder="VD: Họp kế hoạch Q1">
      <label>Người tham dự — giúp AI nhận đúng tên (không bắt buộc)</label>
      <textarea id="p" placeholder="VD: Anh Minh (PM), Chị Lan (Kế toán), Tuấn"></textarea>
      <label>Ngày họp</label>
      <input id="d" type="date" value="${todayIso()}">
      <div class="bar" id="bar" hidden><div id="barIn" style="width:0;background:var(--primary)"></div></div>
      <button class="btn" id="go" disabled>Tải lên &amp; tạo biên bản</button>
    </div>
    <div class="card muted"><b>Ghi âm bằng app Ghi âm (Voice Memos) của iPhone/iPad</b> — vẫn ghi khi khoá màn hình:
      mở bản ghi → <b>⋯</b> → <b>Lưu vào Tệp</b> → quay lại đây, bấm chọn file ở trên → <b>Duyệt</b> → chọn file vừa lưu.</div>`;
  const $f = document.getElementById('file'), $go = document.getElementById('go');
  $f.onchange = () => {
    const f = $f.files[0];
    document.getElementById('finfo').textContent = f ? `${f.name} · ${(f.size / 1048576).toFixed(1)} MB` : '';
    $go.disabled = !f;
    if (f && f.size > 300 * 1048576) toast('File lớn hơn 300 MB — máy chủ có thể từ chối.', 5000);
    if (f && !document.getElementById('t').value) document.getElementById('t').value = f.name.replace(/\.[^.]+$/, '');
  };
  $go.onclick = async () => {
    const f = $f.files[0];
    if (!f) return;
    $go.disabled = true; document.getElementById('bar').hidden = false;
    try {
      const { id } = await uploadAudio(f, f.name, {
        title: document.getElementById('t').value.trim(),
        participants: document.getElementById('p').value.trim(),
        meeting_date: document.getElementById('d').value || todayIso(),
      }, (pc) => { $go.textContent = `Đang tải lên… ${pc}%`; document.getElementById('barIn').style.width = pc + '%'; });
      location.replace('#/m/' + id);
    } catch (e) {
      alert('Tải lên thất bại: ' + e.message);
      $go.disabled = false; $go.textContent = 'Tải lên & tạo biên bản';
    }
  };
}

// ------------------------------------------------------------------ màn hình: ghi âm trực tiếp
// Ghi thành từng đoạn ~5 phút; đoạn nào xong là tải lên máy chủ ngay (mất máy/mất mạng cũng chỉ mất tối đa vài giây).
// iPhone/iPad: Safari tắt micro khi chuyển app -> khi quay lại tự ghi tiếp và đánh dấu khoảng bị mất.
const SEGMENT_SEC = Number(localStorage.getItem('segSec')) || 300; // segSec: chỉ dùng khi kiểm thử
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let activeRecId = null;

function pickMime() {
  const opts = [['audio/mp4', 'm4a'], ['audio/webm;codecs=opus', 'webm'], ['audio/webm', 'webm'], ['audio/ogg;codecs=opus', 'ogg']];
  for (const [m, ext] of opts) if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return { mime: m, ext };
  return { mime: '', ext: 'webm' };
}

const getMic = () => navigator.mediaDevices.getUserMedia({
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
});

async function ensureSession(rec) {
  if (rec.meetingId) return rec.meetingId;
  const { id } = await api('/sessions', { method: 'POST',
    body: JSON.stringify({ title: rec.title, participants: rec.participants, meeting_date: rec.date }) });
  rec.meetingId = id;
  await recs.put(rec);
  return id;
}

// Gửi các đoạn đã ghi xong (theo thứ tự) lên máy chủ. Ném lỗi nếu mất mạng — gọi lại sau là gửi tiếp.
async function uploadSegments(rec, onStatus) {
  await ensureSession(rec);
  for (const sg of rec.segments) {
    if (!sg.closed || sg.uploaded) continue;
    const blob = await recs.segBlob(rec, sg.seq);
    if (!blob.size) { // đoạn rỗng: dồn khoảng mất ghi âm sang đoạn kế tiếp
      sg.uploaded = true; sg.empty = true; rec.carryGap = (rec.carryGap || 0) + (sg.gap || 0);
      await recs.put(rec);
      continue;
    }
    const gap = (sg.gap || 0) + (rec.carryGap || 0);
    onStatus && onStatus(`Đang tải đoạn ${sg.seq} lên máy chủ…`);
    await xhrUpload('PUT', `/sessions/${rec.meetingId}/segments/${sg.seq}`,
      { gap_before_sec: gap.toFixed(1), offset_sec: (sg.offset || 0).toFixed(1) }, blob, `seg.${rec.ext}`);
    sg.uploaded = true; rec.carryGap = 0;
    await recs.put(rec);
    await recs.dropSeg(rec.recId, sg.seq); // đã an toàn trên máy chủ -> giải phóng bộ nhớ máy
    onStatus && onStatus();
  }
}

// Kết thúc: gửi nốt các đoạn còn lại rồi yêu cầu máy chủ tạo biên bản. Dùng cả khi khôi phục bản ghi bị ngắt.
async function finishLive(rec, onStatus) {
  rec.segments.forEach((x) => { x.closed = true; }); // dữ liệu trên máy là tất cả những gì còn lại
  rec.status = 'finishing';
  await recs.put(rec);
  for (let i = 0; ; i++) {
    try { await uploadSegments(rec, onStatus); break; } catch (e) {
      if (i >= 4) throw e;
      onStatus && onStatus(`Mạng lỗi (${e.message}), thử lại…`);
      await new Promise((r) => setTimeout(r, 3000 * (i + 1)));
    }
  }
  const seqs = rec.segments.filter((x) => x.uploaded && !x.empty).map((x) => x.seq);
  if (!seqs.length) throw new Error('Bản ghi rỗng — không có âm thanh nào được ghi.');
  onStatus && onStatus('Đang yêu cầu tạo biên bản…');
  try {
    await api(`/sessions/${rec.meetingId}/finish`, { method: 'POST', body: JSON.stringify({ seqs }) });
  } catch (e) {
    if (e.status !== 409) throw e;
    // Máy chủ thiếu đoạn mà máy đã xoá -> tạo biên bản với những gì máy chủ đang có
    await api(`/sessions/${rec.meetingId}/finish`, { method: 'POST', body: JSON.stringify({ seqs, force: true }) });
  }
  await recs.remove(rec.recId);
  return rec.meetingId;
}

async function recordScreen() {
  $title.textContent = 'Ghi âm cuộc họp';
  if (!window.MediaRecorder || !navigator.mediaDevices) {
    $view.innerHTML = `<div class="card err">Trình duyệt này không hỗ trợ ghi âm. Trên iPhone/iPad hãy dùng Safari (iOS 14.5 trở lên),
      hoặc dùng nút <a href="#/upload">Tải file ghi âm lên</a>.</div>`;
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
    <div class="card notice muted"><b>Trên iPhone/iPad:</b> nên để trang này mở suốt buổi họp. Nếu lỡ chuyển app hoặc khoá máy,
      Safari sẽ tắt micro; khi bạn quay lại, trang <b>tự ghi tiếp</b> và đánh dấu khoảng bị mất trong biên bản.
      Phần đã ghi được tải lên máy chủ mỗi 5 phút nên không bị mất.<br>
      Cần ghi khi khoá máy? Dùng app <b>Ghi âm</b> của iOS rồi <a href="#/upload">tải file lên</a>.</div>`;
  document.getElementById('start').onclick = () =>
    startRecording(document.getElementById('t').value.trim(), document.getElementById('p').value.trim());
}

async function startRecording(title, participants) {
  let stream;
  try { stream = await getMic(); } catch (e) {
    alert('Không truy cập được micro. Hãy cho phép quyền Micro cho trang này (Safari: biểu tượng "Aa" → Cài đặt trang web).');
    return;
  }
  const { mime, ext } = pickMime();
  const rec = { recId: Date.now().toString(36), kind: 'live', meetingId: null, title, participants, date: todayIso(),
    mime, ext, status: 'recording', segments: [], gaps: [], activeSec: 0, lostSec: 0, carryGap: 0,
    startedAt: new Date().toISOString() };
  activeRecId = rec.recId;
  await recs.put(rec);
  ensureSession(rec).catch(() => {}); // tạo phiên trên máy chủ ngay (mất mạng thì tạo sau)

  const $gear = document.getElementById('gear');
  $back.hidden = true; $gear.hidden = true; // không rời màn hình khi đang ghi

  $view.innerHTML = `<div class="card center" style="padding:28px 16px">
      <div id="st" class="rec-dot">● ĐANG GHI ÂM</div>
      <div class="timer" id="tm">00:00</div>
      <div>${esc(title)}</div>
      <div class="muted" id="up" style="margin-top:8px">Chưa có đoạn nào tải lên</div>
      <div class="muted" id="wl"></div>
    </div>
    <div id="warn"></div>
    <button class="btn" id="resume" hidden>▶&nbsp; Bật lại micro &amp; ghi tiếp</button>
    <button class="btn secondary" id="pause">Tạm dừng</button>
    <button class="btn danger" id="stop">■&nbsp; Kết thúc &amp; tạo biên bản</button>`;
  const $ = (id) => document.getElementById(id);

  const L = {
    stream, mr: null, paused: false, stopped: false, interruptedAt: null, hiddenAt: null,
    segActive: 0, closing: [], pumping: false, pumpTimer: null, wakeLock: null, lastTick: Date.now(),
  };
  const timeline = () => rec.activeSec + rec.lostSec;

  const showUp = (msg) => {
    const segs = rec.segments.filter((x) => !x.empty);
    const up = segs.filter((x) => x.uploaded).length;
    $('up').textContent = msg || `Đã lưu lên máy chủ: ${up} đoạn · đoạn đang ghi: ${dur(L.segActive)} / ${dur(SEGMENT_SEC)}`;
  };
  const showGaps = () => {
    $('warn').innerHTML = rec.gaps.length ? `<div class="card notice">${rec.gaps.map((g) =>
      `<div>⚠ Mất ghi âm <b>${dur(g.sec)}</b> tại phút ${dur(g.at)} (micro bị ngắt) — đã đánh dấu trong biên bản.</div>`).join('')}</div>` : '';
  };

  // ---- giữ màn hình sáng
  const lock = async () => {
    if (!('wakeLock' in navigator)) { $('wl').textContent = 'Không tự giữ được màn hình sáng — hãy tắt Tự động khoá trong Cài đặt.'; return; }
    try {
      L.wakeLock = await navigator.wakeLock.request('screen');
      $('wl').textContent = '☀︎ Màn hình luôn sáng trong lúc ghi';
      L.wakeLock.addEventListener('release', () => { if (!L.stopped && document.visibilityState === 'visible') lock(); });
    } catch { $('wl').textContent = 'Không giữ được màn hình sáng — hãy tắt Tự động khoá trong Cài đặt.'; }
  };

  // ---- tải các đoạn đã xong lên máy chủ (chạy nền, tự thử lại)
  const pump = async (delay = 0) => {
    if (L.pumping) return;
    L.pumping = true;
    try { await uploadSegments(rec, showUp); showUp(); delay = 0; } catch (e) {
      delay = Math.min(60000, Math.max(5000, delay * 2));
      showUp(`Chưa tải lên được (${e.message}) — sẽ thử lại sau ${Math.round(delay / 1000)}s. Bản ghi vẫn an toàn trên máy.`);
      clearTimeout(L.pumpTimer);
      L.pumpTimer = setTimeout(() => !L.stopped && pump(delay), delay);
    } finally { L.pumping = false; }
  };

  // ---- mở một đoạn ghi mới
  const attachTrack = () => {
    const tr = L.stream.getAudioTracks()[0];
    tr.onended = () => interrupt(L.hiddenAt || Date.now());
    tr.onmute = () => { if (document.visibilityState === 'visible') interrupt(Date.now()); };
    tr.onunmute = () => { if (L.interruptedAt && document.visibilityState === 'visible') resume(); };
  };
  const openSegment = (gap) => {
    const seq = (rec.segments.length ? rec.segments[rec.segments.length - 1].seq : 0) + 1;
    const sg = { seq, offset: timeline(), gap, closed: false, uploaded: false };
    rec.segments.push(sg);
    recs.put(rec);
    const mr = new MediaRecorder(L.stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 32000 });
    const writes = [];
    mr.ondataavailable = (e) => { if (e.data && e.data.size) writes.push(recs.addChunk(rec.recId, seq, e.data)); };
    const closed = new Promise((resolve) => {
      mr.onstop = async () => { await Promise.all(writes); sg.closed = true; await recs.put(rec); resolve(); if (!L.stopped) pump(); };
    });
    mr.onerror = () => interrupt(Date.now());
    L.closing.push(closed);
    mr.start(5000); // cứ 5 giây lưu một mẩu vào máy
    L.mr = mr; L.segActive = 0;
  };
  const closeSegment = () => {
    if (L.mr && L.mr.state !== 'inactive') L.mr.stop();
    L.mr = null;
  };

  // ---- micro bị ngắt / quay lại
  const interrupt = (at) => {
    if (L.stopped || L.interruptedAt) return;
    L.interruptedAt = at;
    L.wasPaused = L.paused;
    closeSegment(); // chốt đoạn đang ghi (dữ liệu đã có không mất)
    $('st').textContent = '⚠ MICRO BỊ NGẮT'; $('st').className = 'err';
    $('resume').hidden = false;
  };
  const resume = async () => {
    if (L.stopped || !L.interruptedAt) return;
    const tr = L.stream.getAudioTracks()[0];
    if (!tr || tr.readyState !== 'live' || tr.muted) {
      try {
        const s2 = await getMic();
        L.stream.getTracks().forEach((t) => t.stop());
        L.stream = s2; attachTrack();
      } catch {
        $('resume').hidden = false; // Safari cần bạn bấm nút để bật lại micro
        return;
      }
    }
    if (!L.interruptedAt) return;
    const lost = L.wasPaused ? 0 : Math.max(0, (Date.now() - L.interruptedAt) / 1000);
    L.interruptedAt = null;
    $('resume').hidden = true;
    if (lost >= 1) { rec.gaps.push({ at: timeline(), sec: lost }); rec.lostSec += lost; showGaps(); }
    if (L.wasPaused) { L.paused = true; setPausedUI(); return; } // đang tạm dừng thì chờ bấm Tiếp tục
    openSegment(lost >= 1 ? lost : 0);
    L.lastTick = Date.now();
    $('st').textContent = '● ĐANG GHI ÂM'; $('st').className = 'rec-dot';
    if (lost >= 1) toast(`Đã ghi tiếp. Mất ${dur(lost)} ghi âm — đã đánh dấu trong biên bản.`, 5000);
    lock();
  };

  const onVis = () => {
    if (L.stopped) return;
    if (document.visibilityState === 'hidden') {
      L.hiddenAt = Date.now();
      // iOS dừng micro khi trang bị ẩn -> chốt đoạn ngay để giữ trọn phần đã ghi
      if (IS_IOS) interrupt(L.hiddenAt);
    } else {
      const tr = L.stream.getAudioTracks()[0];
      if (!L.interruptedAt && (!tr || tr.readyState !== 'live' || (L.mr && L.mr.state === 'inactive'))) interrupt(L.hiddenAt || Date.now());
      L.hiddenAt = null;
      if (L.interruptedAt) resume(); else lock();
    }
  };
  document.addEventListener('visibilitychange', onVis);
  const onUnload = (e) => { if (!L.stopped) { e.preventDefault(); e.returnValue = ''; } };
  addEventListener('beforeunload', onUnload);

  // ---- đồng hồ + xoay đoạn mỗi 5 phút
  const tick = setInterval(() => {
    const now = Date.now(), dt = (now - L.lastTick) / 1000;
    L.lastTick = now;
    if (!L.paused && !L.interruptedAt && L.mr && L.mr.state === 'recording') {
      rec.activeSec += dt; L.segActive += dt;
      if (L.segActive >= SEGMENT_SEC) { closeSegment(); openSegment(0); }
    }
    $('tm').textContent = dur(rec.activeSec);
    if (!L.pumping) showUp();
    if (Math.floor(now / 1000) % 10 === 0) recs.put(rec);
  }, 500);

  const setPausedUI = () => {
    $('st').textContent = '❚❚ TẠM DỪNG'; $('st').className = 'status-run'; $('pause').textContent = 'Tiếp tục';
  };
  $('pause').onclick = () => {
    if (L.interruptedAt) return resume();
    L.paused = !L.paused;
    if (L.paused) { if (L.mr && L.mr.state === 'recording') L.mr.pause(); setPausedUI(); return; }
    if (L.mr && L.mr.state === 'paused') L.mr.resume(); else openSegment(0);
    L.lastTick = Date.now();
    $('st').textContent = '● ĐANG GHI ÂM'; $('st').className = 'rec-dot'; $('pause').textContent = 'Tạm dừng';
  };
  $('resume').onclick = () => resume();

  const finish = async () => {
    if (L.stopped) return;
    L.stopped = true;
    clearInterval(tick); clearTimeout(L.pumpTimer);
    document.removeEventListener('visibilitychange', onVis);
    removeEventListener('beforeunload', onUnload);
    try { L.wakeLock && L.wakeLock.release(); } catch {}
    closeSegment();
    await Promise.all(L.closing);
    L.stream.getTracks().forEach((t) => t.stop());
    activeRecId = null;
    $gear.hidden = false;
    $view.innerHTML = `<div class="card"><h2 id="fin">Đang tải phần cuối lên máy chủ…</h2>
      <div class="muted">Vui lòng giữ trang này mở cho đến khi xong.</div></div>`;
    try {
      const id = await finishLive(rec, (t) => { if (t && $('fin')) $('fin').textContent = t; });
      location.replace('#/m/' + id);
    } catch (e) {
      alert(`Chưa tạo được biên bản: ${e.message}\n\nBản ghi vẫn lưu trên máy. Mở lại màn hình chính và bấm "Tải lên & tạo biên bản".`);
      location.replace('#/');
    }
  };
  $('stop').onclick = () => { if (confirm('Kết thúc cuộc họp và tạo biên bản?')) finish(); };
  cleanup = () => { if (!L.stopped) finish(); };

  attachTrack();
  openSegment(0);
  await lock();
  showUp();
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
    const processing = !['done', 'failed', 'review'].includes(m.status);
    const reviewing = m.status === 'review' && m.minutes;
    $view.innerHTML = `
      ${!m.minutes ? `<div class="card no-print">${titleBlock(m)}</div>` : ''}
      ${processing ? `<div class="card center"><div class="spinner"></div><div>${esc(m.progress || STATUS[m.status])}</div>
        <div class="muted">Cuộc họp 1 giờ thường mất 2–5 phút. Có thể đóng trang, máy chủ vẫn xử lý.</div></div>` : ''}
      ${m.status === 'recording' ? `<div class="card notice no-print"><h2>Đang ghi âm</h2>
        <div class="muted">Đã có ${m.segments_uploaded} đoạn trên máy chủ. Nếu buổi ghi trên thiết bị kia đã bị ngắt hẳn,
        bạn có thể tạo biên bản từ những đoạn đã có.</div>
        <button class="btn" id="forceFinish">Tạo biên bản từ phần đã tải lên</button></div>` : ''}
      ${(m.gaps || []).length ? `<div class="card notice no-print">${m.gaps.map((g) =>
        `<div>⚠ Mất ghi âm <b>${dur(g.sec)}</b> tại phút ${dur(g.at)} (micro bị ngắt khi chuyển app).</div>`).join('')}</div>` : ''}
      ${m.status === 'failed' ? `<div class="card" style="border-color:var(--accent)"><h2 class="err">Xử lý lỗi</h2>
        <div class="muted">${esc(m.error)}</div><button class="btn" id="retry">Thử lại</button></div>` : ''}
      ${reviewing ? `<div class="card notice no-print">
          <h2>📝 Rà soát biên bản trước khi phê duyệt</h2>
          <div class="muted">Đây là <b>bản nháp</b> do AI soạn. Hãy đối chiếu, sửa tên người, số liệu, PIC, deadline… —
            thay đổi được <b>tự động lưu nháp</b>. Biên bản chỉ được lưu chính thức và chia sẻ (email, Word, in) sau khi bấm
            <b>Phê duyệt</b>.</div>
          <div class="muted" style="margin-top:6px">Ngày họp ${viDate(m.meeting_date)} · Thời lượng ${dur(m.duration_sec)} ·
            <span id="saveState">Chưa có thay đổi</span></div>
        </div>
        <div id="rev"></div>
        <div class="review-bar no-print">
          <div class="row"><button class="btn secondary" id="preview">👁 Xem trước</button>
            <button class="btn secondary" id="restoreAi">↺ Khôi phục bản AI</button></div>
          <button class="btn ok" id="approve">✓ Phê duyệt biên bản</button>
        </div>` : ''}
      ${m.minutes && m.status === 'failed' ? minutesHtml(m) : ''}
      ${m.minutes && m.status === 'done' ? `<div class="card no-print approved-bar">
          <span>✓ Đã phê duyệt${m.approved_at ? ' lúc ' + esc(new Date(m.approved_at).toLocaleString('vi-VN')) : ''}</span>
          <button class="linkbtn" id="reopen">Mở lại để chỉnh sửa</button></div>` + minutesHtml(m) + `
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
          ${!processing ? `<button class="btn secondary" id="regen">Cho AI soạn lại từ đầu (tốn thêm ~$0.02)</button>` : ''}` : ''}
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
    on('forceFinish', busy(async () => {
      if (!confirm('Tạo biên bản từ các đoạn đã có trên máy chủ? Phần chưa tải lên sẽ không có trong biên bản.')) return;
      await api(`/sessions/${id}/finish`, { method: 'POST', body: JSON.stringify({ force: true }) });
      render();
    }));
    on('regen', busy(async () => {
      if (!confirm('AI sẽ soạn lại biên bản từ bản ghi lời thoại. Bản đang có (kể cả phần bạn đã sửa) sẽ được thay bằng bản nháp mới cần phê duyệt lại. Tiếp tục?')) return;
      await api(`/meetings/${id}/regenerate`, { method: 'POST' }); render();
    }));
    on('reopen', busy(async () => {
      if (!confirm('Mở lại biên bản để chỉnh sửa? Biên bản sẽ về trạng thái chờ duyệt và tạm thời không chia sẻ được cho đến khi phê duyệt lại.')) return;
      await api(`/meetings/${id}/reopen`, { method: 'POST' }); render();
    }));
    if (reviewing) {
      const ed = mountReview(m);
      cleanup = () => { clearTimeout(timer); ed.flush().catch(() => {}); };
      let previewing = false;
      on('preview', () => {
        previewing = !previewing;
        document.getElementById('preview').textContent = previewing ? '✎ Quay lại sửa' : '👁 Xem trước';
        if (previewing) {
          document.getElementById('rev').innerHTML = `<div class="preview">${minutesHtml({ ...m, minutes: ed.draft })}</div>`;
        } else ed.draw();
        window.scrollTo(0, 0);
      });
      on('restoreAi', () => {
        if (!m.minutes_ai) return toast('Không có bản AI gốc');
        if (!confirm('Bỏ mọi chỉnh sửa và quay về bản AI soạn ban đầu?')) return;
        previewing = false; document.getElementById('preview').textContent = '👁 Xem trước';
        ed.reset(m.minutes_ai);
      });
      on('approve', busy(async () => {
        const d = ed.draft;
        if (!String(d.title || '').trim()) throw new Error('Chủ đề cuộc họp không được để trống.');
        const n = d.action_items.filter((a) => String(a.title || a.description || '').trim()).length;
        if (!confirm(`Phê duyệt biên bản "${d.title}" với ${n} hành động? Sau khi phê duyệt, biên bản được lưu chính thức và có thể chia sẻ.`)) return;
        await ed.flush();
        await api(`/meetings/${id}/approve`, { method: 'POST', body: JSON.stringify({ minutes: d }) });
        toast('Đã phê duyệt biên bản ✓', 3500);
        await render(); window.scrollTo(0, 0);
      }));
    }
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

// ------------------------------------------------------------------ rà soát biên bản (bản nháp)
const clone = (x) => JSON.parse(JSON.stringify(x));
const lines = (arr) => (arr || []).join('\n');
const rowsFor = (text, min = 2) => Math.max(min, String(text || '').split('\n').length + 1);

function editorHtml(d) {
  const inp = (k, v, ph, extra = '') => `<input data-k="${k}" value="${esc(v)}" placeholder="${esc(ph)}" ${extra}>`;
  const ta = (k, v, ph, isLines) => { const t = isLines ? lines(v) : (v || '');
    return `<textarea data-k="${k}" ${isLines ? 'data-lines="1"' : ''} rows="${rowsFor(t)}" placeholder="${esc(ph)}">${esc(t)}</textarea>`; };
  const x = (act, i, j, title) => `<button class="x" data-act="${act}" data-i="${i ?? ''}" data-j="${j ?? ''}" title="${title}" aria-label="${title}">✕</button>`;
  const add = (act, label, i) => `<button class="btn secondary sm" data-act="${act}" data-i="${i ?? ''}">${label}</button>`;
  return `
  <div class="card ed"><h2>Chủ đề cuộc họp</h2>${inp('title', d.title, 'Chủ đề cuộc họp')}</div>
  <div class="card ed"><h2>Thành phần tham dự</h2>
    ${d.participants.map((p, i) => `<div class="ed-row">${inp(`participants.${i}.name`, p.name, 'Họ tên')}
      ${inp(`participants.${i}.role`, p.role || '', 'Vai trò / đơn vị')}${x('del-part', i, null, 'Xoá người này')}</div>`).join('')}
    ${add('add-part', '+ Thêm người tham dự')}</div>
  <div class="card ed"><h2>I. Tóm tắt</h2>${ta('summary', d.summary, 'Tóm tắt điều hành 3–5 câu')}</div>
  <div class="card ed"><h2>II. Nội dung chia sẻ</h2>
    ${d.shared_info.map((t, i) => `<div class="ed-topic">
      <div class="ed-row"><b class="ed-no">${i + 1}.</b>${inp(`shared_info.${i}.topic`, t.topic, 'Chủ đề')}${x('del-topic', i, null, 'Xoá chủ đề')}</div>
      ${t.contributions.map((c, j) => `<div class="ed-contrib">
        <div class="ed-row">${inp(`shared_info.${i}.contributions.${j}.speaker`, c.speaker, 'Người chia sẻ')}${x('del-contrib', i, j, 'Xoá người chia sẻ')}</div>
        ${ta(`shared_info.${i}.contributions.${j}.points`, c.points, 'Mỗi ý một dòng', true)}</div>`).join('')}
      ${add('add-contrib', '+ Thêm người chia sẻ', i)}</div>`).join('')}
    ${add('add-topic', '+ Thêm chủ đề')}</div>
  <div class="card ed"><h2>III. Quyết định / thống nhất</h2>${ta('decisions', d.decisions, 'Mỗi quyết định một dòng', true)}</div>
  <div class="card ed"><h2>IV. Hành động tiếp theo</h2>
    ${d.action_items.map((a, i) => `<div class="ed-action">
      <div class="ed-row"><b class="ed-no">${i + 1}.</b>${inp(`action_items.${i}.title`, a.title, 'Tên hành động')}${x('del-action', i, null, 'Xoá hành động')}</div>
      ${ta(`action_items.${i}.description`, a.description, 'Mô tả nội dung / đầu ra mong muốn')}
      <div class="ed-row">${inp(`action_items.${i}.pic`, a.pic, 'PIC (người phụ trách)')}${inp(`action_items.${i}.deadline`, a.deadline, 'Deadline (dd/mm/yyyy)')}</div>
    </div>`).join('')}
    ${add('add-action', '+ Thêm hành động')}</div>
  <div class="card ed"><h2>V. Vấn đề còn bỏ ngỏ</h2>${ta('open_issues', d.open_issues, 'Mỗi vấn đề một dòng (để trống nếu không có)', true)}</div>`;
}

function setPath(obj, path, value) {
  const ks = path.split('.');
  let o = obj;
  ks.slice(0, -1).forEach((k) => { o = o[/^\d+$/.test(k) ? Number(k) : k]; });
  o[ks[ks.length - 1]] = value;
}

function mountReview(m) {
  const box = document.getElementById('rev');
  const $state = document.getElementById('saveState');
  let draft = clone(m.minutes);
  ['participants', 'shared_info', 'decisions', 'action_items', 'open_issues'].forEach((k) => { draft[k] = draft[k] || []; });
  let timer = null, dirty = false, chain = Promise.resolve();

  const save = () => {
    clearTimeout(timer);
    if (!dirty) return chain;
    dirty = false;
    const body = JSON.stringify({ minutes: draft });
    chain = chain.then(() => api(`/meetings/${m.id}/minutes`, { method: 'PUT', body }))
      .then(() => { $state.textContent = '✓ Đã lưu nháp lúc ' + new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }); })
      .catch((e) => { dirty = true; $state.textContent = '⚠ Chưa lưu được nháp: ' + e.message; throw e; });
    return chain;
  };
  const schedule = () => { dirty = true; $state.textContent = 'Đang sửa…'; clearTimeout(timer); timer = setTimeout(() => save().catch(() => {}), 1200); };
  const draw = () => { box.innerHTML = editorHtml(draft); };

  box.oninput = (e) => {
    const el = e.target, k = el.dataset && el.dataset.k;
    if (!k) return;
    setPath(draft, k, el.dataset.lines ? el.value.split('\n') : el.value);
    if (el.tagName === 'TEXTAREA') el.rows = rowsFor(el.value);
    schedule();
  };
  box.onclick = (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const i = Number(b.dataset.i), j = Number(b.dataset.j), act = b.dataset.act;
    const needOk = (msg) => confirm(msg);
    if (act === 'add-part') draft.participants.push({ name: '', role: '' });
    else if (act === 'del-part') draft.participants.splice(i, 1);
    else if (act === 'add-topic') draft.shared_info.push({ topic: '', contributions: [{ speaker: '', points: [] }] });
    else if (act === 'del-topic') { if (!needOk('Xoá cả chủ đề này và các ý bên trong?')) return; draft.shared_info.splice(i, 1); }
    else if (act === 'add-contrib') draft.shared_info[i].contributions.push({ speaker: '', points: [] });
    else if (act === 'del-contrib') draft.shared_info[i].contributions.splice(j, 1);
    else if (act === 'add-action') draft.action_items.push({ title: '', description: '', pic: '', deadline: '' });
    else if (act === 'del-action') { if (!needOk('Xoá hành động này?')) return; draft.action_items.splice(i, 1); }
    draw(); schedule();
    if (act.startsWith('add-')) { const all = box.querySelectorAll('input'); const last = [...all].filter((x) => x.value === '').pop(); last && last.focus(); }
  };
  draw();
  return {
    get draft() { return draft; },
    draw,
    flush: () => save(), // lưu ngay phần đang sửa dở (nếu có)
    reset(minutes) { draft = clone(minutes); draw(); schedule(); },
  };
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
