import { createClient } from '@supabase/supabase-js';
import type { IngestSource } from './ingest';

// 예약이 아니라서 파싱하지 않기로 한 메일(회원 가입 알림, 입력폼 문의 등)을 "처리 완료(무시)"로 기록한다.
// status='ignored' — 'parsed' 와 달리 예약이 만들어진 건 아니라는 뜻이라 구분해 둔다.
//
//  · (source, external_id) 로 upsert: 과거에 예약 파서로 보내져 parse_failed 로 남은 같은 메일 행도
//    ignored 로 바뀌어, 폴러의 사전 필터(known-ingest-ids)가 다음부터 본문을 내려받지 않는다.
//  · raw 는 쓰지 않는다: 새로 쌓지 않고(회원 이름·이메일 등 불필요한 개인정보), 기존 행의 raw 는 그대로 보존.
//  · DB 오류는 던진다 → 폴러가 읽음 처리를 건너뛰고 다음 폴링에서 다시 시도.
// service_role 키 사용 — 서버 전용.

const supabase = createClient(
  process.env.SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false } },
);

export async function markIgnored(
  source: IngestSource,
  externalId: string,
  reason: string,
): Promise<void> {
  const { error } = await supabase
    .from('ingest_log')
    .upsert(
      { source, external_id: externalId, status: 'ignored', error: reason },
      { onConflict: 'source,external_id' },
    );
  if (error) throw new Error(error.message);
}
