import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  Reservation,
  BlockTask,
  ReservationChange,
  Subscription,
  SubscriptionShipment,
} from './db-types';
import type { Channel } from './types';

// 서버 컴포넌트 초기 로드용 조회. DB 컬럼명이 Reservation/BlockTask 타입과 이미 1:1이라
// 캐스팅 위주로 단순하게 유지(실시간 갱신은 컴포넌트의 postgres_changes 구독이 담당).

export async function getReservations(
  supabase: SupabaseClient,
): Promise<Reservation[]> {
  // 예전엔 체크아웃이 지난 과거 예약을 서버 쿼리에서부터 제외했다("오늘의 업무" 화면 취지) —
  // 그런데 이러면 통계도 과거 기간을 조회할 때마다 이미 체크아웃한 예약이 통째로 빠져서
  // 매출·점유율이 틀리게 나온다(운영자 피드백, 2026-07: "통계가 어제부터 계산된 것처럼
  // 나온다"). 캘린더에서도 지난 예약을 계속 보고 싶다는 요청까지 겹쳐서, 과거 제외를 없애고
  // 전체 예약을 다 가져온다. 목록 화면(전체 예약)은 3건+더보기로 접어서 많아져도 안 불편하다.
  // 명시 컬럼만 — '*' 는 메일 원문이 통째로 든 raw_payload(jsonb)까지 매 로드마다 끌어와,
  // 예약이 쌓일수록 SSR 응답이 무거워지고 동시 접속 시 timeout 위험이 커진다.
  // raw_payload 는 대시보드 어디서도 안 쓴다(재파싱·감사용, ingest_log 에도 원문 보존).
  const { data, error } = await supabase
    .from('reservations')
    .select(
      'id,channel,channel_reservation_id,guest_name,guest_phone,room_name,check_in,check_out,prev_check_in,prev_check_out,guest_request,amount,options,payment_method,payment_status,status,deposit_confirmed_by,deposit_confirmed_at,confirmed_by,confirmed_at,cancelled_by,cancelled_at,detected_at,updated_at,notes',
    )
    .order('check_in', { ascending: true });
  if (error) throw error;
  return (data ?? []) as unknown as Reservation[];
}

interface BlockTaskRow {
  id: string;
  reservation_id: string | null;
  target_channel: BlockTask['target_channel'];
  check_in: string;
  check_out: string;
  status: BlockTask['status'];
  action: BlockTask['action'];
  done_by: string | null;
  done_at: string | null;
  created_at: string;
  room_code: string | null;
  reason: string | null;
  manual_block_group: string | null;
  reservation: {
    room_name: string | null;
    guest_name: string | null;
    channel: Channel;
  } | null;
}

export async function getBlockTasks(
  supabase: SupabaseClient,
): Promise<BlockTask[]> {
  // skipped(취소·과거 정리분)는 워크리스트에서 제외 — done은 최근 완료 확인용으로 남긴다.
  const { data, error } = await supabase
    .from('block_tasks')
    .select(
      '*, reservation:reservations(room_name, guest_name, channel)',
    )
    .neq('status', 'skipped')
    .order('check_in', { ascending: true });
  if (error) throw error;

  return ((data ?? []) as unknown as BlockTaskRow[]).map((row) => ({
    id: row.id,
    reservation_id: row.reservation_id,
    target_channel: row.target_channel,
    check_in: row.check_in,
    check_out: row.check_out,
    status: row.status,
    action: row.action,
    done_by: row.done_by,
    done_at: row.done_at,
    created_at: row.created_at,
    room_code: row.room_code,
    reason: row.reason,
    manual_block_group: row.manual_block_group,
    reservation_room_name: row.reservation?.room_name ?? null,
    reservation_guest_name: row.reservation?.guest_name ?? null,
    reservation_channel: row.reservation?.channel ?? null,
  }));
}

// "오늘의 페이지"(랜덤객실)에서 실제 객실로 배정된 적 있는 예약 id 목록 — 재배정 UI 노출
// 판별용(assign_random_room이 남기는 room_assigned 이벤트 존재 여부). room_name은 배정 후
// 실제 코드로 바뀌어 더 이상 TODAY_PAGE_PRODUCT_NAME과 비교할 수 없어서 이 이벤트로 추적한다.
export async function getTodayPageAssignedReservationIds(
  supabase: SupabaseClient,
): Promise<string[]> {
  const { data, error } = await supabase
    .from('reservation_events')
    .select('reservation_id')
    .eq('type', 'room_assigned');
  if (error) throw error;
  return Array.from(
    new Set((data ?? []).map((row) => row.reservation_id as string)),
  );
}

const SOURCE_TO_CHANNEL: Record<string, Channel> = {
  naver_email: 'naver',
  stayfolio_sms: 'stayfolio',
  stayfolio_gcal: 'stayfolio',
  stayfolio_email: 'stayfolio',
  imweb_webhook: 'imweb',
  imweb_api: 'imweb',
  imweb_email: 'imweb',
};

// 헤더의 "마지막 동기화" 표시용 — 채널별로 max(마지막 확인 하트비트, 마지막 메일 처리 시각).
// 하트비트(sync_heartbeat)는 새 메일이 없어도 폴링 성공 시마다 갱신되므로 평상시 칩은 이걸
// 따라가고, ingest_log는 하트비트 도입 전 기록·웹훅 등 폴링 외 유입의 폴백.
// 실패모드2(무음 유실) 대응: 이게 오래되면 UI에서 경고를 띄운다(app/globals.css .sync-chip.stale).
export async function getLastSyncByChannel(
  supabase: SupabaseClient,
): Promise<Partial<Record<Channel, string>>> {
  const [ingest, heartbeat] = await Promise.all([
    supabase
      .from('ingest_log')
      .select('source, received_at')
      .order('received_at', { ascending: false })
      .limit(200),
    supabase.from('sync_heartbeat').select('source, checked_at'),
  ]);
  if (ingest.error) throw ingest.error;
  if (heartbeat.error) throw heartbeat.error;

  const result: Partial<Record<Channel, string>> = {};
  for (const row of ingest.data ?? []) {
    const channel = SOURCE_TO_CHANNEL[row.source as string];
    if (channel && !result[channel]) result[channel] = row.received_at as string;
  }
  for (const row of heartbeat.data ?? []) {
    const channel = SOURCE_TO_CHANNEL[row.source as string];
    if (!channel) continue;
    const checked = row.checked_at as string;
    const existing = result[channel];
    if (!existing || checked > existing) result[channel] = checked;
  }
  return result;
}

interface ReservationChangeRow {
  id: string;
  reservation_id: string;
  prev_check_in: string;
  prev_check_out: string;
  prev_room_name: string | null;
  prev_amount: number | null;
  prev_guest_name: string | null;
  prev_options: ReservationChange['prev_options'];
  new_guest_name: string | null;
  new_guest_phone: string | null;
  new_room_name: string | null;
  new_check_in: string;
  new_check_out: string;
  new_amount: number | null;
  new_options: ReservationChange['new_options'];
  new_payment_method: ReservationChange['new_payment_method'];
  new_payment_status: ReservationChange['new_payment_status'];
  kind: ReservationChange['kind'];
  cancel_reason: string | null;
  cancel_source: string | null;
  status: ReservationChange['status'];
  created_at: string;
  reservation: { channel: Channel; notes: string | null; guest_request: string | null } | null;
}

// 변경 확인 큐 — pending 만, 새 체크인 빠른 순.
export async function getPendingReservationChanges(
  supabase: SupabaseClient,
): Promise<ReservationChange[]> {
  const { data, error } = await supabase
    .from('reservation_changes')
    .select('*, reservation:reservations(channel, notes, guest_request)')
    .eq('status', 'pending')
    .order('new_check_in', { ascending: true });
  if (error) {
    // 배포 순서 슬립(마이그레이션 0023 미적용)으로 테이블이 없을 때 대시보드 전체가 500 나지 않도록.
    // 그 외 오류는 그대로 던진다.
    if (error.code === '42P01') {
      console.warn('getPendingReservationChanges: reservation_changes 테이블 없음 — 빈 큐로 폴백', error.message);
      return [];
    }
    throw error;
  }

  return ((data ?? []) as unknown as ReservationChangeRow[]).map((row) => ({
    id: row.id,
    reservation_id: row.reservation_id,
    reservation_channel: row.reservation?.channel ?? 'naver',
    reservation_notes: row.reservation?.notes ?? null,
    reservation_guest_request: row.reservation?.guest_request ?? null,
    kind: row.kind,
    cancel_reason: row.cancel_reason ?? null,
    cancel_source: row.cancel_source ?? null,
    prev_check_in: row.prev_check_in,
    prev_check_out: row.prev_check_out,
    prev_room_name: row.prev_room_name,
    prev_amount: row.prev_amount,
    prev_guest_name: row.prev_guest_name,
    prev_options: row.prev_options ?? [],
    new_guest_name: row.new_guest_name,
    new_guest_phone: row.new_guest_phone,
    new_room_name: row.new_room_name,
    new_check_in: row.new_check_in,
    new_check_out: row.new_check_out,
    new_amount: row.new_amount,
    new_options: row.new_options ?? [],
    new_payment_method: row.new_payment_method,
    new_payment_status: row.new_payment_status,
    status: row.status,
    created_at: row.created_at,
  }));
}

// 월간구독 — 배포 순서 슬립(0029 미적용)으로 테이블이 없을 때 대시보드 전체가 500 나지 않도록 빈 배열 폴백.
// PostgREST 는 테이블 없음을 Postgres 원본 '42P01' 이 아니라 'PGRST205'(schema cache)로 돌려준다
// (2026-10-15 빌드에서 확인) — 둘 다 막는다.
const isMissingTable = (code?: string) => code === '42P01' || code === 'PGRST205';

export async function getSubscriptions(supabase: SupabaseClient): Promise<Subscription[]> {
  const { data, error } = await supabase
    .from('subscriptions')
    .select(
      'id,name,phone,address,address_detail,plan_months,amount,status,start_month,end_month,applied_at,confirmed_at,ended_at,notes,stay_discount_used,created_at',
    )
    .order('applied_at', { ascending: false });
  if (error) {
    if (isMissingTable(error.code)) {
      console.warn('getSubscriptions: subscriptions 테이블 없음 — 빈 목록으로 폴백', error.message);
      return [];
    }
    throw error;
  }
  return (data ?? []) as unknown as Subscription[];
}

export async function getSubscriptionShipments(
  supabase: SupabaseClient,
): Promise<SubscriptionShipment[]> {
  const { data, error } = await supabase
    .from('subscription_shipments')
    .select('id,subscription_id,month,memo,updated_at');
  if (error) {
    if (isMissingTable(error.code)) {
      console.warn('getSubscriptionShipments: 테이블 없음 — 빈 목록으로 폴백', error.message);
      return [];
    }
    throw error;
  }
  return (data ?? []) as unknown as SubscriptionShipment[];
}

// "오늘의 페이지 수동 차단 필요" 경고의 확인 표시(0033). 날짜 → 예약 구성 지문.
// 마이그레이션 전이면 빈 값으로 폴백(경고가 그대로 보이는 쪽이 안전).
export async function getTodayPageAcks(
  supabase: SupabaseClient,
): Promise<Record<string, string>> {
  const { data, error } = await supabase.from('today_page_acks').select('date,fingerprint');
  if (error) {
    if (isMissingTable(error.code)) {
      console.warn('getTodayPageAcks: 테이블 없음 — 빈 값으로 폴백', error.message);
      return {};
    }
    throw error;
  }
  return Object.fromEntries(
    ((data ?? []) as { date: string; fingerprint: string }[]).map((r) => [r.date, r.fingerprint]),
  );
}
