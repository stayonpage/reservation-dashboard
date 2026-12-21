'use server';

import { revalidatePath } from 'next/cache';
import { createClient } from './supabase/server';
import { kstTodayISO } from './format';

// [아임웹에서 막았음] — 날짜별 확인 표시를 DB 에 기록해 직원 전원에게 공유한다(0033).
// 인증된 사용자 컨텍스트(RLS). 같은 날짜를 다시 누르면 지문·누른 사람을 덮어쓴다.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function ackTodayPageBlock(
  date: string,
  fingerprint: string,
): Promise<{ error: string | null }> {
  if (!DATE_RE.test(date) || !fingerprint) return { error: '요청 값이 올바르지 않습니다.' };
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from('today_page_acks').upsert(
    {
      date,
      fingerprint,
      acked_by: auth.user?.id ?? null,
      acked_at: new Date().toISOString(),
    },
    { onConflict: 'date' },
  );
  if (error) return { error: error.message };
  // 지난 날짜 표시는 의미가 없으니 같이 정리(실패해도 무시).
  await supabase.from('today_page_acks').delete().lt('date', kstTodayISO());
  revalidatePath('/');
  return { error: null };
}
