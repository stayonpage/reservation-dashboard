import { describe, it, expect, vi, beforeEach } from 'vitest';

// 지메일은 개인 계정이라(933건, 안읽음 859건 확인) — 발신자 제한이 실제로 걸리는지가
// 가장 중요한 테스트다. 나머지는 poll-naver와 동일한 오케스트레이션 로직.

const mockLock = { release: vi.fn() };
const mockClient = {
  connect: vi.fn(),
  getMailboxLock: vi.fn().mockResolvedValue(mockLock),
  search: vi.fn(),
  download: vi.fn(),
  messageFlagsAdd: vi.fn(),
  logout: vi.fn(),
  // 사전 필터가 쓰는 봉투(envelope)만 가져오기 — 기본은 "아무것도 안 돌려줌"(= 거르는 게 없음).
  fetch: vi.fn(),
};

type Envelope = { uid: number; envelope: { messageId?: string; subject?: string } };
function envelopes(list: Envelope[]) {
  return (async function* () {
    for (const e of list) yield e;
  })();
}

// 이미 'parsed' 로 끝난 external_id 집합을 돌려주는 사전 필터. 기본은 빈 집합.
const mockFindParsed = vi.fn();
vi.mock('../known-ingest-ids', () => ({
  findHandledExternalIds: (...args: unknown[]) => mockFindParsed(...args),
}));

// 예약이 아니라 무시하기로 한 메일(회원 가입·입력폼 문의)을 'ignored' 로 기록하는 함수.
const mockMarkIgnored = vi.fn();
vi.mock('../ingest-ignore', () => ({
  markIgnored: (...args: unknown[]) => mockMarkIgnored(...args),
}));

vi.mock('imapflow', () => ({
  ImapFlow: vi.fn(() => mockClient),
}));

const mockParsed = vi.fn();
vi.mock('mailparser', () => ({
  simpleParser: (...args: unknown[]) => mockParsed(...args),
}));

const mockHandleIncoming = vi.fn();
vi.mock('../ingest', () => ({
  handleIncoming: (...args: unknown[]) => mockHandleIncoming(...args),
}));

vi.mock('../parsers/stayfolio-email-enrich', () => ({
  parseStayfolioEmailWithRealId: vi.fn(),
}));

vi.mock('../parsers/imweb-email', () => ({
  parseImwebEmail: vi.fn(),
}));

const mockHandleSubscription = vi.fn();
vi.mock('../ingest-subscription', () => ({
  handleSubscriptionIncoming: (...args: unknown[]) => mockHandleSubscription(...args),
}));

import { pollGmailStayfolioInbox, pollGmailImwebInbox } from './poll-gmail';

beforeEach(() => {
  mockClient.fetch.mockImplementation(() => envelopes([]));
  mockFindParsed.mockResolvedValue(new Set<string>());
});

describe('pollGmailStayfolioInbox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.fetch.mockImplementation(() => envelopes([]));
    mockFindParsed.mockResolvedValue(new Set<string>());
    mockClient.getMailboxLock.mockResolvedValue(mockLock);
    process.env.GMAIL_MAIL_USER = 'test@gmail.com';
    process.env.GMAIL_MAIL_APP_PASSWORD = 'app-pw';
  });

  it('개인 메일함 보호: 검색 조건에 반드시 hello@stayfolio.com 발신자 제한이 걸린다', async () => {
    mockClient.search.mockResolvedValue([]);
    await pollGmailStayfolioInbox();

    expect(mockClient.search).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'hello@stayfolio.com', since: expect.any(Date) }),
      expect.anything(),
    );
  });

  it('★ 안전장치: seen 여부로 거르지 않는다(사람이 먼저 읽어도 잡아야 함 — 2026-08-12 실사고)', async () => {
    mockClient.search.mockResolvedValue([]);
    await pollGmailStayfolioInbox();

    expect(mockClient.search).toHaveBeenCalledWith(
      expect.not.objectContaining({ seen: expect.anything() }),
      expect.anything(),
    );
  });

  it('환경변수 없으면 에러', async () => {
    delete process.env.GMAIL_MAIL_USER;
    await expect(pollGmailStayfolioInbox()).rejects.toThrow(/환경변수/);
  });

  it('정상 파싱된 메일은 stayfolio_email 소스로 저장되고 읽음 처리된다', async () => {
    mockClient.search.mockResolvedValue([501]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<sf-1>', text: '예약 내용' });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r1' });

    const result = await pollGmailStayfolioInbox();

    expect(result).toEqual({ checked: 1, parsed: 1, duplicate: 0, parseFailed: 0, ignored: 0, errors: [] });
    expect(mockHandleIncoming).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'stayfolio_email', externalId: '<sf-1>' }),
    );
    expect(mockClient.messageFlagsAdd).toHaveBeenCalledWith(
      { uid: '501' },
      ['\\Seen'],
      { uid: true },
    );
  });

  it('★ 취소 제목("…취소하였습니다")이면 본문 앞에 취소 표시를 붙여 넘긴다(2026-10-11 김민주님 사례)', async () => {
    mockClient.search.mockResolvedValue([502]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<sf-cancel>',
      subject: '스테이폴리오 홍길동(a@b.com)님이 확정 전 예약을 취소하였습니다. - 스테이온페이지(page26)',
      text: '스테이온페이지(page26) 본문',
    });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r1' });

    await pollGmailStayfolioInbox();

    expect(mockHandleIncoming).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: '<sf-cancel>', raw: '[예약 취소] 스테이온페이지(page26) 본문' }),
    );
  });

  it('★ 회귀: 일반 예약 제목이면 본문을 그대로 넘긴다', async () => {
    mockClient.search.mockResolvedValue([503]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<sf-book>',
      subject: '스테이폴리오 홍길동(a@b.com)님의 예약내용입니다. - 스테이온페이지(page26)',
      text: '스테이온페이지(page26) 본문',
    });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r1' });

    await pollGmailStayfolioInbox();

    expect(mockHandleIncoming).toHaveBeenCalledWith(
      expect.objectContaining({ raw: '스테이온페이지(page26) 본문' }),
    );
  });

  it('DB 오류 시 읽음 처리 안 함(재시도 위해) — 개인 메일함이라도 예외 없이 동일 원칙', async () => {
    mockClient.search.mockResolvedValue([9]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<m9>', text: 't' });
    mockHandleIncoming.mockRejectedValue(new Error('DB down'));

    const result = await pollGmailStayfolioInbox();

    expect(result.errors).toHaveLength(1);
    expect(mockClient.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('mailbox lock은 항상 release되고 로그아웃된다', async () => {
    mockClient.search.mockResolvedValue([]);
    await pollGmailStayfolioInbox();
    expect(mockLock.release).toHaveBeenCalled();
    expect(mockClient.logout).toHaveBeenCalled();
  });
});

describe('이미 처리한(parsed) 메일은 본문을 내려받지 않고 건너뛴다(사전 필터)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.fetch.mockImplementation(() => envelopes([]));
    mockFindParsed.mockResolvedValue(new Set<string>());
    mockClient.getMailboxLock.mockResolvedValue(mockLock);
    process.env.GMAIL_MAIL_USER = 'test@gmail.com';
    process.env.GMAIL_MAIL_APP_PASSWORD = 'app-pw';
  });

  it('★ 스테이폴리오: parsed 인 메일은 download·파싱·읽음처리 없이 duplicate 로 센다', async () => {
    mockClient.search.mockResolvedValue([1, 2, 3]);
    mockClient.fetch.mockImplementation(() =>
      envelopes([
        { uid: 1, envelope: { messageId: '<a>' } },
        { uid: 2, envelope: { messageId: '<b>' } },
        { uid: 3, envelope: { messageId: '<c>' } },
      ]),
    );
    mockFindParsed.mockResolvedValue(new Set(['<a>', '<b>']));
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<c>', text: '새 예약' });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r1' });

    const result = await pollGmailStayfolioInbox();

    expect(mockClient.download).toHaveBeenCalledTimes(1);
    expect(mockClient.download).toHaveBeenCalledWith('3', undefined, { uid: true });
    expect(mockHandleIncoming).toHaveBeenCalledTimes(1);
    // 건너뛴 2통도 "확인한 메일"로 세어 크론 응답 숫자는 예전과 같은 의미를 유지한다.
    expect(result).toEqual({ checked: 3, parsed: 1, duplicate: 2, parseFailed: 0, ignored: 0, errors: [] });
    expect(mockClient.messageFlagsAdd).toHaveBeenCalledTimes(1);
    expect(mockFindParsed).toHaveBeenCalledWith('stayfolio_email', ['<a>', '<b>', '<c>']);
  });

  it('★ parsed 가 아닌 메일(received/parse_failed)은 사전 필터가 돌려주지 않으므로 그대로 내려받아 재시도한다', async () => {
    mockClient.search.mockResolvedValue([7]);
    mockClient.fetch.mockImplementation(() => envelopes([{ uid: 7, envelope: { messageId: '<retry>' } }]));
    mockFindParsed.mockResolvedValue(new Set<string>()); // parsed 아님
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<retry>', text: 't' });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r7' });

    await pollGmailStayfolioInbox();

    expect(mockClient.download).toHaveBeenCalledTimes(1);
    expect(mockHandleIncoming).toHaveBeenCalledTimes(1);
  });

  it('★ fail-safe: 봉투 조회가 실패하면 사전 필터 없이 전부 내려받는다(예전 동작 그대로)', async () => {
    mockClient.search.mockResolvedValue([1, 2]);
    mockClient.fetch.mockImplementation(() => {
      throw new Error('IMAP fetch failed');
    });
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<x>', text: 't' });
    mockHandleIncoming.mockResolvedValue({ status: 'duplicate' });

    const result = await pollGmailStayfolioInbox();

    expect(mockClient.download).toHaveBeenCalledTimes(2);
    expect(result.checked).toBe(2);
    expect(result.errors).toEqual([]);
  });

  it('★ fail-safe: 사전 확인이 빈 집합이면(DB 오류 등) 전부 내려받는다', async () => {
    mockClient.search.mockResolvedValue([1, 2]);
    mockClient.fetch.mockImplementation(() =>
      envelopes([
        { uid: 1, envelope: { messageId: '<a>' } },
        { uid: 2, envelope: { messageId: '<b>' } },
      ]),
    );
    mockFindParsed.mockResolvedValue(new Set<string>());
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<a>', text: 't' });
    mockHandleIncoming.mockResolvedValue({ status: 'duplicate' });

    await pollGmailStayfolioInbox();

    expect(mockClient.download).toHaveBeenCalledTimes(2);
  });

  it('Message-ID 가 없는 메일은 폴러가 쓰는 대체 키(gmail-uid-N)로 조회한다', async () => {
    mockClient.search.mockResolvedValue([42]);
    mockClient.fetch.mockImplementation(() => envelopes([{ uid: 42, envelope: {} }]));
    mockFindParsed.mockResolvedValue(new Set(['gmail-uid-42']));

    const result = await pollGmailStayfolioInbox();

    expect(mockFindParsed).toHaveBeenCalledWith('stayfolio_email', ['gmail-uid-42']);
    expect(mockClient.download).not.toHaveBeenCalled();
    expect(result.duplicate).toBe(1);
  });

  it('검색 결과가 없으면 봉투 조회·DB 조회를 하지 않는다', async () => {
    mockClient.search.mockResolvedValue([]);
    await pollGmailStayfolioInbox();
    expect(mockClient.fetch).not.toHaveBeenCalled();
    expect(mockFindParsed).not.toHaveBeenCalled();
  });

  it('★ 아임웹: 일반 예약은 <id>, 월간구독 제목은 subscription:<id> 로 조회한다(수집 경로와 같은 분기)', async () => {
    mockClient.search.mockResolvedValue([10, 11]);
    mockClient.fetch.mockImplementation(() =>
      envelopes([
        { uid: 10, envelope: { messageId: '<iw-a>', subject: '[스테이 온 페이지] 예약이 접수되었습니다.' } },
        {
          uid: 11,
          envelope: {
            messageId: '<sub-a>',
            subject: '[스테이 온 페이지] 월간구독4개월 신청에 새 응답이 접수되었습니다.',
          },
        },
      ]),
    );
    mockFindParsed.mockResolvedValue(new Set(['<iw-a>', 'subscription:<sub-a>']));

    const result = await pollGmailImwebInbox();

    expect(mockFindParsed).toHaveBeenCalledWith('imweb_email', ['<iw-a>', 'subscription:<sub-a>']);
    expect(mockClient.download).not.toHaveBeenCalled();
    expect(result).toEqual({ checked: 2, parsed: 0, duplicate: 2, parseFailed: 0, ignored: 0, errors: [] });
  });
});

describe('pollGmailImwebInbox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.fetch.mockImplementation(() => envelopes([]));
    mockFindParsed.mockResolvedValue(new Set<string>());
    mockClient.getMailboxLock.mockResolvedValue(mockLock);
    process.env.GMAIL_MAIL_USER = 'test@gmail.com';
    process.env.GMAIL_MAIL_APP_PASSWORD = 'app-pw';
  });

  it('전용 릴레이 계정(misomamy@naver.com) 발신자로 좁혀 검색한다(제목은 브랜드별로 달라 필터링 안 함)', async () => {
    mockClient.search.mockResolvedValue([]);
    await pollGmailImwebInbox();

    expect(mockClient.search).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'misomamy@naver.com',
        since: expect.any(Date),
      }),
      expect.anything(),
    );
    expect(mockClient.search).toHaveBeenCalledWith(
      expect.not.objectContaining({ subject: expect.anything() }),
      expect.anything(),
    );
  });

  it('★ 안전장치: seen 여부로 거르지 않는다(같은 개인 메일함이라 stayfolio와 동일한 위험)', async () => {
    mockClient.search.mockResolvedValue([]);
    await pollGmailImwebInbox();

    expect(mockClient.search).toHaveBeenCalledWith(
      expect.not.objectContaining({ seen: expect.anything() }),
      expect.anything(),
    );
  });

  it('정상 파싱된 메일은 imweb_email 소스로 저장되고 읽음 처리된다', async () => {
    mockClient.search.mockResolvedValue([701]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<iw-1>', text: '예약 내용' });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r2' });

    const result = await pollGmailImwebInbox();

    expect(result).toEqual({ checked: 1, parsed: 1, duplicate: 0, parseFailed: 0, ignored: 0, errors: [] });
    expect(mockHandleIncoming).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'imweb_email', externalId: '<iw-1>' }),
    );
    expect(mockClient.messageFlagsAdd).toHaveBeenCalledWith(
      { uid: '701' },
      ['\\Seen'],
      { uid: true },
    );
  });

  it('DB 오류 시 읽음 처리 안 함(재시도 위해)', async () => {
    mockClient.search.mockResolvedValue([9]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({ messageId: '<m9>', text: 't' });
    mockHandleIncoming.mockRejectedValue(new Error('DB down'));

    const result = await pollGmailImwebInbox();

    expect(result.errors).toHaveLength(1);
    expect(mockClient.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('★ 제목이 월간구독 신청이면 구독 수집기로 보내고 예약 수집기는 부르지 않는다(읽음 처리 포함)', async () => {
    mockClient.search.mockResolvedValue([801]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    const date = new Date('2026-10-14T23:53:08Z');
    mockParsed.mockResolvedValue({
      messageId: '<sub-1>',
      subject: '[스테이 온 페이지] 월간구독4개월 신청에 새 응답이 접수되었습니다.',
      text: '이름\n홍길동',
      date,
    });
    mockHandleSubscription.mockResolvedValue({ status: 'parsed' });

    const result = await pollGmailImwebInbox();

    expect(mockHandleSubscription).toHaveBeenCalledWith({
      externalId: '<sub-1>',
      raw: '제목: [스테이 온 페이지] 월간구독4개월 신청에 새 응답이 접수되었습니다.\n이름\n홍길동',
      appliedAt: date,
    });
    expect(mockHandleIncoming).not.toHaveBeenCalled();
    expect(result).toEqual({ checked: 1, parsed: 1, duplicate: 0, parseFailed: 0, ignored: 0, errors: [] });
    expect(mockClient.messageFlagsAdd).toHaveBeenCalledWith({ uid: '801' }, ['\\Seen'], { uid: true });
  });

  it('★ 회귀: 일반 예약 메일(제목에 월간구독 없음)은 기존대로 handleIncoming', async () => {
    mockClient.search.mockResolvedValue([802]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<iw-2>',
      subject: '[스테이 온 페이지] 예약이 접수되어 입금 확인이 필요합니다.',
      text: '예약 내용',
    });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r9' });

    await pollGmailImwebInbox();

    expect(mockHandleIncoming).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'imweb_email', externalId: '<iw-2>' }),
    );
    expect(mockHandleSubscription).not.toHaveBeenCalled();
  });
});

describe('아임웹: 예약이 아닌 알림(회원 가입·입력폼 문의)은 파싱 없이 ignored 로 기록하고 건너뛴다', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.fetch.mockImplementation(() => envelopes([]));
    mockFindParsed.mockResolvedValue(new Set<string>());
    mockMarkIgnored.mockResolvedValue(undefined);
    mockClient.getMailboxLock.mockResolvedValue(mockLock);
    process.env.GMAIL_MAIL_USER = 'test@gmail.com';
    process.env.GMAIL_MAIL_APP_PASSWORD = 'app-pw';
  });

  it('★ 회원 가입 알림: handleIncoming 을 부르지 않고 ignored 기록 + 읽음 처리, parseFailed 로 세지 않는다', async () => {
    mockClient.search.mockResolvedValue([901]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<signup-1>',
      subject: '[스테이 온 페이지] 새로운 회원이 가입했습니다.',
      text: '새회원이 가입했습니다.',
    });

    const result = await pollGmailImwebInbox();

    expect(mockHandleIncoming).not.toHaveBeenCalled();
    expect(mockHandleSubscription).not.toHaveBeenCalled();
    expect(mockMarkIgnored).toHaveBeenCalledWith('imweb_email', '<signup-1>', expect.any(String));
    expect(mockClient.messageFlagsAdd).toHaveBeenCalledWith({ uid: '901' }, ['\\Seen'], { uid: true });
    expect(result).toEqual({ checked: 1, parsed: 0, duplicate: 0, parseFailed: 0, ignored: 1, errors: [] });
  });

  it('입력폼 문의(예약문의 등)도 같은 방식으로 무시한다', async () => {
    mockClient.search.mockResolvedValue([902]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<inq-1>',
      subject: '[스테이 온 페이지] 예약문의에 새 응답이 접수되었습니다.',
      text: '문의 내용',
    });

    const result = await pollGmailImwebInbox();

    expect(mockHandleIncoming).not.toHaveBeenCalled();
    expect(mockMarkIgnored).toHaveBeenCalledWith('imweb_email', '<inq-1>', expect.any(String));
    expect(result.ignored).toBe(1);
  });

  it('★ 월간구독 신청은 같은 "새 응답이 접수되었습니다" 꼴이어도 무시하지 않고 구독 경로로 간다', async () => {
    mockClient.search.mockResolvedValue([903]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<sub-2>',
      subject: '[스테이 온 페이지] 월간구독4개월 신청에 새 응답이 접수되었습니다.',
      text: '이름\n홍길동',
    });
    mockHandleSubscription.mockResolvedValue({ status: 'parsed' });

    const result = await pollGmailImwebInbox();

    expect(mockMarkIgnored).not.toHaveBeenCalled();
    expect(mockHandleSubscription).toHaveBeenCalledTimes(1);
    expect(result.ignored).toBe(0);
    expect(result.parsed).toBe(1);
  });

  it('★ 진짜 예약 메일은 무시하지 않는다', async () => {
    mockClient.search.mockResolvedValue([904]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<res-1>',
      subject: '[스테이 온 페이지] 예약이 접수되어 입금 확인이 필요합니다.',
      text: '예약 내용',
    });
    mockHandleIncoming.mockResolvedValue({ status: 'parsed', reservationId: 'r1' });

    const result = await pollGmailImwebInbox();

    expect(mockMarkIgnored).not.toHaveBeenCalled();
    expect(mockHandleIncoming).toHaveBeenCalledTimes(1);
    expect(result.ignored).toBe(0);
  });

  it('★ ignored 기록에 실패하면 읽음 처리하지 않고 오류로 남긴다(다음 폴링에서 재시도)', async () => {
    mockClient.search.mockResolvedValue([905]);
    mockClient.download.mockResolvedValue({ content: Buffer.from('raw') });
    mockParsed.mockResolvedValue({
      messageId: '<signup-2>',
      subject: '[스테이 온 페이지] 새로운 회원이 가입했습니다.',
      text: 't',
    });
    mockMarkIgnored.mockRejectedValue(new Error('DB down'));

    const result = await pollGmailImwebInbox();

    expect(result.errors).toHaveLength(1);
    expect(result.ignored).toBe(0);
    expect(mockClient.messageFlagsAdd).not.toHaveBeenCalled();
  });

  it('★ 사전 필터는 이미 ignored 인 메일도 건너뛴다(내려받지 않음)', async () => {
    mockClient.search.mockResolvedValue([906]);
    mockClient.fetch.mockImplementation(() =>
      envelopes([
        {
          uid: 906,
          envelope: { messageId: '<signup-3>', subject: '[스테이 온 페이지] 새로운 회원이 가입했습니다.' },
        },
      ]),
    );
    mockFindParsed.mockResolvedValue(new Set(['<signup-3>'])); // 'parsed' 또는 'ignored' 로 처리 완료

    const result = await pollGmailImwebInbox();

    expect(mockClient.download).not.toHaveBeenCalled();
    expect(result).toEqual({ checked: 1, parsed: 0, duplicate: 1, parseFailed: 0, ignored: 0, errors: [] });
  });
});
