'use server';

import { revalidatePath } from 'next/cache';
import { createClient } from './supabase/server';
import { pollNaverInbox } from './mail/poll-naver';
import { pollGmailStayfolioInbox, pollGmailImwebInbox } from './mail/poll-gmail';
import { recordHeartbeat } from './ingest';

// 헤더의 "지금 불러오기" 버튼용. 평소엔 GitHub Actions 크론(30분마다, /api/cron/poll-*)이 하는
// 메일 폴링을 직원이 즉시 한 번 돌린다. 크론 엔드포인트는 CRON_SECRET 이 필요해 브라우저에서 못 부르므로,
// 로그인한 직원 세션을 확인한 뒤 같은 폴링 함수를 서버에서 직접 호출한다.
//
// 안전: 폴링은 ingest_log unique(source, external_id) 로 멱등이라 크론과 겹쳐 돌아도 중복 예약이 안 생긴다.
// 하트비트는 크론과 똑같이 "성공한 채널만" 기록 — 실패한 채널 칩은 오래된 채로 남아 경고가 뜬다.

export interface PollNowResult {
  ok: boolean;
  /** 이번에 새로 파싱·반영된 메일 수(네이버+스테이폴리오+아임웹 합계) */
  newCount: number;
  errors: string[];
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function pollMailNow(): Promise<PollNowResult> {
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) return { ok: false, newCount: 0, errors: ['로그인이 필요합니다.'] };

  const errors: string[] = [];
  let newCount = 0;

  // 네이버(IMAP)와 지메일(스테이폴리오→아임웹 순차)은 서로 다른 서버라 동시에 돌린다.
  const naver = pollNaverInbox()
    .then(async (r) => {
      await recordHeartbeat('naver_email');
      newCount += r.parsed;
    })
    .catch((e) => {
      console.error('[poll-now:naver] failed:', msg(e));
      errors.push(`네이버: ${msg(e)}`);
    });

  const gmail = (async () => {
    try {
      const r = await pollGmailStayfolioInbox();
      await recordHeartbeat('stayfolio_email');
      newCount += r.parsed;
    } catch (e) {
      console.error('[poll-now:stayfolio] failed:', msg(e));
      errors.push(`스테이폴리오: ${msg(e)}`);
    }
    try {
      const r = await pollGmailImwebInbox();
      await recordHeartbeat('imweb_email');
      newCount += r.parsed;
    } catch (e) {
      console.error('[poll-now:imweb] failed:', msg(e));
      errors.push(`아임웹: ${msg(e)}`);
    }
  })();

  await Promise.all([naver, gmail]);

  revalidatePath('/');
  return { ok: errors.length === 0, newCount, errors };
}
