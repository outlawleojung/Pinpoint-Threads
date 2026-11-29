import { logger } from '../../../config/logger.js';
import { prisma } from '../../../db/prisma.js';
import { getAccountContext } from './follower-sync.js';
import { PostKind, PostState } from '@prisma/client';
import { llm } from '../../../infra/llm/index.js';

/**
 * Pipeline B 스하리 카피라이터 (2026-11-28 재개편).
 *
 * 2026-11-22 "오프너+꼬리 폐지, 공식 풀만" 전제는 벤치마크를 잘못 해석.
 * 실제 벤치마크 TOP (BenchmarkPost 1795건 조사, 좋아요 300+):
 *   - 1250♥: "휴게소에서 차키 주웠는데 혹시 잃어버린 스친 있니?" (상황 질문)
 *   - 977♥:  "스레드 시작한 지 얼마 안 됐거나 같이 성장할 친구가 필요하다면..." (초대·설명)
 *   - 918♥:  "진짜 친구들 오늘 나 무시당했자나..." (감정 토로)
 *   - 736♥:  "힝... 첫스레드 썼는데 아무도 안봐줘써🥺" (애교 호소)
 *   - 709♥:  "마흔다섯에 다시 신입사원 됐어..." (자기 스토리)
 *   - 669♥:  "스레드 우습게 본거 후회된다. 5개월 꾸준히..." (성공담)
 *
 * TOP은 전부 "자기 공개/상황/스토리 + 스친 요청" 조합.
 * "스하리 남기면 반하리 감" 단순 공식은 중위권 이하.
 *
 * 설계: Account.personaPrompt + 벤치마크 TOP few-shot + 최근 14일 recentBodies 회피 → LLM 생성.
 */

/**
 * 스하리 토픽 태그 — **본문 텍스트 금지**.
 * Threads `topic_tag` 파라미터로만 부착.
 */
export const SHARING_TOPIC_TAG = '스하리1000명프로젝트';

/**
 * ★★ 사용자가 지침으로 지정한 원본 생성기 SKILL.md ★★
 * 출처: /Users/leones/Downloads/drive-download-20261129T005810Z-1-001/
 *         챗GPT 스하리 생성기 플러그인/skills/instructions/SKILL.md
 * 2026-11-29 사용자: "내가 올린 데이터는 지침으로 박으라고"
 */
const USER_SHARING_SKILL = `이 GPT는 어떤 역할을 하나요?
이 GPT는 인스타그램 스레드(Threads)에서 자주 쓰이는 짧고 강렬한 반말형 문장을 자동으로 생성합니다.
스레드에서 인기 있는 글 유형(리포스트 유도, 맞팔 선언, 소통 유도, 취향 공유 등)에 맞춰 랜덤하게 글귀를 만들어줍니다.

이 GPT는 어떻게 행동해야 하나요?

사용자가 "ㄱㄱ" 또는 "하나더"라고 입력하면, 아래 유형 중 하나를 랜덤으로 골라 짧은 반말 글귀를 한 개 생성합니다.

말투는 무조건 반말로, 스레드 특유의 친근하고 가벼운 느낌으로 작성합니다.

문장은 1~4줄 이내로 짧고 임팩트 있게 구성합니다.

이모지(🔥💬❤️🫶 등)는 사용을 최소화 합니다.

아래 유형과 예시 중 하나를 무작위로 선택해 "새로운" 글을 생성합니다:

리포스트 유도글
맞팔/맞리포 소통 선언
조회수·좋아요 부족 해결 요청

예시 문장들 (랜덤 생성 참고용)

<리포 집중> 지금 리포 달릴 사람?🔥
이 글 리포하면
너 글 싹 리포 간다 진심으로 💯
💬 댓글 + ❤️ 하트 + 🔁 맞리포 다 챙겨줄게 ㄱㄱ 🏃‍♀️

자는 시간만 빼고 바로 응답함
✔️ 스팔 = 맞팔
✔️ 리포 = 맞리포
뒷삭 싫어하니까 오래 보자 🙅🏻‍♂️

조회수 안 떠서 고민이지?
내가 리포로 살려줄게 💥
좋아요 + 댓글 + 팔로우 주면
바로 반응 간다 🫶


나도 곧 200!🔥
스친들 도와줘~
반하리 튀어갈게🙆

나의 쓰친이 되어줄랩??☺️
난 의리파거든 끝까지 함께가자!
2000명까지 도와줄 쓰친 모집 중 1/300


쓰레드 이제야 시작했다ㅠ
같이 알고리즘 한번 타보쟈!
천명 안된사람 내가 도와줄게 걱정마!😎
몽땅 반하리 간다🔥❤️


아직 1000명 안 된 스친이들
나도 부족하지만 내가 도와줄게‼️🔥
몽땅 스하리🩵갈게
우리 같이 성장하자‼️🌟
뒷삭 절대 없는 거 알지❓🫶🏻

나도 친구가 있으면 좋겠다...
스하리 해줄래?
나도 바로 갈게♡


안녕! 요즘 스레드가 아주 핫하다며?
나도 블루오션 입성! 같이 쑥쑥 크자!!
스친, 스하리 마구마구 하자🔥
맞팔, 맞하리 갈게 얼른 들어와줘!!!
😉
스친1000명프로젝트 달려보자


스레드 아직 블루오션 찬성🐟
우린 초창기 멤버라고 생각하고
다 같이 도와주며 스팔 합시다
하트+스팔만 해도 바로 달려가니까
스팔 꾹! 하트 꾹!❤️

스레드 블루오션 맞아?
내 글만 아무도 스하리 안해주는데,,,,,
나는 뒷삭도 없고 여기저기 너무 막누르고 다니는게 문젠거니?

계정 심폐소생술 필요한 스친 있어?
참고로 나는
3.5만명이야..
어제 리포해준 스친은
팔로워 300명 늘었어
도움줄게💙`;

export interface SharingCopyInput {
  accountId: string;
  variantCount?: number;
  /** 계정 간 훅 다양화 offset. 여러 계정 순회 시 각 계정마다 다른 훅 배정. */
  hookOffset?: number;
  /** 이 글이 실제 발행될 시각 — 요일/평일주말 정합 체크용. 생략 시 내일 아침 가정. */
  publishAt?: Date;
}

export interface SharingCopyResult {
  accountId: string;
  handle: string;
  followersCount: number;
  followerBucket: string;
  variants: Array<{
    body: string;
    hookLabel: string;
    referencesUsed: Array<{ id: string; sourceHandle: string; repliesCount: number }>;
  }>;
}

export class SharingBlacklistError extends Error {
  constructor(public term: string, public body: string, public soft = false) {
    super(`SHARING body contains forbidden ${soft ? 'pattern' : 'term'} "${term}": ${body.slice(0, 100)}`);
    this.name = 'SharingBlacklistError';
  }
}

// 하드 차단: 어떤 맥락에서도 금지 (스하리 본문에 쇼핑 링크 금지 룰)
const HARD_BLACKLIST = ['coupa.ng', 'coupang.com', 'musinsa.com', 'link.coupang', 'smartstore.naver'];

// 소프트 차단: 뻔한 광고·오글·반복 패턴 (사용자 피드백 기반)
const SOFT_BLACKLIST = [
  '사고쳤다', '사고쳤어', '일냈다', '일냈어',             // "사고쳤다" 패턴
  '존예', '갓템', '인생템', '필수템', '강추', '미쳤다',  // 오글
  '맘님들', '언니들',                                    // 셀럽·판매자 말투
  '여기서 찾', '여기 맞나', '여기 맞아',                 // 자문자답 메타 코멘트 (스레드에서 스레드 친구 찾는데 "여기서 찾아도 될까?")
  '이런 글 올려도', '이런 글 써도',
];

/** 최근 14일 스하리 본문 (전 계정) — LLM 반복 회피 참고용. */
async function loadRecentSharingBodies(limit: number): Promise<string[]> {
  try {
    const since = new Date(Date.now() - 14 * 864e5);
    const posts = await prisma.post.findMany({
      where: {
        kind: PostKind.SHARING,
        createdAt: { gte: since },
        generatedBody: { not: null },
        state: { notIn: [PostState.REJECTED, PostState.FAILED] },
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: { generatedBody: true },
    });
    return posts.map((p) => p.generatedBody).filter((b): b is string => !!b);
  } catch {
    return [];
  }
}

/**
 * 스하리 키워드 포함 && likesCount 상위 벤치마크 few-shot.
 * 광고·판매 글 필터링, 길이 300자 이하만.
 */
async function loadBenchmarkExamples(limit: number): Promise<string[]> {
  try {
    const items = await prisma.benchmarkPost.findMany({
      where: {
        OR: [
          { text: { contains: '스하리' } },
          { text: { contains: '반하리' } },
          { text: { contains: '스친' } },
        ],
        likesCount: { gte: 100 },
      },
      orderBy: { likesCount: 'desc' },
      take: 200,
      select: { text: true, likesCount: true, repliesCount: true },
    });
    const filtered = items.filter((b) => {
      const t = b.text?.trim() ?? '';
      if (!t || t.length > 300) return false;
      // 쇼핑/상품 홍보 글 제외
      if (/coupa\.ng|coupang\.com|musinsa\.com|쿠팡|무신사|할인|체험단|판매|판다|주문|배송/i.test(t)) return false;
      // 정치·시사 키워드 제외 (사용자 리스크 회피)
      if (/우파|좌파|보수|진보|정치|대통령|민주당|국민의힘/.test(t)) return false;
      return true;
    });
    return filtered.slice(0, limit).map((b) => b.text.trim());
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'loadBenchmarkExamples failed');
    return [];
  }
}

function buildSystemPrompt(
  persona: string,
  recentBodies: string[],
  benchmarks: string[],
  publishAt: Date,
  followersCount: number,
): string {
  const DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
  const kstMs = publishAt.getTime() + 9 * 3600 * 1000;
  const dayIdx = new Date(kstMs).getUTCDay();
  const dayName = DAY_NAMES[dayIdx];
  const isWeekend = dayIdx === 0 || dayIdx === 6;

  return `너는 Threads에서 "스하리" 글을 쓰는 사람이다.
스하리 = 스친(스레드 친구) + 하트 + 리포스트 **상호 교환 요청**.

══════════════════════════════════════════════════════════
[★ 공식 지침 (사용자가 직접 지정한 원본 생성기 SKILL) ★]
아래 지침은 사용자가 공식적으로 지정한 레퍼런스 생성기의 원문이다. 이 지침과 예시 패턴을 그대로 따른다.
──────────────────────────────────────────────────────────
${USER_SHARING_SKILL}
──────────────────────────────────────────────────────────
━ 위 지침은 **사용자 공식 지침** ━
※ 예시 문장은 **그대로 복붙 금지** (톤·구조·CTA 방식만 참고).
══════════════════════════════════════════════════════════

[스하리·반하리 개념]
- 스하리 = 상대가 나에게 하는 것 (받는 것).
- 반하리 = 내가 상대에게 하는 것 (가는 것).
- 자연스러운 조합: "스하리 남겨줘 → 반하리 갈게."

[★ 본질 — 스하리는 일상 썰이 아니다 ★]
스하리 글은 **"서로 리포/맞팔/하트 교환하자"는 명확한 상호 이익 계약 톤**이다.
자기가 뭘 먹었는지·뭘 깨뜨렸는지·오늘 뭘 했는지 쓰는 게 아니다.

❌ 절대 금지 (스하리가 아니라 **일상 에세이**):
- "아침에 텀블러 뚜껑 안 잠궜다가 가방 속이 홍수남..."
- "출근 전 머그컵 씻다가 깨먹음..."
- "오트밀에 프로틴 타서 먹는 루틴 며칠째..."
- "밤에 혼자 앉아있으면 괜히 폰만 들여다보게 됨..."

✅ 올바른 스하리 (상호 이익 계약):
- "지금 리포 달릴 사람? 이 글 리포하면 네 글 싹 리포 간다 진심으로"
- "스팔 = 맞팔, 리포 = 맞리포, 뒷삭 싫어하니까 오래 보자"
- "조회수 안 떠서 고민이지? 좋아요 + 댓글 + 팔로우 주면 바로 반응 간다"
- "아직 1000명 안 된 스친이들 모여라, 몽땅 스하리 갈게 같이 성장하자"
- "자는 시간만 빼고 바로 응답함. 스친 늘리고 싶은 사람만"

[스하리 글 3가지 유형 — 반드시 하나만 선택]
① **리포 유도형** — "리포하면 리포 간다" 식 명시적 교환 제안
② **맞팔/맞리포 소통 선언형** — "스팔=맞팔, 뒷삭 없음" 식 규칙 선언
③ **조회수·성장 요청형** — "심폐소생 필요한 스친?", "1000명 아직인 사람 모여라" 식 공동 성장 제안

[레퍼런스 패턴 (복붙 금지, 형식·톤만 참고)]
- "지금 리포 달릴 사람?🔥 이 글 리포하면 너 글 싹 리포 간다 진심으로"
- "자는 시간만 빼고 바로 응답함, 스팔 = 맞팔, 리포 = 맞리포, 뒷삭 싫어하니까 오래 보자"
- "조회수 안 떠서 고민이지? 내가 리포로 살려줄게. 좋아요 + 댓글 + 팔로우 주면 바로 반응 간다"
- "나도 곧 500!🔥 스친들 도와줘, 반하리 튀어갈게"
- "아직 1000명 안 된 스친이들, 나도 부족하지만 같이 성장하자. 몽땅 스하리 갈게"
- "계정 심폐소생술 필요한 스친 있어? 참고로 나는 ${followersCount}명이야"

[포맷]
- **1~4줄, 짧고 임팩트** (레퍼런스 생성기 명시)
- **이모지 최소 (0~2개만)**. 🔥 💬 ❤️ 🫶 🩵 🙋‍♀️ 중 선택.
- **반말 필수**, Threads 커뮤니티 톤
- 설명체 ❌ · 교과서톤 ❌ · 긴 서사 ❌
- 말줄임표(...)·불릿·하이픈 금지

[계정 현재 팔로워: ${followersCount}명]
- 팔로워 수 글에 자연스럽게 녹여도 됨 ("지금 ${followersCount}명인데 500 가자", "곧 ${Math.floor(followersCount / 100 + 1) * 100}!")
${followersCount >= 100
  ? `- **"스린이·첫스레드·방금 시작·아는 사람 하나도 없어·아무도 안 봐줘" 거짓 호소 완전 금지** (이 계정은 이미 ${followersCount}명 있다).`
  : '- 팔로워 100 미만. 신입 호소 OK ("스린이", "이제 막 시작").'}

[발행 요일: ${dayName}요일 ${isWeekend ? '(주말)' : '(평일)'}]
- 스하리 글은 **즉시성·"지금 ㄱㄱ" 톤이 핵심** → 보통 요일/시간 언급 안 함.
- 언급한다면 ${isWeekend ? '**주말 톤** — 출근·회사·학교·등교·야근·퇴근 X. 늦잠·주말 아침·여유 OK.' : '**평일 톤** — 출근·점심·업무 OK.'}
- 공통 금지: 밤에·자기 전·저녁에·새벽에·심야 같은 저녁/밤 묘사.

[최근 14일 발행한 스하리 — 중복 금지]
${recentBodies.slice(0, 15).map((b, i) => `${i + 1}. ${b.slice(0, 120)}`).join('\n') || '(없음)'}

[DB 벤치마크 참고 (복붙 금지)]
${benchmarks.map((b, i) => `${i + 1}. ${b}`).join('\n')}

[페르소나 — 말투 뉘앙스·이모지 취향만 참고. 신원·가족·직업 X]
${persona}

[절대 금지]
- 쿠팡·무신사·상품 링크, 모델명, 상품 묘사
- "사고쳤다·일냈다·존예·갓템·인생템·강추·미쳤다·맘님들·언니들"
- 시사·정치 (우파/좌파/보수/진보)
- **개인정보 노출** (페르소나에 적혀있어도 글에 쓰면 안 됨):
  * 나이 숫자, 지역(동/구/시), **가족 전체**(애·아들·딸·남편·아내·육아·등원), 직장·학교·병원명
- **일상 에세이** — "텀블러·커피·오트밀·장바구니" 같은 자기 루틴/사건 공유 글 X

[출력]
반드시 JSON 배열. ${'variantCount'}개는 **서로 다른 유형**(리포유도 / 맞팔선언 / 성장요청)에서 선택.
다른 텍스트 X.`;
}

export async function generateSharingCopy(
  input: SharingCopyInput,
): Promise<SharingCopyResult> {
  const variantCount = input.variantCount ?? 1;
  const account = await prisma.account.findUniqueOrThrow({
    where: { id: input.accountId },
    select: { id: true, handle: true, personaPrompt: true },
  });
  const context = await getAccountContext(input.accountId);

  const [recentBodies, benchmarks] = await Promise.all([
    loadRecentSharingBodies(30),
    loadBenchmarkExamples(10),
  ]);

  // 발행 예정 시각 — 없으면 "내일 아침 08:30" 가정 (요일 정합 체크용 fallback)
  const publishAt = input.publishAt ?? (() => {
    const t = new Date();
    t.setDate(t.getDate() + 1);
    t.setHours(8, 30, 0, 0);
    return t;
  })();

  const system = buildSystemPrompt(account.personaPrompt, recentBodies, benchmarks, publishAt, context.followersCount);

  // 유형 할당 — hookOffset으로 시작 유형 결정, variant별로 다른 유형.
  // 각 유형의 중심 CTA는 다르지만, 서로 자연스럽게 섞여도 OK (극단 금지 X, 균형).
  const TYPES = [
    {
      name: '맞팔(스팔) 선언형',
      desc: '"스팔하면 맞팔, 뒷삭 없음" 식 계정 운영 규칙·의리 어필. 중심 CTA는 "스팔/맞팔"이지 리포가 아님.',
      example: '자는 시간만 빼고 바로 응답함. 스팔하면 바로 맞팔 감. 뒷삭 싫어하니까 오래 보자',
    },
    {
      name: '쓰친 요청·감성형',
      desc: '"나의 쓰친 되어줄래?", "친구 하자" 식 감성·친밀 어필. 거래 톤보다 담백한 요청.',
      example: '나도 친구가 있으면 좋겠다. 스하리 해줄래? 나도 바로 갈게',
    },
    {
      name: '성장 동반자형',
      desc: '"N명 아직인 스친들 같이 성장하자" 식 공동 성장 제안. 수치 목표 있으면 효과적.',
      example: '아직 1000명 안 된 스친이들, 나도 부족하지만 같이 성장하자',
    },
    {
      name: '스하리 투정·귀여운 호소형',
      desc: '"내 글만 아무도 스하리 안해주네", "반하리 안 오면 서운함" 식 귀여운 호소. 자기 상황 ("곧 N명", "요즘 조회수 뚝") + 호소.',
      example: '곧 500 간다! 스친들 도와줘~ 반하리 튀어갈게',
    },
    {
      name: '블루오션·알고리즘형',
      desc: '"스레드 블루오션! 같이 타자", "알고리즘 한번 타보자" 식 시장 기회 공유. 신입이 흔히 쓰는 각도.',
      example: '요즘 스레드 블루오션이라던데 같이 알고리즘 타보자. 스친들 손들어',
    },
    {
      name: '리포 교환형',
      desc: '"이 글 리포하면 네 글 싹 리포 간다" 식 명시적 상호 리포 교환. 즉시성 ㄱㄱ 톤.',
      example: '지금 리포 달릴 사람? 이 글 리포하면 네 글 싹 리포 간다 진심으로',
    },
  ] as const;
  const typeStart = (input.hookOffset ?? 0) % TYPES.length;
  const assignments = Array.from({ length: variantCount }, (_, i) => TYPES[(typeStart + i) % TYPES.length]!);

  const userMsg = `스하리 글 ${variantCount}개를 생성하라. 각 variant는 **반드시 지정된 유형의 중심 CTA**를 쓴다.

${assignments.map((t, i) => `[variant ${i + 1}] 유형: ${t.name}
  - 설명: ${t.desc}
  - 레퍼런스 톤 예시 (복붙 X, 톤만 참고): "${t.example}"`).join('\n\n')}

규칙 (적당히·골고루):
- 각 variant의 **중심 CTA는 지정 유형**을 따른다. 다른 CTA 단어(스팔/스하리/리포/반하리 등)가 자연스럽게 섞여도 OK — 단, **중심은 유지**.
- 특정 단어(특히 "리포")만 반복 과용 X. 스하리 어휘(스친·스팔·맞팔·스하리·반하리·리포·하트)를 자연스럽게 섞어라.
- 다른 계정이 이미 "지금 N명인데 리포 달릴 사람 구함" 같은 공식 썼다면 다른 문장 구조로 변주.
- 1~4줄, 짧고 임팩트, 이모지 0~2개.
- 반드시 아래 JSON 배열만:
[${Array.from({ length: variantCount }, () => '{"body":"..."}').join(',')}]`;

  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await llm().complete({
      tier: 'main',
      system,
      userParts: [{ type: 'text', text: userMsg }],
      maxOutputTokens: 1500,
      thinking: 'disabled',
    });

    let parsed: Array<{ body?: unknown }>;
    try {
      const txt = result.text.trim();
      const jsonMatch = txt.match(/\[[\s\S]*\]/);
      if (!jsonMatch) throw new Error('no json array in output');
      parsed = JSON.parse(jsonMatch[0]);
      if (!Array.isArray(parsed)) throw new Error('parsed not array');
    } catch (e) {
      logger.warn(
        { handle: account.handle, attempt, err: (e as Error).message, raw: result.text.slice(0, 200) },
        'sharing copy JSON parse fail',
      );
      continue;
    }

    const variants: SharingCopyResult['variants'] = [];
    let blockedReason: string | null = null;
    for (const v of parsed) {
      const body = typeof v?.body === 'string' ? (v.body as string).trim() : '';
      if (!body) { blockedReason = 'empty body'; break; }

      const hard = HARD_BLACKLIST.find((t) => body.toLowerCase().includes(t));
      if (hard) { blockedReason = `hard:${hard}`; break; }
      const soft = SOFT_BLACKLIST.find((t) => body.includes(t));
      if (soft) { blockedReason = `soft:${soft}`; break; }

      if (body.length < 30) { blockedReason = `too_short:${body.length}`; break; }
      if (body.length > 400) { blockedReason = `too_long:${body.length}`; break; }

      variants.push({ body, hookLabel: 'llm', referencesUsed: [] });
    }

    if (blockedReason || variants.length === 0) {
      logger.warn(
        { handle: account.handle, attempt, blockedReason, parsedLen: parsed.length },
        'sharing copy blocked, retrying',
      );
      continue;
    }

    logger.info(
      {
        accountId: account.id, handle: account.handle,
        followers: context.followersCount,
        variantsProduced: variants.length,
        attempt, benchmarksUsed: benchmarks.length,
        recentBodiesChecked: recentBodies.length,
      },
      'sharing copy generated (LLM + persona + benchmark few-shot)',
    );
    return {
      accountId: account.id, handle: account.handle,
      followersCount: context.followersCount, followerBucket: context.followerBucket,
      variants,
    };
  }

  throw new Error(`sharing copy generation failed after ${maxAttempts} attempts for @${account.handle}`);
}
