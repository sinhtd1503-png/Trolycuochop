export function usd(v: number | null | undefined) {
  const n = v ?? 0;
  return `$${n < 1 ? n.toFixed(4) : n.toFixed(2)}`;
}

export function vnd(v: number | null | undefined, rate: number) {
  return `${Math.round((v ?? 0) * rate).toLocaleString('vi-VN')} ₫`;
}

export function duration(sec: number) {
  const s = Math.floor(sec % 60);
  const m = Math.floor((sec / 60) % 60);
  const h = Math.floor(sec / 3600);
  const pad = (x: number) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function viDate(iso: string) {
  const [y, m, d] = (iso || '').slice(0, 10).split('-');
  return y && m && d ? `${d}/${m}/${y}` : iso;
}

export function todayIso() {
  const d = new Date();
  const pad = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const STATUS_VI: Record<string, string> = {
  queued: 'Đang chờ',
  transcribing: 'Đang chép lời',
  writing: 'Đang soạn biên bản',
  done: 'Hoàn tất',
  failed: 'Lỗi',
};
