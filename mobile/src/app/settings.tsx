import { useEffect, useState } from 'react';
import { Alert, ScrollView, Text, TextInput } from 'react-native';
import { BudgetCard, Button, Card, s } from '@/components/ui';
import { api, type Budget } from '@/lib/api';
import { loadSettings, saveSettings } from '@/lib/settings';

export default function SettingsScreen() {
  const [serverUrl, setServerUrl] = useState('');
  const [token, setToken] = useState('');
  const [budget, setBudget] = useState<Budget | null>(null);
  const [newBudget, setNewBudget] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    loadSettings().then((x) => {
      setServerUrl(x.serverUrl);
      setToken(x.token);
    });
    api.budget().then(setBudget).catch(() => {});
  }, []);

  async function save() {
    setBusy(true);
    try {
      await saveSettings({ serverUrl, token });
      const b = await api.budget();
      setBudget(b);
      Alert.alert('Đã kết nối', 'Kết nối máy chủ thành công.');
    } catch (e: any) {
      Alert.alert('Không kết nối được', e.message);
    } finally {
      setBusy(false);
    }
  }

  async function updateBudget() {
    const v = parseFloat(newBudget.replace(',', '.'));
    if (!(v >= 0)) return Alert.alert('Số không hợp lệ');
    try {
      setBudget(await api.setBudget(v));
      setNewBudget('');
    } catch (e: any) {
      Alert.alert('Lỗi', e.message);
    }
  }

  return (
    <ScrollView contentContainerStyle={{ padding: 16 }} keyboardShouldPersistTaps="handled">
      <Card>
        <Text style={s.h2}>Máy chủ</Text>
        <Text style={s.label}>Địa chỉ (ví dụ https://meeting.example.com)</Text>
        <TextInput style={s.input} value={serverUrl} onChangeText={setServerUrl} autoCapitalize="none"
          autoCorrect={false} keyboardType="url" placeholder="https://..." />
        <Text style={s.label}>Mã truy cập (APP_TOKEN trên server)</Text>
        <TextInput style={s.input} value={token} onChangeText={setToken} autoCapitalize="none"
          autoCorrect={false} secureTextEntry />
        <Button title="Lưu & kiểm tra kết nối" onPress={save} loading={busy} />
      </Card>
      <BudgetCard budget={budget} />
      {budget ? (
        <Card>
          <Text style={s.h2}>Đặt tổng ngân sách (USD)</Text>
          <TextInput style={s.input} value={newBudget} onChangeText={setNewBudget}
            keyboardType="decimal-pad" placeholder={String(budget.budget_usd)} />
          <Button title="Cập nhật ngân sách" kind="secondary" onPress={updateBudget} />
          <Text style={[s.small, { marginTop: 8 }]}>
            Model: {budget.transcribe_model} (chép lời) · {budget.minutes_model} (biên bản)
          </Text>
        </Card>
      ) : null}
    </ScrollView>
  );
}
