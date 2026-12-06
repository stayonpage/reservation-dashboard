import { createClient } from '@supabase/supabase-js';
import type { IngestSource } from './ingest';

// 지메일 폴러 최적화용 — "이미 완전히 처리된(parsed) 메일"을 본문 다운로드 전에 가려낸다.
//
// 배경: 지메일 폴러(스테이폴리오·아임웹)는 사람이 먼저 읽어도 놓치지 않으려고 seen 여부로 거르지 않고
// 최근 LOOKBACK_DAYS 일치를 매번 다시 훑는다(2026-08-12 실사고). 그런데 메일마다 본문을 내려받고
// 파싱한 뒤에야 handleIncoming 이 "중복"으로 걸러서, 이미 처리한 메일 수십 통만으로 폴링이
// 20~30초 걸렸다(수동 [지금 불러오기] 버튼에서 확인).
//
// 안전 원칙: 이 함수는 속도 최적화일 뿐 정확성의 근거가 아니다.
//  · 'parsed'(예약 처리 완료) 와 'ignored'(예약 아님으로 판정해 무시 — ingest-ignore.ts) 만 돌려준다.
//    parsed 는 handleIncoming 이 중복으로 치는 조건과 같고, ignored 는 다시 볼 이유가 없는 메일이다.
//    'received'/'parse_failed' 는 재시도 대상이라(2026-09 박재홍님 예약 유실 사고) 절대 포함하지 않는다.
//  · 조회가 실패하면 빈 집합을 돌려 폴러가 예전처럼 전부 내려받게 한다(fail-safe).
// service_role 키 사용 — 서버 전용.

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

// PostgREST GET 쿼리스트링 길이 한도 안에서 Message-ID(수십~백여 자) 여러 개를 안전하게 담는 크기.
const CHUNK = 30;

export async function findHandledExternalIds(
  source: IngestSource,
  externalIds: string[],
): Promise<Set<string>> {
  const found = new Set<string>();
  if (externalIds.length === 0) return found;

  const chunks: string[][] = [];
  for (let i = 0; i < externalIds.length; i += CHUNK) {
    chunks.push(externalIds.slice(i, i + CHUNK));
  }

  const results = await Promise.all(
    chunks.map((ids) =>
      supabase
        .from('ingest_log')
        .select('external_id')
        .eq('source', source)
        .in('status', ['parsed', 'ignored'])
        .in('external_id', ids),
    ),
  );

  for (const { data, error } of results) {
    if (error) {
      console.warn('[known-ingest-ids] 조회 실패 — 사전 필터 없이 전부 내려받는다:', error.message);
      return new Set();
    }
    for (const row of data ?? []) found.add(row.external_id as string);
  }
  return found;
}
