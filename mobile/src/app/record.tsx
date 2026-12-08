import {
  AudioQuality,
  IOSOutputFormat,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
  type RecordingOptions,
} from 'expo-audio';
import { Directory, File, Paths } from 'expo-file-system';
import { useKeepAwake } from 'expo-keep-awake';
import { router, useNavigation, usePreventRemove } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Alert, ScrollView, Text, TextInput, View } from 'react-native';
import { Button, C, Card, s } from '@/components/ui';
import { api } from '@/lib/api';
import { duration, todayIso } from '@/lib/format';
import { addPending, removePending } from '@/lib/pending';

// Giọng nói: mono 16kHz AAC 32kbps ≈ 14 MB/giờ — nhẹ để tải lên, đủ chất lượng cho AI chép lời.
const VOICE: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 32000,
  directory: 'document',
  android: { outputFormat: 'mpeg4', audioEncoder: 'aac' },
  ios: { outputFormat: IOSOutputFormat.MPEG4AAC, audioQuality: AudioQuality.HIGH },
  web: { mimeType: 'audio/webm', bitsPerSecond: 32000 },
};

type Phase = 'setup' | 'recording' | 'uploading';

export default function RecordScreen() {
  useKeepAwake();
  const recorder = useAudioRecorder(VOICE);
  const state = useAudioRecorderState(recorder, 500);
  const [phase, setPhase] = useState<Phase>('setup');
  const [paused, setPaused] = useState(false);
  const [title, setTitle] = useState('');
  const [participants, setParticipants] = useState('');
  const [progress, setProgress] = useState(0);

  const navigation = useNavigation();
  const leaving = useRef(false);
  usePreventRemove(phase !== 'setup', ({ data }) => {
    if (leaving.current) return navigation.dispatch(data.action);
    Alert.alert('Đang ghi âm', 'Hãy bấm "Kết thúc" để lưu cuộc họp trước khi rời màn hình.');
  });

  useEffect(() => {
    (async () => {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        Alert.alert('Cần quyền micro', 'Vào Cài đặt của máy để cấp quyền micro cho ứng dụng.');
      }
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        allowsBackgroundRecording: true, // vẫn ghi khi khoá màn hình / chuyển app
        interruptionMode: 'doNotMix',
      });
    })();
  }, []);

  // iOS: nếu dịch vụ âm thanh bị reset (cuộc gọi đến...), chuẩn bị lại và ghi tiếp
  useEffect(() => {
    if (state.mediaServicesDidReset && phase === 'recording') {
      recorder.prepareToRecordAsync().then(() => recorder.record()).catch(() => {});
    }
  }, [state.mediaServicesDidReset, phase, recorder]);

  async function start() {
    try {
      await recorder.prepareToRecordAsync();
      recorder.record();
      setPhase('recording');
    } catch (e: any) {
      Alert.alert('Không thể ghi âm', e.message);
    }
  }

  function togglePause() {
    if (paused) recorder.record();
    else recorder.pause();
    setPaused(!paused);
  }

  async function stop() {
    const durationSec = (state.durationMillis ?? 0) / 1000;
    await recorder.stop();
    const uri = recorder.uri;
    if (!uri) {
      Alert.alert('Lỗi', 'Không tìm thấy file ghi âm.');
      return setPhase('setup');
    }
    // Lưu file vào thư mục cố định trước khi tải lên — mất mạng cũng không mất dữ liệu
    const localId = Date.now().toString(36);
    const dir = new Directory(Paths.document, 'recordings');
    dir.create({ idempotent: true });
    const file = new File(uri);
    await file.move(new File(dir, `${localId}.m4a`));
    const fields = { title: title.trim(), participants: participants.trim(), meeting_date: todayIso() };
    await addPending({
      localId,
      uri: file.uri,
      ...fields,
      duration_sec: durationSec,
      created_at: new Date().toISOString(),
    });

    setPhase('uploading');
    try {
      const { id } = await api.upload(file.uri, fields, setProgress);
      await removePending(localId);
      leaving.current = true;
      router.replace(`/meeting/${id}`);
    } catch (e: any) {
      leaving.current = true;
      Alert.alert(
        'Chưa tải lên được',
        `${e.message}\n\nBản ghi đã được lưu trên máy. Bạn có thể tải lên lại ở màn hình chính.`,
        [{ text: 'OK', onPress: () => router.replace('/') }],
      );
    }
  }

  if (phase === 'setup') {
    return (
      <ScrollView contentContainerStyle={{ padding: 16 }} keyboardShouldPersistTaps="handled">
        <Card>
          <Text style={s.label}>Chủ đề cuộc họp (không bắt buộc)</Text>
          <TextInput style={s.input} value={title} onChangeText={setTitle} placeholder="VD: Họp kế hoạch Q1" />
          <Text style={s.label}>Người tham dự — giúp AI nhận đúng tên (không bắt buộc)</Text>
          <TextInput
            style={[s.input, { minHeight: 80, textAlignVertical: 'top' }]}
            value={participants}
            onChangeText={setParticipants}
            multiline
            placeholder="VD: Anh Minh (PM), Chị Lan (Kế toán), Tuấn"
          />
          <Text style={[s.small, { marginBottom: 12 }]}>
            Mẹo: đề nghị mọi người tự giới thiệu tên ở đầu buổi họp để biên bản ghi đúng người phát biểu.
          </Text>
          <Button title="●  Bắt đầu ghi âm" kind="danger" onPress={start} />
        </Card>
      </ScrollView>
    );
  }

  if (phase === 'uploading') {
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: 24 }}>
        <Card>
          <Text style={s.h2}>Đang tải bản ghi lên máy chủ… {progress}%</Text>
          <View style={s.bar}>
            <View style={[s.barFill, { width: `${progress}%`, backgroundColor: C.primary }]} />
          </View>
          <Text style={s.small}>Vui lòng giữ ứng dụng mở cho đến khi xong.</Text>
        </Card>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, justifyContent: 'center', padding: 24 }}>
      <Card style={{ alignItems: 'center', paddingVertical: 32 }}>
        <Text style={{ color: paused ? C.warn : C.accent, fontWeight: '700', fontSize: 16 }}>
          {paused ? '❚❚ TẠM DỪNG' : '● ĐANG GHI ÂM'}
        </Text>
        <Text style={{ fontSize: 56, fontWeight: '300', marginVertical: 16, fontVariant: ['tabular-nums'] }}>
          {duration((state.durationMillis ?? 0) / 1000)}
        </Text>
        {title ? <Text style={s.text}>{title}</Text> : null}
        <Text style={[s.small, { marginTop: 8, textAlign: 'center' }]}>
          Có thể khoá màn hình — ứng dụng vẫn tiếp tục ghi.
        </Text>
      </Card>
      <Button title={paused ? 'Tiếp tục' : 'Tạm dừng'} kind="secondary" onPress={togglePause} />
      <Button
        title="■  Kết thúc & tạo biên bản"
        kind="danger"
        onPress={() =>
          Alert.alert('Kết thúc cuộc họp?', 'Bản ghi sẽ được gửi đi để tạo biên bản.', [
            { text: 'Huỷ' },
            { text: 'Kết thúc', onPress: stop },
          ])
        }
      />
    </View>
  );
}
