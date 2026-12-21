// "오늘의 페이지"(아임웹 가상 객실, 월~목 전용)가 실제로는 4개 객실(page26/452/8/127)이
// 전부 찬 날짜에 추가로 들어올 수 있다 — 아임웹엔 수동으로 그 날짜를 막아야 한다는 뜻.
// 이 계산은 순수 함수로 분리해 이메일 알림(lib/today-page-alert.ts)과 대시보드 배너
// (components/TodayPageBlockAlert.tsx) 둘 다에서 똑같이 재사용한다.

import type { Reservation } from './db-types';
import { roomCodeOf } from './rooms';

export const TODAY_PAGE_ROOM_CODES = ['page26', 'page452', 'page8', 'page127'];

/** "오늘의 페이지"는 월~목요일만 판매하는 가상 객실이다(사장님 확인, 2026-10-02). */
export function isTodayPageSellableDate(iso: string): boolean {
  const dow = new Date(iso + 'T00:00:00Z').getUTCDay(); // 0=일 ... 6=토
  return dow >= 1 && dow <= 4;
}

/** [checkIn, checkOut) 사이 날짜를 'YYYY-MM-DD' 문자열로 나열(체크인 포함, 체크아웃 제외). */
export function datesInRange(checkIn: string, checkOut: string): string[] {
  const dates: string[] = [];
  let d = new Date(checkIn + 'T00:00:00Z');
  const end = new Date(checkOut + 'T00:00:00Z');
  while (d < end) {
    dates.push(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() + 86_400_000);
  }
  return dates;
}

type Occupant = Pick<Reservation, 'room_name' | 'check_in' | 'check_out' | 'status'> & { id?: string };

/** iso 날짜를 점유한 4개 page 객실 예약들을 객실 코드별로 모은다(활성 예약만 넘길 것). */
function coverageOf(active: Occupant[], iso: string): Map<string, Occupant[]> {
  const byRoom = new Map<string, Occupant[]>();
  for (const r of active) {
    if (r.check_in <= iso && iso < r.check_out) {
      const code = roomCodeOf(r.room_name);
      if (code && TODAY_PAGE_ROOM_CODES.includes(code)) {
        byRoom.set(code, [...(byRoom.get(code) ?? []), r]);
      }
    }
  }
  return byRoom;
}

const isFull = (byRoom: Map<string, Occupant[]>) =>
  TODAY_PAGE_ROOM_CODES.every((c) => byRoom.has(c));

/**
 * candidateDates 중, 4개 page 객실(page26/452/8/127)에 활성 예약(status≠cancelled)이
 * 전부 걸려 있는 날짜만 추려서 반환한다 — "오늘의 페이지"를 더 받으면 안 되는 날짜.
 */
export function findFullTodayPageDates(
  reservations: Pick<Reservation, 'room_name' | 'check_in' | 'check_out' | 'status'>[],
  candidateDates: string[],
): string[] {
  const active = reservations.filter((r) => r.status !== 'cancelled');
  return candidateDates.filter((iso) => isFull(coverageOf(active, iso)));
}

// ── "아임웹에서 막았음" 확인(ack) ────────────────────────────────────────────
// 아임웹엔 API 가 없어 대시보드가 막았는지 알 수 없다. 그래서 직원이 날짜별로 "막았음"을 누르면 그
// 날짜를 숨긴다. 단 숨김은 "그 날짜를 채운 예약 구성"(지문)에 묶는다 — 예약이 취소돼 비었다가 다른
// 예약으로 다시 차면 지문이 달라져 경고가 다시 떠야 새 만석을 놓치지 않는다.

export interface FullTodayPageDate {
  date: string;
  /** 그 날짜를 채운 예약 id 를 정렬·중복제거해 ','로 이은 값. 예약 구성이 바뀌면 달라진다. */
  fingerprint: string;
}

export function findFullTodayPageDatesWithFingerprint(
  reservations: (Pick<Reservation, 'room_name' | 'check_in' | 'check_out' | 'status'> & {
    id: string;
  })[],
  candidateDates: string[],
): FullTodayPageDate[] {
  const active = reservations.filter((r) => r.status !== 'cancelled');
  const result: FullTodayPageDate[] = [];
  for (const iso of candidateDates) {
    const byRoom = coverageOf(active, iso);
    if (!isFull(byRoom)) continue;
    const ids = new Set<string>();
    for (const list of byRoom.values()) for (const r of list) ids.add(r.id as string);
    result.push({ date: iso, fingerprint: [...ids].sort().join(',') });
  }
  return result;
}

/** acks(날짜 → 막았음을 눌렀을 때의 지문)와 지문이 같은 날짜는 숨기고, 나머지만 돌려준다. */
export function unacknowledgedFullDates(
  full: FullTodayPageDate[],
  acks: Record<string, string>,
): FullTodayPageDate[] {
  return full.filter((f) => acks[f.date] !== f.fingerprint);
}
