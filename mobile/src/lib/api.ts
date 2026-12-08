import { Directory, File, Paths, UploadType } from 'expo-file-system';
import { loadSettings } from './settings';

export type Budget = {
  budget_usd: number;
  spent_usd: number;
  remaining_usd: number;
  spent_this_month_usd: number;
  usd_vnd: number;
  transcribe_model: string;
  minutes_model: string;
};

export type MeetingSummary = {
  id: string;
  title: string;
  meeting_date: string;
  duration_sec: number;
  status: 'queued' | 'transcribing' | 'writing' | 'done' | 'failed';
  progress: string;
  cost_usd: number;
  created_at: string;
};

export type ActionItem = { no: number; title: string; description: string; pic: string; deadline: string };
export type Minutes = {
  title: string;
  summary: string;
  participants: { name: string; role?: string }[];
  shared_info: { topic: string; contributions: { speaker: string; points: string[] }[] }[];
  decisions: string[];
  action_items: ActionItem[];
  open_issues?: string[];
};

export type Meeting = MeetingSummary & {
  participants: string[];
  error: string | null;
  transcript: string | null;
  minutes: Minutes | null;
  cost_detail: { step: string; model: string; usd: number }[] | null;
  remaining_after_usd: number | null;
};

async function base() {
  const s = await loadSettings();
  if (!s.serverUrl || !s.token) throw new Error('Chưa cấu hình máy chủ. Vào Cài đặt để nhập.');
  return { url: s.serverUrl, headers: { Authorization: `Bearer ${s.token}` } };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const { url, headers } = await base();
  const res = await fetch(url + path, {
    ...init,
    headers: { ...headers, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
  if (!res.ok) {
    let msg = `Lỗi ${res.status}`;
    try {
      msg = (await res.json()).detail ?? msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export const api = {
  budget: () => request<Budget>('/budget'),
  setBudget: (budget_usd: number) =>
    request<Budget>('/budget', { method: 'PUT', body: JSON.stringify({ budget_usd }) }),
  list: () => request<MeetingSummary[]>('/meetings'),
  get: (id: string) => request<Meeting>(`/meetings/${id}`),
  retry: (id: string) => request(`/meetings/${id}/retry`, { method: 'POST' }),
  regenerate: (id: string) => request(`/meetings/${id}/regenerate`, { method: 'POST' }),
  remove: (id: string) => request(`/meetings/${id}`, { method: 'DELETE' }),

  async markdown(id: string): Promise<string> {
    const { url, headers } = await base();
    const res = await fetch(`${url}/meetings/${id}/markdown`, { headers });
    if (!res.ok) throw new Error(`Lỗi ${res.status}`);
    return res.text();
  },

  async downloadDocx(id: string): Promise<File> {
    const { url, headers } = await base();
    const dir = new Directory(Paths.cache, 'exports');
    dir.create({ idempotent: true });
    const target = new File(dir, `bien-ban-${id}.docx`);
    if (target.exists) target.delete();
    const task = File.createDownloadTask(`${url}/meetings/${id}/docx`, target, { headers });
    const out = await task.downloadAsync();
    if (!out) throw new Error('Tải file thất bại');
    return out;
  },

  async upload(
    uri: string,
    fields: { title: string; participants: string; meeting_date: string },
    onProgress?: (pct: number) => void,
  ): Promise<{ id: string }> {
    const { url, headers } = await base();
    const file = new File(uri);
    const res = await file.upload(`${url}/meetings`, {
      uploadType: UploadType.MULTIPART,
      fieldName: 'audio',
      mimeType: 'audio/mp4',
      headers,
      parameters: fields,
      onProgress: ({ bytesSent, totalBytes }) =>
        onProgress?.(totalBytes ? Math.min(100, Math.round((bytesSent / totalBytes) * 100)) : 0),
    });
    if (res.status < 200 || res.status >= 300) {
      let msg = `Tải lên lỗi ${res.status}`;
      try {
        msg = JSON.parse(res.body).detail ?? msg;
      } catch {}
      throw new Error(msg);
    }
    return JSON.parse(res.body);
  },
};
