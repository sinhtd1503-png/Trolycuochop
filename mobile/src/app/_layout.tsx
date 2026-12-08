import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { C } from '@/components/ui';

export default function RootLayout() {
  return (
    <>
      <StatusBar style="light" />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: C.primary },
          headerTintColor: '#fff',
          contentStyle: { backgroundColor: C.bg },
        }}
      >
        <Stack.Screen name="index" options={{ title: 'Trợ lý cuộc họp' }} />
        <Stack.Screen name="record" options={{ title: 'Ghi âm cuộc họp', gestureEnabled: false }} />
        <Stack.Screen name="meeting/[id]" options={{ title: 'Biên bản' }} />
        <Stack.Screen name="settings" options={{ title: 'Cài đặt' }} />
      </Stack>
    </>
  );
}
