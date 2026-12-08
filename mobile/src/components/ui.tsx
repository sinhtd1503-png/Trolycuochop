import { ActivityIndicator, Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import type { Budget } from '@/lib/api';
import { usd, vnd } from '@/lib/format';

export const C = {
  bg: '#F4F6FA',
  card: '#FFFFFF',
  primary: '#1F3A5F',
  accent: '#D64545',
  text: '#1B1F24',
  muted: '#6B7280',
  border: '#E3E7EE',
  ok: '#1E8E5A',
  warn: '#C77700',
};

export function Card({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  return <View style={[s.card, style]}>{children}</View>;
}

export function Button({
  title,
  onPress,
  kind = 'primary',
  disabled,
  loading,
}: {
  title: string;
  onPress: () => void;
  kind?: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
  loading?: boolean;
}) {
  const bg = kind === 'primary' ? C.primary : kind === 'danger' ? C.accent : '#E8EEF5';
  const fg = kind === 'secondary' ? C.primary : '#fff';
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [s.btn, { backgroundColor: bg, opacity: disabled ? 0.5 : pressed ? 0.8 : 1 }]}
    >
      {loading ? <ActivityIndicator color={fg} /> : <Text style={[s.btnText, { color: fg }]}>{title}</Text>}
    </Pressable>
  );
}

export function BudgetCard({ budget }: { budget: Budget | null }) {
  if (!budget) return null;
  const pct = budget.budget_usd > 0 ? Math.max(0, budget.remaining_usd / budget.budget_usd) : 0;
  const color = pct > 0.3 ? C.ok : pct > 0.1 ? C.warn : C.accent;
  return (
    <Card>
      <Text style={s.label}>Ngân sách còn lại</Text>
      <Text style={[s.big, { color }]}>
        {usd(budget.remaining_usd)} <Text style={s.small}>≈ {vnd(budget.remaining_usd, budget.usd_vnd)}</Text>
      </Text>
      <View style={s.bar}>
        <View style={[s.barFill, { width: `${pct * 100}%`, backgroundColor: color }]} />
      </View>
      <Text style={s.small}>
        Đã dùng {usd(budget.spent_usd)} / {usd(budget.budget_usd)} · Tháng này {usd(budget.spent_this_month_usd)}
      </Text>
    </Card>
  );
}

export const s = StyleSheet.create({
  card: {
    backgroundColor: C.card,
    borderRadius: 14,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: C.border,
  },
  btn: { borderRadius: 10, paddingVertical: 13, paddingHorizontal: 16, alignItems: 'center', marginVertical: 4 },
  btnText: { fontSize: 16, fontWeight: '600' },
  label: { color: C.muted, fontSize: 13, marginBottom: 4 },
  big: { fontSize: 26, fontWeight: '700' },
  small: { fontSize: 13, color: C.muted, fontWeight: '400' },
  bar: { height: 6, backgroundColor: C.border, borderRadius: 3, marginVertical: 8, overflow: 'hidden' },
  barFill: { height: 6 },
  h2: { fontSize: 17, fontWeight: '700', color: C.primary, marginBottom: 8 },
  text: { fontSize: 15, color: C.text, lineHeight: 22 },
  input: {
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 10,
    padding: 12,
    fontSize: 16,
    backgroundColor: '#fff',
    marginBottom: 12,
    color: C.text,
  },
});
