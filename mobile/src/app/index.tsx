import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import { Alert, FlatList, Pressable, RefreshControl, Text, View } from 'react-native';
import { BudgetCard, Button, C, Card, s } from '@/components/ui';
import { api, type Budget, type MeetingSummary } from '@/lib/api';
import { duration, STATUS_VI, usd, viDate } from '@/lib/format';
import { listPending, removePending, type PendingRecording } from '@/lib/pending';

export default function Home() {
  const [budget, setBudget] = useState<Budget | null>(null);
  const [items, setItems] = useState<MeetingSummary[]>([]);
  const [pending, setPending] = useState<PendingRecording[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setPending(await listPending());
    try {
      const [b, l] = await Promise.all([api.budget(), api.list()]);
      setBudget(b);
      setItems(l);
      setError('');
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      load();
      const t = setInterval(load, 8000);
      return () => clearInterval(t);
    }, [load]),
  );

  async function uploadPending(p: PendingRecording) {
    setUploading(p.localId);
    try {
      const { id } = await api.upload(p.uri, p);
      await removePending(p.localId);
      router.push(`/meeting/${id}`);
    } catch (e: any) {
      Alert.alert('Tải lên thất bại', e.message);
    } finally {
      setUploading(null);
      load();
    }
  }

  return (
    <FlatList
      contentContainerStyle={{ padding: 16 }}
      data={items}
      keyExtractor={(m) => m.id}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
      ListHeaderComponent={
        <View>
          <Button title="●  Bắt đầu ghi âm cuộc họp" kind="danger" onPress={() => router.push('/record')} />
          <View style={{ height: 12 }} />
          {error ? (
            <Card>
              <Text style={{ color: C.accent }}>{error}</Text>
            </Card>
          ) : null}
          <BudgetCard budget={budget} />
          {pending.map((p) => (
            <Card key={p.localId} style={{ borderColor: C.warn }}>
              <Text style={s.h2}>Chưa tải lên: {p.title || 'Cuộc họp'} </Text>
              <Text style={s.small}>
                {viDate(p.meeting_date)} · {duration(p.duration_sec)}
              </Text>
              <Button title="Tải lên & xử lý" loading={uploading === p.localId} onPress={() => uploadPending(p)} />
              <Button
                title="Xoá bản ghi"
                kind="secondary"
                onPress={() =>
                  Alert.alert('Xoá bản ghi?', 'File ghi âm trên máy sẽ bị xoá vĩnh viễn.', [
                    { text: 'Huỷ' },
                    { text: 'Xoá', style: 'destructive', onPress: () => removePending(p.localId).then(load) },
                  ])
                }
              />
            </Card>
          ))}
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <Text style={s.h2}>Cuộc họp gần đây</Text>
            <Pressable onPress={() => router.push('/settings')}>
              <Text style={{ color: C.primary, fontWeight: '600' }}>⚙︎ Cài đặt</Text>
            </Pressable>
          </View>
        </View>
      }
      ListEmptyComponent={<Text style={s.small}>Chưa có cuộc họp nào.</Text>}
      renderItem={({ item }) => (
        <Pressable onPress={() => router.push(`/meeting/${item.id}`)}>
          <Card>
            <Text style={[s.text, { fontWeight: '600' }]}>{item.title || 'Cuộc họp'}</Text>
            <Text style={s.small}>
              {viDate(item.meeting_date)} · {duration(item.duration_sec || 0)} · Chi phí {usd(item.cost_usd)}
            </Text>
            <Text
              style={{
                marginTop: 4,
                color: item.status === 'done' ? C.ok : item.status === 'failed' ? C.accent : C.warn,
              }}
            >
              {item.status === 'done' || item.status === 'failed' ? STATUS_VI[item.status] : item.progress}
            </Text>
          </Card>
        </Pressable>
      )}
    />
  );
}
