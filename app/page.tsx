import { isSupabaseConfigured } from '../lib/supabase/config';
import { createAdminClient } from '../lib/supabase/admin';
import { withTransientRetry } from '../lib/retry-transient';
import {
  getReservations,
  getBlockTasks,
  getLastSyncByChannel,
  getPendingReservationChanges,
  getTodayPageAssignedReservationIds,
  getSubscriptions,
  getSubscriptionShipments,
  getTodayPageAcks,
} from '../lib/queries';
import { CHANNEL_LABEL } from '../lib/db-types';
import type { Channel } from '../lib/types';
import { isStale, timeAgo, kstTodayISO } from '../lib/format';
import { DashboardRealtime } from '../components/DashboardRealtime';
import { PollNowButton } from '../components/PollNowButton';
import { signOut } from './login/actions';

const CHANNELS: Channel[] = ['naver', 'stayfolio', 'imweb'];

// 요청마다 최신 데이터로 렌더링. 이 페이지는 쿠키/헤더를 읽지 않는 service-role 클라이언트(99cde57,
// PGRST303 수정)로 DB 를 읽는데, 그러면 Next.js 가 `/` 를 정적(○)으로 판단해 빌드 시점의 예약·구독
// 데이터를 HTML 에 구워 넣는다 → 새로고침해도 옛 데이터가 보이고(서버 액션의 revalidatePath 가 돌 때만
// 갱신), 폰·PC 화면이 어긋난다(2026-10 확인: 이 커밋 전 빌드는 ƒ, 이후는 ○). 동적 렌더링을 강제한다.
export const dynamic = 'force-dynamic';

// [지금 불러오기] 서버 액션(lib/poll-actions.ts)이 이 페이지의 함수 한도를 따른다. IMAP 3곳을 도는 데
// 기본 10초로는 빠듯해 60초(Hobby 상한)로 올린다. 일반 페이지 렌더에는 영향 없음.
export const maxDuration = 60;

export default async function DashboardPage() {
  if (!isSupabaseConfigured()) {
    return (
      <main>
        <div className="header">
          <h1>Reservation_Dashboard</h1>
        </div>
        <div className="empty" style={{ textAlign: 'left', padding: 20 }}>
          <strong>Supabase 설정이 필요합니다.</strong>
          <p style={{ marginTop: 8, fontSize: 13 }}>
            <code>.env.local.example</code>을 <code>.env.local</code>로 복사하고,
            Supabase 프로젝트의 URL·anon key를 채운 뒤 서버를 재시작하세요.
          </p>
          <p style={{ marginTop: 8, fontSize: 13 }}>
            <code>supabase/migrations/*.sql</code>을 번호 순서대로 Supabase SQL
            에디터에서 실행해야 테이블·함수·정책이 준비됩니다.
          </p>
        </div>
      </main>
    );
  }

  const supabase = createAdminClient();
  // 계측: 4개 쿼리 중 무엇이 왜 실패하는지 Vercel 로그에 남긴다(Hobby 로그 보존 ~1h,
  // digest 만으론 범인 특정 불가). 실패는 그대로 던져 app/error.tsx 가 받게 둔다.
  // PGRST303(Supabase 시계 순간 어긋남, 2026-11-14 digest 2515174361)은 재시도로 넘긴다.
  const settled = await Promise.allSettled([
    withTransientRetry(() => getReservations(supabase)),
    withTransientRetry(() => getBlockTasks(supabase)),
    withTransientRetry(() => getLastSyncByChannel(supabase)),
    withTransientRetry(() => getPendingReservationChanges(supabase)),
    withTransientRetry(() => getTodayPageAssignedReservationIds(supabase)),
    withTransientRetry(() => getSubscriptions(supabase)),
    withTransientRetry(() => getSubscriptionShipments(supabase)),
    withTransientRetry(() => getTodayPageAcks(supabase)),
  ]);
  const names = ['getReservations', 'getBlockTasks', 'getLastSyncByChannel', 'getPendingReservationChanges', 'getTodayPageAssignedReservationIds', 'getSubscriptions', 'getSubscriptionShipments', 'getTodayPageAcks'] as const;
  const failed = settled.flatMap((r, i) =>
    r.status === 'rejected' ? [{ name: names[i], reason: r.reason }] : [],
  );
  if (failed.length > 0) {
    for (const f of failed) {
      const e = f.reason as { message?: string; code?: string; details?: string; hint?: string };
      console.error(
        `[page] ${f.name} 실패 — message=${e?.message} code=${e?.code} details=${e?.details} hint=${e?.hint}`,
      );
    }
    throw failed[0].reason;
  }
  const [reservations, blockTasks, lastSync, pendingChanges, todayPageAssignedIds, subscriptions, subscriptionShipments, todayPageAcks] = settled.map(
    (r) => (r as PromiseFulfilledResult<unknown>).value,
  ) as [
    Awaited<ReturnType<typeof getReservations>>,
    Awaited<ReturnType<typeof getBlockTasks>>,
    Awaited<ReturnType<typeof getLastSyncByChannel>>,
    Awaited<ReturnType<typeof getPendingReservationChanges>>,
    Awaited<ReturnType<typeof getTodayPageAssignedReservationIds>>,
    Awaited<ReturnType<typeof getSubscriptions>>,
    Awaited<ReturnType<typeof getSubscriptionShipments>>,
    Awaited<ReturnType<typeof getTodayPageAcks>>,
  ];

  const now = new Date();
  // "오늘"은 서버에서 한 번만 확정 — 클라이언트가 각자 new Date() 하면 KST 자정 근처에
  // SSR/hydration 이 갈려 위약금 안내(D-day)가 순간 불일치한다.
  const todayISO = kstTodayISO();

  return (
    <main>
      <div className="header">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
          }}
        >
          <h1>Reservation_Dashboard</h1>
          <form action={signOut}>
            <button
              type="submit"
              className="deeplink"
              style={{ cursor: 'pointer' }}
            >
              로그아웃
            </button>
          </form>
        </div>
        <div className="sync-row">
          {CHANNELS.map((c) => {
            const sync = lastSync[c];
            const stale = !sync || isStale(sync, now);
            return (
              <span key={c} className={`sync-chip ${stale ? 'stale' : ''}`}>
                <span
                  className="dot"
                  style={{
                    background: stale
                      ? 'var(--st-awaiting)'
                      : 'var(--st-confirmed)',
                  }}
                />
                {CHANNEL_LABEL[c]} {sync ? timeAgo(sync, now) : '수신 기록 없음'}
                {stale && ' (동기화 확인 필요)'}
              </span>
            );
          })}
          <PollNowButton />
        </div>
        <p className="sync-note">
          📮 예약 메일 확인 시간: 매일 06:00~21:30, 30분마다 · 밤 22시~아침 6시는
          쉽니다 (밤사이 들어온 예약은 아침 06:00에 반영)
        </p>
      </div>

      <DashboardRealtime
        initialReservations={reservations}
        initialBlockTasks={blockTasks}
        initialChanges={pendingChanges}
        initialTodayPageAssignedIds={todayPageAssignedIds}
        initialSubscriptions={subscriptions}
        initialSubscriptionShipments={subscriptionShipments}
        initialTodayPageAcks={todayPageAcks}
        todayISO={todayISO}
      />
    </main>
  );
}
