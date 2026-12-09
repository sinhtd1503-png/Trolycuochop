import * as SecureStore from 'expo-secure-store';

export type Settings = { serverUrl: string; token: string };

// Giá trị mặc định được gắn vào app lúc build (biến môi trường EAS), để không phải gõ tay trên điện thoại.
// Người dùng vẫn có thể đổi trong màn hình Cài đặt; giá trị đã lưu luôn được ưu tiên.
const DEFAULT_URL = process.env.EXPO_PUBLIC_SERVER_URL ?? '';
const DEFAULT_TOKEN = process.env.EXPO_PUBLIC_APP_TOKEN ?? '';

export async function loadSettings(): Promise<Settings> {
  const [serverUrl, token] = await Promise.all([
    SecureStore.getItemAsync('serverUrl'),
    SecureStore.getItemAsync('token'),
  ]);
  return { serverUrl: serverUrl || DEFAULT_URL, token: token || DEFAULT_TOKEN };
}

export async function saveSettings(s: Settings) {
  await SecureStore.setItemAsync('serverUrl', s.serverUrl.trim().replace(/\/+$/, ''));
  await SecureStore.setItemAsync('token', s.token.trim());
}
