'use client';

import type { Reservation } from '../lib/db-types';
import { formatDateShort } from '../lib/format';
import { kstTodayISO } from '../lib/format';
import {
  datesInRange,
  findFullTodayPageDatesWithFingerprint,
  isTodayPageSellableDate,
  unacknowledgedFullDates,
} from '../lib/today-page-occupancy';

// "오늘의 페이지"(월~목 전용 가상 객실) 대상 날짜가 실제 4개 객실로 이미 다 찬 경우 —
// 아임웹엔 API 연동이 없어 자동으로 못 막으니, 대시보드를 열 때마다 바로 보이게 경고한다.
// 평소엔 아예 렌더링 안 됨(DoubleBookingAlert와 같은 패턴).
//
// 아임웹에서 직접 막은 뒤엔 대시보드가 그걸 알 방법이 없어서, 날짜별 [막았음] 버튼으로 직원이
// 알려준다(acks: 날짜 → 누른 시점의 예약 구성 지문). 그 날짜를 채운 예약 구성이 바뀌면(취소 후 다른
// 예약으로 재충원 등) 지문이 달라져 경고가 다시 뜬다.

const LOOKAHEAD_DAYS = 90; // 아임웹 예약 가능 기간과 맞춤.

export function TodayPageBlockAlert({
  reservations,
  acks,
  onAck,
}: {
  reservations: Reservation[];
  acks: Record<string, string>;
  onAck: (date: string, fingerprint: string) => void;
}) {
  const today = kstTodayISO();
  const future = new Date(today + 'T00:00:00Z');
  future.setUTCDate(future.getUTCDate() + LOOKAHEAD_DAYS);
  const candidateDates = datesInRange(today, future.toISOString().slice(0, 10)).filter(
    isTodayPageSellableDate,
  );

  const pending = unacknowledgedFullDates(
    findFullTodayPageDatesWithFingerprint(reservations, candidateDates),
    acks,
  );
  if (pending.length === 0) return null;

  return (
    <section className="today-page-alert">
      <div className="today-page-alert-title">
        오늘의 페이지 수동 차단 필요 — {pending.length}건
      </div>
      <div className="today-page-alert-dates">아임웹에서 지금 막아주세요:</div>
      <ul className="today-page-alert-list">
        {pending.map((f) => (
          <li key={f.date}>
            <span className="today-page-alert-date">{formatDateShort(f.date)}</span>
            <button
              type="button"
              className="today-page-alert-ack"
              onClick={() => onAck(f.date, f.fingerprint)}
            >
              아임웹에서 막았음
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
