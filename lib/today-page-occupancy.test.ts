import { describe, it, expect } from 'vitest';
import {
  isTodayPageSellableDate,
  datesInRange,
  findFullTodayPageDates,
  findFullTodayPageDatesWithFingerprint,
  unacknowledgedFullDates,
} from './today-page-occupancy';
import type { Reservation } from './db-types';

function makeReservation(
  roomName: string,
  checkIn: string,
  checkOut: string,
  status: Reservation['status'] = 'confirmed',
): Pick<Reservation, 'room_name' | 'check_in' | 'check_out' | 'status'> {
  return { room_name: roomName, check_in: checkIn, check_out: checkOut, status };
}

describe('isTodayPageSellableDate', () => {
  it('월~목만 true', () => {
    expect(isTodayPageSellableDate('2026-10-04')).toBe(false); // 일
    expect(isTodayPageSellableDate('2026-10-05')).toBe(true); // 월
    expect(isTodayPageSellableDate('2026-10-06')).toBe(true); // 화
    expect(isTodayPageSellableDate('2026-10-07')).toBe(true); // 수
    expect(isTodayPageSellableDate('2026-10-08')).toBe(true); // 목
    expect(isTodayPageSellableDate('2026-10-09')).toBe(false); // 금
    expect(isTodayPageSellableDate('2026-10-10')).toBe(false); // 토
  });
});

describe('datesInRange', () => {
  it('체크인 포함, 체크아웃 제외', () => {
    expect(datesInRange('2026-10-06', '2026-10-09')).toEqual([
      '2026-10-06',
      '2026-10-07',
      '2026-10-08',
    ]);
  });
});

describe('findFullTodayPageDates', () => {
  it('4개 객실이 전부 찬 날짜만 반환한다', () => {
    const reservations = [
      makeReservation('page26 - 책1', '2026-10-06', '2026-10-08'),
      makeReservation('page452 - 책2', '2026-10-06', '2026-10-08'),
      makeReservation('page8', '2026-10-06', '2026-10-08'),
      makeReservation('page127', '2026-10-06', '2026-10-07'), // 10/7엔 없음
    ];
    const result = findFullTodayPageDates(reservations, ['2026-10-06', '2026-10-07']);
    expect(result).toEqual(['2026-10-06']);
  });

  it('취소된 예약은 점유로 안 친다', () => {
    const reservations = [
      makeReservation('page26', '2026-10-06', '2026-10-08'),
      makeReservation('page452', '2026-10-06', '2026-10-08'),
      makeReservation('page8', '2026-10-06', '2026-10-08'),
      makeReservation('page127', '2026-10-06', '2026-10-08', 'cancelled'),
    ];
    const result = findFullTodayPageDates(reservations, ['2026-10-06']);
    expect(result).toEqual([]);
  });

  it('겹치는 날짜 없으면 빈 배열', () => {
    const result = findFullTodayPageDates([], ['2026-10-06']);
    expect(result).toEqual([]);
  });
});

// ── "아임웹에서 막았음" 확인(ack) ─────────────────────────────────────────
// 아임웹엔 API 가 없어 대시보드가 막았는지 알 수 없다 → 직원이 날짜별로 "막았음"을 누르면 그 날짜를
// 숨긴다. 단 ★ 숨김은 "그 날짜를 채운 예약 구성"에 묶는다(지문). 취소돼서 비었다가 다른 예약으로 다시
// 차면 지문이 달라져 경고가 다시 떠야 한다 — 새 만석을 놓치지 않기 위해서.

type R = Pick<Reservation, 'id' | 'room_name' | 'check_in' | 'check_out' | 'status'>;
const mk = (
  id: string,
  room: string,
  ci: string,
  co: string,
  status: Reservation['status'] = 'confirmed',
): R => ({ id, room_name: room, check_in: ci, check_out: co, status });

const full4 = (): R[] => [
  mk('b', 'page452 - 책2', '2026-12-23', '2026-12-25'),
  mk('a', 'page26 - 책1', '2026-12-23', '2026-12-25'),
  mk('d', 'page127', '2026-12-23', '2026-12-25'),
  mk('c', 'page8', '2026-12-23', '2026-12-25'),
];

describe('findFullTodayPageDatesWithFingerprint', () => {
  it('판정은 findFullTodayPageDates 와 같고, 지문은 채운 예약 id 를 정렬해 이은 값', () => {
    const cand = ['2026-12-23', '2026-12-24'];
    const r = findFullTodayPageDatesWithFingerprint(full4(), cand);
    expect(r.map((x) => x.date)).toEqual(findFullTodayPageDates(full4(), cand));
    expect(r).toEqual([
      { date: '2026-12-23', fingerprint: 'a,b,c,d' },
      { date: '2026-12-24', fingerprint: 'a,b,c,d' },
    ]);
  });

  it('★ 한 예약이 취소되고 다른 예약이 그 객실을 채우면 지문이 달라진다', () => {
    const before = findFullTodayPageDatesWithFingerprint(full4(), ['2026-12-24'])[0].fingerprint;
    const swapped = full4().map((r) => (r.id === 'c' ? { ...r, status: 'cancelled' as const } : r));
    swapped.push(mk('e', 'page8', '2026-12-23', '2026-12-25')); // 새 예약이 page8 을 채움
    const after = findFullTodayPageDatesWithFingerprint(swapped, ['2026-12-24'])[0].fingerprint;
    expect(after).toBe('a,b,d,e');
    expect(after).not.toBe(before);
  });

  it('같은 예약들이 계속 채우고 있으면(날짜만 늘어도) 지문은 그대로다', () => {
    const before = findFullTodayPageDatesWithFingerprint(full4(), ['2026-12-24'])[0].fingerprint;
    const extended = full4().map((r) => (r.id === 'a' ? { ...r, check_out: '2026-12-28' } : r));
    const after = findFullTodayPageDatesWithFingerprint(extended, ['2026-12-24'])[0].fingerprint;
    expect(after).toBe(before);
  });

  it('만석이 아니면 결과에 없다', () => {
    const three = full4().slice(0, 3);
    expect(findFullTodayPageDatesWithFingerprint(three, ['2026-12-24'])).toEqual([]);
  });
});

describe('unacknowledgedFullDates', () => {
  const full = [
    { date: '2026-12-24', fingerprint: 'a,b,c,d' },
    { date: '2026-12-31', fingerprint: 'e,f,g,h' },
  ];

  it('막았음 표시와 지문이 같은 날짜는 숨긴다', () => {
    expect(unacknowledgedFullDates(full, { '2026-12-24': 'a,b,c,d' })).toEqual([full[1]]);
  });

  it('★ 지문이 다르면(예약 구성이 바뀜) 다시 보여준다', () => {
    expect(unacknowledgedFullDates(full, { '2026-12-24': 'a,b,c,x' })).toEqual(full);
  });

  it('표시가 없으면 전부 보여주고, 만석이 아닌 날짜의 표시는 무시한다', () => {
    expect(unacknowledgedFullDates(full, {})).toEqual(full);
    expect(unacknowledgedFullDates(full, { '2026-01-01': 'zzz' })).toEqual(full);
  });
});
