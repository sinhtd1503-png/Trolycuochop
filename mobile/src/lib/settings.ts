import * as SecureStore from 'expo-secure-store';

export type Settings = { serverUrl: string; token: string };

export async function loadSettings(): Promise<Settings> {
  const [serverUrl, token] = await Promise.all([
    SecureStore.getItemAsync('serverUrl'),
    SecureStore.getItemAsync('token'),
  ]);
  return { serverUrl: serverUrl ?? '', token: token ?? '' };
}

export async function saveSettings(s: Settings) {
  await SecureStore.setItemAsync('serverUrl', s.serverUrl.trim().replace(/\/+$/, ''));
  await SecureStore.setItemAsync('token', s.token.trim());
}
