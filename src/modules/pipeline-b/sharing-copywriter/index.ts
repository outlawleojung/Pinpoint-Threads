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

/**
 * 최근 14일 스하리 본문 두 종류 로드.
 *   - kept: REJECTED/FAILED 제외 → 발행된/대기 중 바디 (중복 금지용)
 *   - userRejected: admin이 텔레그램으로 폐기 or 룰 미준수 사유로 폐기한 바디
 *     → "이런 식의 문구는 사용자가 명시적으로 폐기함" 블랙리스트. LLM이 **피해야 할 패턴**으로 학습.
 *
 * 2026-12-01 사용자 지적 ("왜 매번 같은 문구")의 핵심 원인:
 *   이전엔 state: { notIn: [REJECTED, FAILED] } 로 **사용자 폐기 문구를 회피 목록에서 뺐음** →
 *   LLM이 폐기 바디를 못 보니 같은 패턴을 다음 생성 때 또 뽑음.
 */
async function loadRecentSharing(limit: number): Promise<{ kept: string[]; userRejected: string[] }> {
  try {
    const since = new Date(Date.now() - 14 * 864e5);
    const posts = await prisma.post.findMany({
      where: {
        kind: PostKind.SHARING,
        createdAt: { gte: since },
        generatedBody: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: limit * 3, // 폐기 포함 넉넉히 가져와서 분리
      select: { generatedBody: true, state: true, rejectionReason: true },
    });
    const kept: string[] = [];
    const userRejected: string[] = [];
    for (const p of posts) {
      if (!p.generatedBody) continue;
      if (p.state === PostState.REJECTED) {
        // FAILED 는 시스템 오류라 학습 대상 X. 사용자가 뺀 것만 블랙리스트에 넣음.
        userRejected.push(p.generatedBody);
      } else if (p.state !== PostState.FAILED) {
        kept.push(p.generatedBody);
      }
    }
    return {
      kept: kept.slice(0, limit),
      userRejected: userRejected.slice(0, limit),
    };
  } catch {
    return { kept: [], userRejected: [] };
  }
}

/**
 * 벤치마크 풀 로드. 좋아요 100+ 스하리 키워드 포함, 길이 300 이하, 광고·정치 제외.
 *
 * 2026-12-01 리팩터: TOP 200 고정 → **전체 적격 풀 반환**. 호출자가 랜덤 샘플.
 *   이전엔 매번 좋아요 top 10이 들어가서 LLM이 보는 예시가 동일 → 같은 톤 재생산.
 */
async function loadBenchmarkPool(): Promise<string[]> {
  try {
    const items = await prisma.benchmarkPost.findMany({
      where: {
        OR: [
          { text: { contains: '스하리' } },
          { text: { contains: '반하리' } },
          { text: { contains: '스친' } },
          { text: { contains: '맞팔' } },
          { text: { contains: '맞리포' } },
        ],
        likesCount: { gte: 100 },
      },
      orderBy: { likesCount: 'desc' },
      take: 500,
      select: { text: true, likesCount: true },
    });
    return items
      .map((b) => b.text?.trim() ?? '')
      .filter((t) => {
        if (!t || t.length > 300) return false;
        if (/coupa\.ng|coupang\.com|musinsa\.com|쿠팡|무신사|할인|체험단|판매|판다|주문|배송/i.test(t)) return false;
        if (/우파|좌파|보수|진보|정치|대통령|민주당|국민의힘/.test(t)) return false;
        return true;
      });
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'loadBenchmarkPool failed');
    return [];
  }
}

/** Fisher-Yates shuffle (seed 고정 시 결과 재현 가능). */
function shuffle<T>(arr: readonly T[], seed: number): T[] {
  const a = [...arr];
  let s = seed || 1;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i]!, a[j]!] = [a[j]!, a[i]!];
  }
  return a;
}

/** 유형별 키워드 매칭. 폴백 예시는 공식 지침(USER_SHARING_SKILL)의 대표 패턴. */
const TYPE_KEYWORDS: Record<string, { patterns: RegExp[]; fallback: string }> = {
  '맞팔 선언형': {
    patterns: [/스팔.*맞팔|맞팔.*스팔|뒷삭/],
    fallback: '스팔 = 맞팔, 리포 = 맞리포. 뒷삭 싫어하니까 오래 보자',
  },
  '쓰친 요청·감성형': {
    patterns: [/친구.*있.*면|쓰친.*되어|친구.*하자/],
    fallback: '나도 친구가 있으면 좋겠다. 스하리 해줄래? 나도 바로 갈게',
  },
  '성장 동반자형': {
    patterns: [/같이 성장|같이 쑥쑥|같이 크자|도와줄게/],
    fallback: '아직 1000명 안 된 스친이들, 나도 부족하지만 같이 성장하자',
  },
  '스하리 투정·귀여운 호소형': {
    patterns: [/서운|아무도.*안|내 글만/],
    fallback: '내 글만 스하리 안 오네. 누가 좀 남겨줘',
  },
  '블루오션·알고리즘형': {
    patterns: [/블루오션|알고리즘|초창기/],
    fallback: '스레드 아직 블루오션. 같이 알고리즘 타자',
  },
  '리포 교환형': {
    patterns: [/리포 달릴|싹 리포|맞리포/],
    fallback: '지금 리포 달릴 사람? 네 글 싹 리포 간다',
  },
};

function pickExampleForType(typeName: string, pool: readonly string[], seed: number): string {
  const spec = TYPE_KEYWORDS[typeName];
  if (!spec) return '';
  const matched = pool.filter((t) => spec.patterns.some((re) => re.test(t)));
  if (matched.length === 0) return spec.fallback;
  return shuffle(matched, seed)[0] ?? spec.fallback;
}

function buildSystemPrompt(
  persona: string,
  kept: string[],
  userRejected: string[],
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
[★ 공식 지침 (사용자 지정 원본 생성기 SKILL) ★]
${USER_SHARING_SKILL}
──────────────────────────────────────────────────────────
※ 위 지침·예시의 **톤·구조·CTA 방식만 참고**. 문장 그대로 쓰지 말 것.
══════════════════════════════════════════════════════════

[스하리·반하리 개념]
- 스하리 = 상대가 나에게 하는 것 (받는 것).
- 반하리 = 내가 상대에게 하는 것 (가는 것).
- 자연스러운 조합: "스하리 남겨줘 → 반하리 갈게."

[본질]
스하리 = **"서로 리포/맞팔/하트 교환하자"는 상호 이익 계약 톤**.
자기 아침 루틴·사건 묘사가 아니다. 일상 에세이 금지.

[포맷]
- 1~4줄, 짧고 임팩트.
- 이모지 0~2개 (🔥 💬 ❤️ 🫶 🩵 중).
- 반말, Threads 커뮤니티 톤.
- 설명체·교과서톤·긴 서사·말줄임표·불릿·하이픈 금지.

[계정 현재 팔로워: ${followersCount}명]
${followersCount >= 100
  ? `- 이 계정은 **이미 ${followersCount}명** 있다. "스린이·첫스레드·방금 시작·아는 사람 하나도 없어·아무도 안 봐줘" 거짓 호소 **완전 금지**.
- 팔로워 수 자연스럽게 녹여도 OK ("${followersCount}명인데 ${Math.ceil((followersCount + 50) / 100) * 100} 가자", "곧 ${Math.ceil((followersCount + 50) / 100) * 100}").`
  : '- 팔로워 100 미만. 신입 호소 OK ("스린이", "이제 막 시작").'}

[발행 요일: ${dayName}요일 ${isWeekend ? '(주말)' : '(평일)'}]
- 스하리 글은 보통 요일/시간 언급 안 함 ("지금 ㄱㄱ" 즉시성 톤).
- 언급한다면 ${isWeekend ? '**주말 톤** — 출근·회사·학교·등교·퇴근 X.' : '**평일 톤** — 출근·점심·업무 OK.'}
- 공통 금지: 밤에·자기 전·저녁에·새벽에·심야 같은 저녁/밤 묘사.

══════════════════════════════════════════════════════════
[★★★ 사용자가 폐기한 문구 — 절대 같은 식으로 쓰지 말 것 ★★★]
아래는 사용자가 "이거 아니다"라고 명시적으로 폐기한 최근 바디들이다.
**같은 톤·같은 공식·같은 소재 금지.** 문장 구조·중심 소재·CTA 조합이 아래와 겹치면 리젝.
${userRejected.length > 0
  ? userRejected.slice(0, 20).map((b, i) => `${i + 1}. ${b.slice(0, 150)}`).join('\n')
  : '(없음)'}
══════════════════════════════════════════════════════════

[최근 발행·대기 중 스하리 — 중복 금지]
${kept.slice(0, 15).map((b, i) => `${i + 1}. ${b.slice(0, 120)}`).join('\n') || '(없음)'}

[DB 벤치마크 참고 (랜덤 샘플, 복붙 금지)]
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
반드시 JSON 배열. 다른 텍스트 X.`;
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

  // 재료 다양화 — 매 호출마다 다른 샘플이 LLM에 들어가야 같은 패턴 반복 안 됨.
  const [recent, benchmarkPool] = await Promise.all([
    loadRecentSharing(30),
    loadBenchmarkPool(),
  ]);

  // 호출마다 다른 샘플 — 시간+accountId+hookOffset 조합으로 seed
  const seed = Date.now() + account.id.charCodeAt(0) * 7919 + (input.hookOffset ?? 0) * 31;
  const benchmarks = shuffle(benchmarkPool, seed).slice(0, 12);

  // 발행 예정 시각 — 없으면 "내일 아침 08:30" 가정 (요일 정합 체크용 fallback)
  const publishAt = input.publishAt ?? (() => {
    const t = new Date();
    t.setDate(t.getDate() + 1);
    t.setHours(8, 30, 0, 0);
    return t;
  })();

  const system = buildSystemPrompt(
    account.personaPrompt,
    recent.kept,
    recent.userRejected,
    benchmarks,
    publishAt,
    context.followersCount,
  );

  // 유형 정의 — example 은 DB 벤치마크에서 매번 랜덤 선택 (하드코딩 금지).
  const TYPES = [
    { name: '맞팔 선언형', desc: '"스팔=맞팔, 뒷삭 없음" 식 계정 운영 규칙·의리 어필. 중심 CTA는 "스팔/맞팔".' },
    { name: '쓰친 요청·감성형', desc: '"쓰친 되어줄래?", "친구 하자" 식 감성·친밀 어필. 거래 톤보다 담백한 요청.' },
    { name: '성장 동반자형', desc: '"N명 아직인 스친들 같이 성장하자" 식 공동 성장 제안.' },
    { name: '스하리 투정·귀여운 호소형', desc: '"내 글만 스하리 안 오네" 식 귀여운 호소. 자기 상황 + 호소.' },
    { name: '블루오션·알고리즘형', desc: '"스레드 블루오션! 같이 타자" 식 시장 기회 공유. 팔로워 100+ 계정은 과하게 신입 톤 X.' },
    { name: '리포 교환형', desc: '"이 글 리포하면 네 글 싹 리포 간다" 식 명시적 상호 리포 교환.' },
  ] as const;
  const typeStart = (input.hookOffset ?? 0) % TYPES.length;
  const assignments = Array.from({ length: variantCount }, (_, i) => {
    const t = TYPES[(typeStart + i) % TYPES.length]!;
    const example = pickExampleForType(t.name, benchmarkPool, seed + i * 97);
    return { ...t, example };
  });

  const userMsg = `스하리 글 ${variantCount}개를 생성하라.

${assignments.map((t, i) => `[variant ${i + 1}] 유형: ${t.name}
  설명: ${t.desc}
  이 유형 실제 벤치마크 예시 (톤만 참고, 복붙 금지): "${t.example}"`).join('\n\n')}

규칙:
- **중심 CTA는 지정 유형**을 따르되, 다른 CTA 어휘(스팔/스하리/리포/반하리 등)가 섞여도 OK.
- 특정 단어(특히 "리포", "진심으로", "네 글 싹")만 반복 과용 X. 어휘를 다양화.
- **위 "폐기 블랙리스트"와 톤·공식이 겹치면 리젝.** 문장 구조·중심 소재·조합까지 다르게.
- 다른 계정과 같은 날 같은 공식("지금 N명인데 리포 달릴 사람", "네 글 싹 리포 간다") 재사용 X.
- 1~4줄, 짧고 임팩트, 이모지 0~2개.
- JSON 배열만 출력:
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
        attempt,
        benchmarksUsed: benchmarks.length,
        keptChecked: recent.kept.length,
        userRejectedChecked: recent.userRejected.length,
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
