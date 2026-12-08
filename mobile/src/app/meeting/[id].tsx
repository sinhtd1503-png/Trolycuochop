import * as Sharing from 'expo-sharing';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, ScrollView, Share, Text, View } from 'react-native';
import { Button, C, Card, s } from '@/components/ui';
import { api, type Budget, type Meeting } from '@/lib/api';
import { duration, STATUS_VI, usd, vnd, viDate } from '@/lib/format';

const COLS = [
  { key: 'no', label: 'STT', width: 44 },
  { key: 'title', label: 'Hành động', width: 160 },
  { key: 'description', label: 'Mô tả', width: 240 },
  { key: 'pic', label: 'PIC', width: 120 },
  { key: 'deadline', label: 'Deadline', width: 100 },
] as const;

export default function MeetingScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [m, setM] = useState<Meeting | null>(null);
  const [budget, setBudget] = useState<Budget | null>(null);
  const [error, setError] = useState('');
  const [showTranscript, setShowTranscript] = useState(false);
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    try {
      const [mm, b] = await Promise.all([api.get(id), api.budget()]);
      setM(mm);
      setBudget(b);
      setError('');
    } catch (e: any) {
      setError(e.message);
    }
  }, [id]);

  const processing = !!m && !['done', 'failed'].includes(m.status);
  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    if (!processing) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [processing, load]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label);
    try {
      await fn();
    } catch (e: any) {
      Alert.alert('Lỗi', e.message);
    } finally {
      setBusy('');
    }
  }

  if (!m) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24 }}>
        {error ? <Text style={{ color: C.accent }}>{error}</Text> : <ActivityIndicator />}
      </View>
    );
  }

  const mn = m.minutes;
  const rate = budget?.usd_vnd ?? 26000;

  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 48 }}>
      {/* Chi phí của cuộc họp này và ngân sách còn lại */}
      <Card style={{ backgroundColor: '#EEF3F9' }}>
        <Text style={s.label}>Chi phí cuộc họp này</Text>
        <Text style={[s.big, { fontSize: 22 }]}>
          {usd(m.cost_usd)} <Text style={s.small}>≈ {vnd(m.cost_usd, rate)}</Text>
        </Text>
        {budget ? (
          <Text style={s.small}>
            Ngân sách còn lại: {usd(budget.remaining_usd)} ≈ {vnd(budget.remaining_usd, rate)} (đã dùng{' '}
            {usd(budget.spent_usd)} / {usd(budget.budget_usd)})
          </Text>
        ) : null}
      </Card>

      {processing ? (
        <Card style={{ alignItems: 'center' }}>
          <ActivityIndicator color={C.primary} />
          <Text style={[s.text, { marginTop: 8 }]}>{m.progress || STATUS_VI[m.status]}</Text>
          <Text style={[s.small, { marginTop: 4, textAlign: 'center' }]}>
            Cuộc họp 1 giờ thường mất 2–5 phút. Bạn có thể thoát ra, biên bản sẽ được xử lý trên máy chủ.
          </Text>
        </Card>
      ) : null}

      {m.status === 'failed' ? (
        <Card style={{ borderColor: C.accent }}>
          <Text style={[s.h2, { color: C.accent }]}>Xử lý lỗi</Text>
          <Text style={s.small}>{m.error}</Text>
          <Button title="Thử lại" loading={busy === 'retry'} onPress={() => run('retry', () => api.retry(m.id).then(load))} />
        </Card>
      ) : null}

      {mn ? (
        <>
          <Card>
            <Text style={{ textAlign: 'center', fontSize: 13, letterSpacing: 2, color: C.muted, fontWeight: '700' }}>
              BIÊN BẢN CUỘC HỌP
            </Text>
            <Text style={{ textAlign: 'center', fontSize: 20, fontWeight: '700', color: C.primary, marginVertical: 8 }}>
              {mn.title}
            </Text>
            <Row k="Ngày họp" v={viDate(m.meeting_date)} />
            <Row k="Thời lượng" v={duration(m.duration_sec || 0)} />
            <Row
              k="Thành phần"
              v={mn.participants.map((p) => p.name + (p.role ? ` (${p.role})` : '')).join('\n')}
            />
          </Card>

          <Card>
            <Text style={s.h2}>I. Tóm tắt</Text>
            <Text style={s.text}>{mn.summary}</Text>
          </Card>

          <Card>
            <Text style={s.h2}>II. Nội dung chia sẻ</Text>
            {mn.shared_info.map((t, i) => (
              <View key={i} style={{ marginBottom: 12 }}>
                <Text style={[s.text, { fontWeight: '700' }]}>
                  {i + 1}. {t.topic}
                </Text>
                {t.contributions.map((c, j) => (
                  <View key={j} style={{ marginLeft: 8, marginTop: 6 }}>
                    <Text style={[s.text, { fontWeight: '600', color: C.primary }]}>▸ {c.speaker}</Text>
                    {c.points.map((p, k) => (
                      <Text key={k} style={[s.text, { marginLeft: 16 }]}>
                        • {p}
                      </Text>
                    ))}
                  </View>
                ))}
              </View>
            ))}
          </Card>

          {mn.decisions?.length ? (
            <Card>
              <Text style={s.h2}>III. Quyết định / thống nhất</Text>
              {mn.decisions.map((d, i) => (
                <Text key={i} style={s.text}>
                  ✓ {d}
                </Text>
              ))}
            </Card>
          ) : null}

          <Card>
            <Text style={s.h2}>IV. Hành động tiếp theo</Text>
            <ScrollView horizontal>
              <View style={{ borderWidth: 1, borderColor: C.border }}>
                <View style={{ flexDirection: 'row', backgroundColor: C.primary }}>
                  {COLS.map((c) => (
                    <Text key={c.key} style={[cell, { width: c.width, color: '#fff', fontWeight: '700' }]}>
                      {c.label}
                    </Text>
                  ))}
                </View>
                {mn.action_items.map((a, i) => (
                  <View key={i} style={{ flexDirection: 'row', backgroundColor: i % 2 ? '#F7F9FC' : '#fff' }}>
                    {COLS.map((c) => (
                      <Text key={c.key} style={[cell, { width: c.width }]}>
                        {String(a[c.key] ?? '')}
                      </Text>
                    ))}
                  </View>
                ))}
              </View>
            </ScrollView>
            {!mn.action_items.length ? <Text style={s.small}>Không có hành động nào.</Text> : null}
          </Card>

          {mn.open_issues?.length ? (
            <Card>
              <Text style={s.h2}>V. Vấn đề còn bỏ ngỏ</Text>
              {mn.open_issues.map((d, i) => (
                <Text key={i} style={s.text}>
                  • {d}
                </Text>
              ))}
            </Card>
          ) : null}

          <Button
            title="Chia sẻ file Word (.docx)"
            loading={busy === 'docx'}
            onPress={() =>
              run('docx', async () => {
                const f = await api.downloadDocx(m.id);
                await Sharing.shareAsync(f.uri, {
                  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  UTI: 'org.openxmlformats.wordprocessingml.document',
                  dialogTitle: 'Chia sẻ biên bản',
                });
              })
            }
          />
          <Button
            title="Chia sẻ dạng văn bản"
            kind="secondary"
            loading={busy === 'md'}
            onPress={() => run('md', async () => Share.share({ message: await api.markdown(m.id) }))}
          />
        </>
      ) : null}

      {m.transcript ? (
        <>
          <Button
            title={showTranscript ? 'Ẩn bản ghi lời thoại' : 'Xem bản ghi lời thoại'}
            kind="secondary"
            onPress={() => setShowTranscript(!showTranscript)}
          />
          {showTranscript ? (
            <Card>
              <Text selectable style={[s.text, { fontSize: 14 }]}>
                {m.transcript}
              </Text>
            </Card>
          ) : null}
          {!processing ? (
            <Button
              title={`Soạn lại biên bản (tốn thêm ~${usd(0.02)})`}
              kind="secondary"
              loading={busy === 'regen'}
              onPress={() => run('regen', () => api.regenerate(m.id).then(load))}
            />
          ) : null}
        </>
      ) : null}

      {m.cost_detail?.length ? (
        <Card style={{ marginTop: 12 }}>
          <Text style={s.label}>Chi tiết chi phí</Text>
          {m.cost_detail.map((c, i) => (
            <Text key={i} style={s.small}>
              {c.step} · {c.model}: {usd(c.usd)}
            </Text>
          ))}
        </Card>
      ) : null}

      {!processing ? (
        <Button
          title="Xoá cuộc họp"
          kind="danger"
          onPress={() =>
            Alert.alert('Xoá cuộc họp?', 'Biên bản và file ghi âm trên máy chủ sẽ bị xoá.', [
              { text: 'Huỷ' },
              {
                text: 'Xoá',
                style: 'destructive',
                onPress: () => run('del', () => api.remove(m.id).then(() => router.back())),
              },
            ])
          }
        />
      ) : null}
    </ScrollView>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <View style={{ flexDirection: 'row', paddingVertical: 6, borderTopWidth: 1, borderColor: C.border }}>
      <Text style={[s.text, { width: 110, fontWeight: '600', color: C.muted }]}>{k}</Text>
      <Text style={[s.text, { flex: 1 }]}>{v}</Text>
    </View>
  );
}

const cell = {
  padding: 8,
  fontSize: 14,
  color: C.text,
  borderRightWidth: 1,
  borderColor: C.border,
} as const;
