// Bản ghi âm chưa tải lên được (mất mạng, server lỗi...) được giữ lại trên máy để thử lại.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { File } from 'expo-file-system';

export type PendingRecording = {
  localId: string;
  uri: string;
  title: string;
  participants: string;
  meeting_date: string;
  duration_sec: number;
  created_at: string;
};

const KEY = 'pendingRecordings';

export async function listPending(): Promise<PendingRecording[]> {
  const raw = await AsyncStorage.getItem(KEY);
  const items: PendingRecording[] = raw ? JSON.parse(raw) : [];
  return items.filter((p) => new File(p.uri).exists);
}

export async function addPending(p: PendingRecording) {
  const items = await listPending();
  await AsyncStorage.setItem(KEY, JSON.stringify([p, ...items]));
}

export async function removePending(localId: string, deleteFile = true) {
  const items = await listPending();
  const item = items.find((p) => p.localId === localId);
  if (item && deleteFile) {
    try {
      new File(item.uri).delete();
    } catch {}
  }
  await AsyncStorage.setItem(KEY, JSON.stringify(items.filter((p) => p.localId !== localId)));
}
