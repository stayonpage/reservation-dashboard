import { describe, it, expect } from 'vitest';
import { isIgnorableImwebNotice } from './imweb-notice';

// 제목 샘플은 전부 실제 메일(2026-08~12, 아임웹 릴레이 발신)에서 가져왔다.

describe('isIgnorableImwebNotice — 예약이 아닌 아임웹 알림(회원·입력폼 문의)', () => {
  it.each([
    '[스테이 온 페이지] 새로운 회원이 가입했습니다.',
    '[스테이 온 페이지] 가입승인 대기중인 새 회원이 있습니다.',
    '[스테이 온 페이지] 예약문의에 새 응답이 접수되었습니다.',
    '[스테이 온 페이지] 대관문의에 새 응답이 접수되었습니다.',
    '[스테이 온 페이지] 브랜딩 문의에 새 응답이 접수되었습니다.',
    '[스테이 온 페이지] 리미티드에디에 새 응답이 접수되었습니다.',
  ])('무시: %s', (subject) => {
    expect(isIgnorableImwebNotice(subject)).toBe(true);
  });

  // ★ 이 규칙이 진짜 예약을 삼키면 안 된다 — 실제로 오는 예약 관련 제목은 전부 통과(=무시 안 함).
  it.each([
    '[스테이 온 페이지] 예약이 접수되어 입금 확인이 필요합니다.',
    '[스테이 온 페이지] 예약이 취소되었습니다.',
    '[스테이 온 페이지] 예약 취소 요청이 접수 되었습니다.',
    '[스테이 온 페이지] 202612048791219 예약에 대한 결제가 완료되었습니다.',
  ])('★ 예약 메일은 무시하지 않는다: %s', (subject) => {
    expect(isIgnorableImwebNotice(subject)).toBe(false);
  });

  it('★ 월간구독 신청도 "새 응답이 접수되었습니다" 꼴이지만 구독 경로 대상이므로 절대 무시하지 않는다', () => {
    expect(
      isIgnorableImwebNotice('[스테이 온 페이지] 월간구독4개월 신청에 새 응답이 접수되었습니다.'),
    ).toBe(false);
    expect(
      isIgnorableImwebNotice('[스테이 온 페이지] 월간구독 8개월 신청에 새 응답이 접수되었습니다.'),
    ).toBe(false);
  });

  it('제목이 없거나 비어 있으면 무시하지 않는다(애매하면 기존 경로로)', () => {
    expect(isIgnorableImwebNotice(undefined)).toBe(false);
    expect(isIgnorableImwebNotice(null)).toBe(false);
    expect(isIgnorableImwebNotice('')).toBe(false);
  });
});
