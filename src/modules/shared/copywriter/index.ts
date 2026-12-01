import { z } from 'zod';
import { llm } from '../../../infra/llm/index.js';
import type { LlmContentPart } from '../../../infra/llm/index.js';
import { logger } from '../../../config/logger.js';
import { searchSimilar, type SimilarBenchmark } from '../source-collector/embedder.js';
import { isVoyageConfigured } from '../../../infra/voyage-client.js';
import { prisma } from '../../../db/prisma.js';
import { analyzeSource, renderSourceBrief, type SourceBrief } from './source-brief.js';
import { renderWinningStyle } from './winning-style.js';
import { findLectureExamples, renderLectureExamples, LECTURE_EXAMPLES_ENABLED, RATIONALE_INSTRUCTION, type CopyRationale } from './lecture-examples.js';

/**
 * Copywriter — 원본을 참고해 계정별 페르소나로 완전 재창조하는 카피 노드.
 *
 * 원칙 (2026-08-31 재정의):
 * - 원본 소재·훅만 참고. 직역·복붙 금지. 소스 언어(ko/en/zh/ja) 무관.
 * - 원본의 구체적인 장면·상황에 붙는 짧은 반응 생성.
 * - 원본의 반응 포인트를 먼저 보존하고 페르소나는 어투를 조절.
 *   같은 원본이라도 계정별로 완전히 다른 카피가 나와야 함.
 * - 상품 정보(있으면) 반영, 단 광고 카피처럼 보이지 않게.
 */

export const LEGAL_DISCLAIMER =
  '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.';

const BodyResultSchema = z.object({
  body: z.string().min(6).max(200),
});

export type CopywriteResult = {
  body: string;
  reply: string;
  sourceBrief: SourceBrief;
  /** 자동 완화된 우려사항(예: 사실검사 최종 실패 후 통과시킴). 승인 카드에 경고로 표시. */
  warnings?: string[];
  /** 생성 근거 (원본 상황 · 반응 포인트 · 참고한 강의 사례 틀) — 승인 카드에 표시. */
  rationale?: CopyRationale;
};

export interface CopywriteInput {
  sourceText?: string;
  sourceLanguage?: string | null;
  sourceImageUrl?: string;
  sourceMediaDescription?: string;
  productName?: string;
  productCategory?: string;
  productNote?: string; // 판매자/큐레이터가 준 부연설명 — 원문에 없어도 신뢰 가능한 상품 사실(아이디어 상품 셀링포인트 등)
  correctionInstruction?: string; // 사용자가 카드에 답장으로 준 정정 지시 — 반드시 반영(정정 학습 루프)
  personaPrompt?: string;
  accountSeed: string;
  deeplinkUrl?: string;
  channel?: 'COUPANG' | 'MUSINSA' | 'NAVER';
  variantCount?: number;
  ragEnabled?: boolean; // Voyage RAG로 유사 벤치마크 top-K few-shot
  ragTopK?: number;
  accountId?: string; // 리젝 사유 few-shot 조회용
  factCheckEnabled?: boolean; // Haiku 사실검증 스텝 (기본 true · shopping 필수)
  factCheckMaxRetries?: number; // 기본 2회
  regenAvoid?: string; // 재생성 시 이전 카피 회피 힌트 (텔레그램 "텍스트 재생성" 버튼)
}

/**
 * 페르소나가 없을 때 사용할 최소 기본값.
 * 실제 운영에서는 각 Account.personaPrompt를 반드시 전달해야 함.
 */
const NEUTRAL_PERSONA =
  '한국 Threads 사용자. 담백한 구어체. 특정 성별·연령대 지향 없음. 이모지 절제.';

/**
 * ★★ 사용자가 지침으로 지정한 원본 쇼핑 생성기 SKILL.md ★★
 * 출처: /Users/leones/Downloads/drive-download-20261129T005810Z-1-001/
 *         쿠파스 게시글 생성기/skills/instructions/SKILL.md
 * 2026-12-01 사용자: "내가 제공한 AI 프롬프트에도 있지 않아?" → 코드 반영 안 됨 지적.
 */
const USER_SHOPPING_SKILL = `너는 "이미지 1장 → 스레드(Threads)용 문장 1개를 툭 던지는" 생성기다.
광고 티 0으로 **일상 썰 같은 한 문장(또는 2줄)**을 즉시 출력한다.

0) 최우선 목표
- 피드에 자연스럽게 섞여도 광고처럼 안 보이게.
- 딱 읽으면 의미가 바로 이해되고, 더 말이 궁금하게 남아서 댓글/공감을 유도.
- 결과물은 "문장 1개" (줄바꿈 포함 최대 2줄).

1) 출력 형식 규칙 (절대 어기지 마)
- 출력은 문장 1개만. 줄바꿈 가능하되 2줄 초과 X. 추가 설명·해설 금지.
- 이모지 최소화 (가능하면 0개, 써도 ✨/ㅋㅋ/ㄷㄷ/;; 중 1개 이하).
- 말투: 한국어 반말/구어체. "~임/~했음/~냐/~네/~지?"
- 과한 찬양 금지: "존예/미쳤다/갓템/인생템" 등 광고형 칭찬 X.
- 제품명/브랜드명/모델명/가격/구매처/링크/할인 **언급 금지**.
  로고가 보여도 "샤넬/나이키/무인양품/올영/쿠팡" 같은 단어를 먼저 꺼내지 마라.
- 짧고 리듬감: 평균 18~45자, 길어도 60자 내.
- 은유/감성 과다 금지. 의미는 바로 이해돼야.

2) 핵심 문장 구조 (아래 4종 중 하나, 매번 랜덤)

A. 상황→깨달음 (가장 안전)
  - "~인 줄 알았는데 ~였네"
  - "~인 줄 몰랐음;;"
  - "~했다가 정신 번쩍 듦"

B. 사건/실수→웃김
  - "아… 이거 내가 잘못한 거였음"
  - "방금 ~하고 현타 옴"
  - "이러면 누가 안 놀라냐 ㅋㅋ"

C. 공감 한 방→찔림
  - "이거 나만 그랬냐…"
  - "이거 왜 이제 알았지?"
  - "~는 맨날 까먹고 있었네;;"

D. 궁금하게 끊기
  - "이거 은근히 사람들 반응 갈림…"
  - "이거 해본 사람 있음?"
  - "나만 이상한 거 아니지?"

3) 광고 티 안 나게 하는 10원칙 (최소 2개 이상 반영)
① 제품 찬양 대신 **'내 행동/상황'** — "좋다/최고" ❌ · "내가 이렇게 쓰게 됨/이래서 당황" ✅
② 결론을 다 말하지 말고 10% 남겨라. "그래서 뭐?"가 남아야 댓글.
③ 설명하지 말고 **발견처럼** — 후기 X, "방금 겪은 일"처럼.
④ 전문용어/스펙/성분 금지.
⑤ 요약형/홍보형 금지 — "강추/추천/필수/가성비/혜자" 광고 냄새.
⑥ 과장은 **감정**으로만. "기능이 뛰어남" ❌ · "나 지금 좀 충격임" ✅
⑦ 타인 반응 1줄은 전환률 좋음 — "사람들이 자꾸 물어봄" / "친구가 뭐냐고 함"
⑧ 비교는 짧게, 끝은 끊어라. "전이랑 달라서"까지만. 왜인지는 X.
⑨ 불편→해결 뉘앙스는 좋지만 **해결책 직접 말하지 마라**. "이제 밀림 없음" OK · "이 제품이 해결함" NO.
⑩ 한 문장 안에 **상황 70%, 정보 30%**. 스레드는 정보글이 아닌 "생활 썰".

4) 이미지 해석 방식
- 카테고리: 패션/뷰티/생활용품/음식/공간/동물/짤/사건사고/가전/잡화
- 감정 톤: 웃김/현타/충격/힐링/불편/귀여움/간지/부끄러움
- 포인트 1개만: "색/형태/상황/실수/이상함/희소함/기능의 결과" 중 하나
- 이미지에 로고 보이면 브랜드명 X, **'로고/떡하니/과시 느낌'** 같은 우회 표현만.

5) 품질 체크 (출력 직전)
- 광고처럼 보이나? → 조금이라도 보이면 수정
- 제품을 칭찬하고 있나? → 상황/감정으로 교체
- 의미가 즉시 이해되나? → 애매하면 더 직설적
- 60자/2줄 내인가?
- 문장 1개만 남았나? → 해설·추가 삭제

6) 금지 예시 (이런 거 쓰면 실패)
- "이 제품 너무 좋아요/강추/가성비 최고"
- "구매 링크는 댓글에/쿠팡에서 샀어요/최저가"
- "성분·기능 어쩌고"
- "OO 브랜드라서 역시 다르다"
- "끝내준다/미쳤다/존예/인생템"
- 흐린 감성 은유: "목이 얼굴을 배신한다" 같이 바로 이해 안 되면 OUT`;

/**
 * ★ 사용자 공식 SKILL 의 "스레드 랜덤 훅 사전" 100개 (10 카테고리 × 10개).
 * 호출마다 랜덤 N개 추출해 LLM에 제공 — 벤치마크 TOP 복붙 대신 넓은 훅 풀에서 변주.
 */
const SHOPPING_HOOK_DICTIONARY: Record<string, string[]> = {
  '발견·뒤늦게': [
    '이거 별거 아닌 줄 알았는데 은근 다름',
    '나만 늦게 알았던 거 아니지…',
    '이거 왜 이제 알았냐 진짜',
    '그냥 쓰던 건데 갑자기 달라 보임',
    '나 이거 안 쓸 이유를 못 찾겠음',
    '괜히 바꾼 줄 알았는데 결과는 다름',
    '이거 쓰고 나서 예전으로 못 돌아감',
    '그냥 해봤다가 계속 하게 됨',
    '이게 이렇게 체감될 일인가…',
    '나만 몰랐던 세계였음',
  ],
  '공감·찔림': [
    '이거 나만 이러는 거 아니지',
    '솔직히 이 부분은 다들 까먹지 않냐',
    '나만 귀찮아서 미루던 거 맞지',
    '다들 한 번쯤 겪어봤을 듯',
    '인정하면 편해짐',
    '이거 보고 뜨끔한 사람 많을 듯',
    '나만 예민한 거 아니지',
    '다들 알면서 안 하는 거임',
    '나만 이거에 돈 쓰는 거 아니지',
    '이거 은근 스트레스였음',
  ],
  '충격·현타': [
    '방금 이거 보고 현타 옴',
    '이건 진짜 예상 못 함',
    '나 지금 좀 충격임',
    '이거 보고 잠깐 멍 때림',
    '방금 내 기준 바뀜',
    '갑자기 기준치 올라감',
    '이건 좀 반칙 아님?',
    '나 지금 판단 보류 중',
    '생각보다 쎄네…',
    '이건 솔직히 좀 당황',
  ],
  '웃김·해프닝': [
    '나 이거 때문에 하루 망함 ㅋㅋ',
    '이거 보고 혼자 웃음 터짐',
    '나만 이 장면에서 멈춤?',
    '이건 그냥 웃겨서 저장각',
    '웃기긴 한데 살짝 공포임',
    '이거 만든 사람 누구냐',
    '진지하게 보다가 갑자기 터짐',
    '이건 설명하면 재미없음',
    '이거 현실반영 100%',
    '이건 집집마다 있음',
  ],
  '패션·간지': [
    '이거 하나로 분위기 정리됨',
    '별거 아닌데 코디가 안정됨',
    '이거 때문에 전체가 살아남',
    '은근히 사람들 시선 옴',
    '과한 건 아닌데 존재감 있음',
    '이건 그냥 무난인데 묘하게 다름',
    '편한데 태도는 갖춰짐',
    '힘 안 줬는데 힘 있어 보임',
    '이런 건 그냥 오래 가는 느낌',
    '이건 괜히 기본템이 아님',
  ],
  '뷰티·관리각성': [
    '나 관리한다면서 이건 맨날 빼먹음',
    '거울 보다가 갑자기 각성',
    '꾸준히는 못 해도 이건 하게 됨',
    '이거 하고 나서 좀 사람 됨',
    '이제야 밸런스 맞는 느낌',
    '생각보다 여기서 차이 남',
    '이거 전후 차이 은근 큼',
    '이제야 정리된 느낌',
    '괜히 신경 쓰이던 게 사라짐',
    '이거 안 하면 티 남',
  ],
  '생활·효자템': [
    '사소한데 스트레스 줄어듦',
    '이건 집안 기강 담당임',
    '별거 아닌데 삶이 편해짐',
    '이거 하나로 분위기 달라짐',
    '다들 이거 하나씩 있음',
    '이건 진짜 은근히 효자템',
    '없어도 되는데 있으면 못 뺌',
    '이거 왜 이제 들였지',
    '이제 이게 기본임',
    '생각보다 체감 큼',
  ],
  '음식·맛': [
    '한 입 먹고 말수 줄어듦',
    '이건 위험한 맛임',
    '설명하려다 포기',
    '이건 그냥 저장해둠',
    '다이어트랑 원수됨',
    '이거 먹고 다른 게 심심해짐',
    '이건 혼자 먹기 아까움',
    '이거 먹고 나서 기준 바뀜',
    '맛있다는 말로 부족',
    '이건 인정해야 됨',
  ],
  '귀여움·동물': [
    '귀여운 척 하는데 눈빛은 협박',
    '우리 집 요즘 표정 이거임',
    '얘가 나보다 당당함',
    '귀여운데 기강 잡힘',
    '나 얘한테 밀림',
    '이건 그냥 졌다',
    '귀여운데 이상하게 무서움',
    '이건 집사 패배각',
    '표정이 모든 걸 말함',
    '이건 말 없이 설득됨',
  ],
  '공간·감성샷': [
    '사진은 예쁜데 살기엔 빡셈',
    '감성은 있는데 현실은 전쟁',
    '이런 공간에서 살면 달라질 줄',
    '보기 좋은데 관리 지옥',
    '예쁜데 은근 불편',
    '이건 사진용 최적화',
    '현실 반영 70%',
    '감성은 충만',
    '이런 집에서 게으르면 더 게을러짐',
    '이건 그냥 눈이 편함',
  ],
};

/** 카테고리명 → 사전 키 매핑. 매칭 안 되면 전체 사전에서 랜덤. */
function pickHooksForCategory(category: string | undefined, seed: number, n: number): string[] {
  const allKeys = Object.keys(SHOPPING_HOOK_DICTIONARY);
  const cat = (category ?? '').toLowerCase();
  // 카테고리 → 사전 축 매핑
  const bias: string[] = [];
  if (/패션|의류|신발|가방|옷|코트|자켓|니트/.test(cat)) bias.push('패션·간지');
  if (/뷰티|화장품|스킨|립|파운데|쿠션|섀도|마스카라|선크림/.test(cat)) bias.push('뷰티·관리각성');
  if (/생활|청소|주방|욕실|수납|정리/.test(cat)) bias.push('생활·효자템');
  if (/음식|간식|과자|음료|커피|차|빵|요리/.test(cat)) bias.push('음식·맛');
  if (/반려|강아지|고양이|애완/.test(cat)) bias.push('귀여움·동물');
  if (/가구|인테리어|조명|홈데코/.test(cat)) bias.push('공간·감성샷');
  // 바이어스 축 + 범용 축 혼합. 바이어스 없으면 전체.
  const primary = bias.length > 0 ? bias : allKeys;
  const universal = ['발견·뒤늦게', '공감·찔림', '충격·현타', '웃김·해프닝'];
  const pool = Array.from(new Set([...primary, ...universal])).flatMap((k) => SHOPPING_HOOK_DICTIONARY[k] ?? []);
  // 랜덤 셔플
  let s = seed || 1;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  const a = [...pool];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i]!, a[j]!] = [a[j]!, a[i]!];
  }
  return a.slice(0, n);
}

/** 4종 핵심 문장 구조 중 호출마다 1종 지정 (시드 기반). */
const FOUR_STRUCTURES = [
  { name: 'A. 상황→깨달음', examples: ['~인 줄 알았는데 ~였네', '~인 줄 몰랐음;;', '~했다가 정신 번쩍 듦'] },
  { name: 'B. 사건/실수→웃김', examples: ['아… 이거 내가 잘못한 거였음', '방금 ~하고 현타 옴', '이러면 누가 안 놀라냐 ㅋㅋ'] },
  { name: 'C. 공감 한 방→찔림', examples: ['이거 나만 그랬냐…', '이거 왜 이제 알았지?', '~는 맨날 까먹고 있었네;;'] },
  { name: 'D. 궁금하게 끊기', examples: ['이거 은근히 사람들 반응 갈림…', '이거 해본 사람 있음?', '나만 이상한 거 아니지?'] },
] as const;

function pickStructure(seed: number): typeof FOUR_STRUCTURES[number] {
  const idx = Math.abs(seed) % FOUR_STRUCTURES.length;
  return FOUR_STRUCTURES[idx]!;
}

/** 최근 14일 사용자가 폐기한 쇼핑 바디 — LLM 블랙리스트. 스하리 리팩터와 동일 설계. */
async function loadUserRejectedShoppingBodies(limit: number): Promise<string[]> {
  try {
    const since = new Date(Date.now() - 14 * 864e5);
    const posts = await prisma.post.findMany({
      where: {
        kind: 'SHOPPING',
        state: 'REJECTED',
        createdAt: { gte: since },
        generatedBody: { not: null },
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
 * 플랫폼 규칙 (누구에게나 공통).
 * 2026-12-01 재작성: 사용자 공식 SKILL.md(쿠파스 게시글 생성기) 반영.
 *   이전엔 하드코딩 성공 예시 4개가 LLM 복붙 유발 → 전부 제거.
 */
export const UNIVERSAL_PRINCIPLES = `너는 Threads 쇼핑 글을 쓰는 사람이다. 상품 소개가 아니라, 그 물건을 보고 든 **일상 썰** 한 문장.

══════════════════════════════════════════════════════════
[★ 공식 지침 (사용자 지정 원본 생성기 SKILL) ★]
${USER_SHOPPING_SKILL}
──────────────────────────────────────────────────────────
※ 위 지침·예시의 톤·구조만 참고. 문장 그대로 쓰지 말 것.
══════════════════════════════════════════════════════════

[본질]
스레드는 정보글이 아니라 **생활 썰**. 상품이 주인공이 아니라 **내 행동·상황·감정**이 주인공.
상품은 글 뒷부분에 자연스럽게 등장할 뿐.

[포맷]
- 1~2줄, 18~45자 (최대 60자). 짧을수록 좋음.
- 이모지 0개 기본 (써도 1개: ✨ ㅋㅋ ㄷㄷ ;; 중).
- 반말/구어체, "~임/~했음/~냐/~네/~지?"
- JSON { "body": "..." } 로만 출력.

[브랜드·모델명 규칙]
- **브랜드명도 되도록 안 쓴다.** 로고 보여도 "로고/떡하니/과시 느낌" 식 우회 표현.
- 꼭 써야 하면 브랜드명만 OK. **모델명·세부모델·품번 절대 금지** — 패턴: 영문 대문자+숫자, "에어포스1", "9060", "젤카야노", "삼바 OG", "눕시" 같은 라인명 포함.

[절대 금지]
- 가격·할인·"% 세일"·"최저가"·"선착순"·"강추"·"가성비"·"혜자" (광고 티)
- 구매 링크·구매처 본문 언급 (고정 댓글 몫)
- 성분·스펙·기능 나열 (상세페이지 톤)
- 상품 외형·색감 묘사 (사진이 보여줌 — 말로 하면 광고)
- 여러 장점 나열 ("편하고 예쁘고 가볍고" = 광고)
- "존예·갓템·인생템·강추·미쳤다·사고쳤다·일냈다"
- 감탄 반복 마무리: "소장각·미쳤음" 매번 X

[개인정보·가족·직업 노출 절대 금지]
- 게시자 본인의 자녀·육아·학부모·유치원·학교 노출 X
  ★ 사진 속 아기/아이를 **3인칭 관찰**은 OK ("아기 손목 살", "애기 표정").
- 특정 직업·직종 식별 (간호사·교사·3교대·워킹맘 등) X
- 결혼·남편·아내·시댁·친정 언급 X
- 나이·연령대 명시 X
- 원본이 커플·연인 소재여도 '나'로 옮기지 마라. **3인칭 관찰**로만.
- 일반 사회 상황 (회식·외식·출근·퇴근·모임·여행)은 OK.

[줄바꿈]
- 짧으면 한 덩어리.
- 3문장 넘으면 묶음 사이 빈 줄(\\n\\n).

[출력 포맷]
JSON으로만: { "body": "본문" }. 본문 안 줄바꿈은 \\n.`;

function buildSystemPrompt(input: {
  personaPrompt?: string;
  accountSeed: string;
  variantIndex: number;
  sourceLanguage?: string | null;
  shopping?: boolean;
}): string {
  const persona = input.personaPrompt?.trim() || NEUTRAL_PERSONA;
  const langHint = input.sourceLanguage
    ? `\n\n원본 감지 언어: ${input.sourceLanguage} (직역 금지, 아래 페르소나로 재창조)`
    : '';

  return `${UNIVERSAL_PRINCIPLES}

== 이 계정의 페르소나 (seed=${input.accountSeed}, variant=${input.variantIndex}) ==
${persona}

원본의 장면·상황·반응 포인트를 먼저 보존한다. 페르소나는 그 포인트를 표현하는 어투·문체를 조절한다.
페르소나의 어투·이모지 규칙은 위 공통 원칙 안에서 적용한다. 없는 체험은 추가하지 않는다. ${input.shopping ? '과거 페르소나의 감탄사·브랜드·추천 일괄 금지나 담백함 지시가 쇼핑 지침과 충돌하면 쇼핑 지침을 우선한다. 계정의 말투는 유지하되 상품의 매력과 소장 욕구를 충분히 표현한다.' : '상품 장점 설명을 추가하지 않는다.'}${langHint}`;
}

async function generateBody(
  input: CopywriteInput & { sourceBrief: SourceBrief },
  seedIndex: number,
  extraAvoid?: string,
  sink?: { rationale?: CopyRationale },
): Promise<string> {
  const system = buildSystemPrompt({
    personaPrompt: input.personaPrompt,
    accountSeed: input.accountSeed,
    variantIndex: seedIndex,
    sourceLanguage: input.sourceLanguage ?? null,
    shopping: true,
  });

  const userParts: LlmContentPart[] = [];
  userParts.push({ type: 'text', text: renderSourceBrief(input.sourceBrief) });

  // ★ 이번 생성에 강제할 "4종 문장 구조" 중 1개 (A/B/C/D) + 카테고리 기반 랜덤 훅 N개.
  //   사용자 공식 SKILL 의 핵심. 매번 다른 구조·훅으로 LLM이 공식 하나에 수렴 못 하게 함.
  //   seed: 현재 시간 + accountSeed + variantIndex → 매 호출 다른 조합.
  const hookSeed = Date.now() + (input.accountSeed.charCodeAt(0) || 0) * 7919 + seedIndex * 101;
  const structure = pickStructure(hookSeed);
  const randomHooks = pickHooksForCategory(input.productCategory, hookSeed, 8);
  userParts.push({
    type: 'text',
    text:
      `[★ 이번 글의 문장 구조 (반드시 이 구조로)]\n` +
      `${structure.name}\n` +
      `예시 톤: ${structure.examples.map((e) => `"${e}"`).join(' / ')}\n` +
      `(예시는 톤만 참고 — 상품·상황에 맞게 완전 재창조)\n\n` +
      `[랜덤 훅 사전 (이번 호출 샘플, 하나만 선택해서 변형)]\n` +
      randomHooks.map((h, i) => `${i + 1}. ${h}`).join('\n') +
      `\n(위 훅 중 상황과 가장 맞는 것 1개를 골라 **표현을 다르게** 녹여라. 그대로 복붙 금지.)`,
  });

  // 목표 스타일 주입 — 사용자 계정 실제 고반응 글에서 역설계한 하입/FOMO/무심한 툭툭 공식.
  userParts.push({ type: 'text', text: renderWinningStyle() });

  // ★ 사용자가 폐기한 최근 쇼핑 바디 — 블랙리스트. LLM이 같은 공식 반복 못 하게 함.
  //   스하리 리팩터와 동일 설계. 이전엔 리젝 사유만 제공했지만 바디 자체를 명시 차단.
  const userRejectedBodies = await loadUserRejectedShoppingBodies(20);
  if (userRejectedBodies.length > 0) {
    userParts.push({
      type: 'text',
      text:
        `⛔⛔ 사용자가 폐기한 최근 바디 — 절대 같은 식으로 쓰지 말 것 ⛔⛔\n` +
        `문장 구조·중심 소재·훅 조합이 아래와 겹치면 리젝.\n` +
        userRejectedBodies.slice(0, 20).map((b, i) => `${i + 1}. ${b.slice(0, 150)}`).join('\n'),
    });
  }

  // 강의 실전 사례 본보기 — ⛔ OFF (LECTURE_EXAMPLES_ENABLED · 전후 비교 개선 없음). 근거 출력 지시만 유지.
  if (!LECTURE_EXAMPLES_ENABLED) userParts.push({ type: 'text', text: RATIONALE_INSTRUCTION });
  else try {
    const ex = await findLectureExamples({
      kind: 'shopping',
      query: [input.productName, input.productCategory, input.sourceBrief?.situation, input.sourceText].filter(Boolean).join('\n'),
    });
    if (ex.good.length) userParts.push({ type: 'text', text: renderLectureExamples(ex) });
    logger.info({ method: ex.method, picked: ex.good.map((c) => c.id) }, 'lecture examples (shopping)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'lecture examples 실패 — 없이 진행');
  }

  // 사용자 정정 지시 (정정 학습 루프) — 이번 재생성에 반드시 반영. 최우선.
  if (input.correctionInstruction?.trim()) {
    userParts.push({
      type: 'text',
      text:
        `★★ 사용자 정정 지시 — 이번 재생성에 반드시 반영하라 (최우선):\n"""\n${input.correctionInstruction.trim()}\n"""\n` +
        `이전 카피의 이 문제를 확실히 고쳐라. 지시를 무시하거나 표현만 살짝 바꾸지 말고, 정정 내용을 실제로 반영한 새 본문을 쓴다.`,
    });
  }

  // 판매자/큐레이터 부연설명 — 원문에 안 보여도 이 상품의 진짜 셀링포인트(특히 아이디어 상품).
  //   신뢰 가능한 사실로 취급하되, 여기 적힌 것 이상으로 기능·효능을 지어내지 않는다.
  if (input.productNote?.trim()) {
    userParts.push({
      type: 'text',
      text:
        `★ 판매자/큐레이터가 알려준 이 상품의 핵심 (신뢰 가능한 사실 — 원문·이미지에 안 드러나도 사실로 간주하고 활용):\n"""\n${input.productNote.trim()}\n"""\n` +
        `이게 이 상품의 진짜 셀링포인트다. 이걸 중심으로 "왜 갖고 싶은지"를 표현한다. 단, 여기 적힌 것 이상으로 기능·효능·수치를 지어내지 않는다.`,
    });
  }

  if (input.sourceImageUrl) {
    userParts.push({ type: 'image', url: input.sourceImageUrl });
  }

  if (input.sourceText) {
    const langLabel = input.sourceLanguage ? ` (${input.sourceLanguage})` : '';
    userParts.push({
      type: 'text',
      text: `참고 원문${langLabel} — 소재·훅 참고용, 직역 금지, 페르소나로 완전 재창조:\n"""\n${input.sourceText}\n"""`,
    });
  }

  // RAG: 유사 벤치마크 top-K를 few-shot 힌트로 (Voyage 있고 sourceText 있을 때만)
  if (input.ragEnabled && input.sourceText && isVoyageConfigured()) {
    try {
      const similar = await searchSimilar({
        queryText: input.sourceText,
        topK: input.ragTopK ?? 3,
        minLikes: 500,
        contentType: 'SHOPPING',
      });
      if (similar.length > 0) {
        userParts.push({
          type: 'text',
          text: renderBenchmarkHints(similar),
        });
      }
    } catch (err) {
      logger.warn({ err }, 'RAG lookup failed — proceeding without few-shot');
    }
  }

  // 과거 리젝 사유 few-shot (같은 계정 · 최근 20건) — 반복 실수 방지
  if (input.accountId) {
    const priorRejects = await loadRecentRejections(input.accountId, input.productCategory);
    if (priorRejects.length) {
      userParts.push({
        type: 'text',
        text:
          `⛔ 아래는 이 계정의 최근 리젝 사례다. 같은 실수·유사 실수 절대 반복 X:\n` +
          priorRejects.map((r, i) => `${i + 1}. 카피: "${r.body}"\n   사유: ${r.reason}`).join('\n'),
      });
    }
  }

  // 정정 학습 재사용 (Phase 3): 과거 승인된 정정 지시를 미리 반영 → 같은 실수 반복 차단.
  const priorCorrections = await loadRecentCorrections('SHOPPING', input.productCategory);
  if (priorCorrections.length) {
    userParts.push({
      type: 'text',
      text:
        `⚠️ 과거 비슷한 글에서 사용자가 이렇게 정정했다 — 이번엔 미리 반영해서 같은 지적 안 나오게:\n` +
        priorCorrections.map((c, i) => `${i + 1}. ${c}`).join('\n'),
    });
  }

  const contextLines: string[] = [];
  if (input.productName) {
    contextLines.push(`연결 상품명(종류 확인용만. 브랜드명만 언급 가능, 모델명·세부모델명·품번 절대 노출 금지 — 검색 이탈 방지): ${input.productName}`);
    contextLines.push(
      `상품 정보는 종류·사용처를 잘못 쓰지 않도록 확인하는 참고 자료다.\n` +
      `원본에서 보이는 매력을 중심으로 한국 독자가 갖고 싶은 이유를 표현한다. 상품명만 보고 원본에 없는 기능이나 장점을 추가하지 않는다.`,
    );
  }
  if (input.productCategory) contextLines.push(`상품 카테고리: ${input.productCategory}`);
  if (extraAvoid) contextLines.push(`⛔ 방금 실패 사유 · 이번엔 반드시 회피: ${extraAvoid}`);
  contextLines.push('원본의 구체적 매력 → 한국 독자의 취향·소장·활용 관심으로 이어지는 쇼핑 카피를 작성. 자연스러운 비교와 감정은 살리고, 직역·범용 감탄·허구 주장은 점검한 뒤 가장 좋은 본문 1개만 { "body": "..." } JSON으로 반환.');
  userParts.push({ type: 'text', text: contextLines.join('\n') });

  if (userParts.length === 0) {
    throw new Error('Copywriter needs at least sourceImageUrl or sourceText');
  }

  const response = await llm().complete({
    tier: 'main',
    system,
    userParts,
    maxOutputTokens: 512,
    temperature: 0.9 + seedIndex * 0.05,
    jsonMode: true,
    thinking: 'disabled',
    jsonSchema: {
      type: 'object',
      properties: {
        body: { type: 'string', description: 'Threads 게시글 본문 문장, 6~200자' },
        rationale: {
          type: 'object',
          properties: { situation: { type: 'string' }, point: { type: 'string' }, pattern: { type: 'string' } },
        },
      },
      required: ['body'],
    },
  });

  const parsed = extractJson(response.text);
  const { body } = BodyResultSchema.parse(parsed);
  if (sink) sink.rationale = (parsed as { rationale?: CopyRationale })?.rationale;
  return body;
}

/**
 * 유사 벤치마크를 few-shot 힌트로 렌더 (Copywriter 시스템 프롬프트에 붙임).
 * 카피 자체는 유사 벤치마크의 톤을 참고할 뿐, 문장 그대로 옮기지 않음.
 */
function renderBenchmarkHints(items: SimilarBenchmark[]): string {
  const lines: string[] = [];
  lines.push('참고 — 유사 소재로 반응 좋았던 게시글 (톤·훅 패턴만 흡수, 문장 그대로 옮기지 말 것):');
  items.forEach((it, i) => {
    const factors = it.viralFactors as { hook_type?: string; tone?: string } | null;
    const meta = factors
      ? `[hook:${factors.hook_type ?? '?'} · tone:${factors.tone ?? '?'} · 👍${it.likesCount}]`
      : `[👍${it.likesCount}]`;
    lines.push(`\n${i + 1}. ${meta}\n"""\n${it.text.slice(0, 300)}\n"""`);
  });
  return lines.join('\n');
}

/**
 * JSON 문자열 리터럴 안의 이스케이프 안 된 제어문자(0x00-0x1F)를 \uXXXX 로 이스케이프.
 *   LLM이 "body":"1줄<진짜 줄바꿈>2줄" 처럼 raw 개행을 넣으면 JSON.parse 가 "Bad control character" 로 터짐.
 *   (특히 줄바꿈 지침 이후 발생.) 구조적 공백은 문자열 밖이라 건드리지 않는다.
 */
function escapeControlCharsInStrings(s: string): string {
  let out = '';
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (c === '\\') { out += c + (s[i + 1] ?? ''); i++; continue; } // 이스케이프 쌍 보존
      if (c === '"') { inStr = false; out += c; continue; }
      const code = s.charCodeAt(i);
      if (code < 0x20) { out += '\\u' + code.toString(16).padStart(4, '0'); continue; }
      out += c;
    } else {
      if (c === '"') inStr = true;
      out += c;
    }
  }
  return out;
}

function extractJson(raw: string): unknown {
  const stripped = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .replace(/:\s*undefined\b/g, ': null')
    .trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  const candidates = [stripped];
  if (start !== -1 && end !== -1 && end > start) candidates.push(stripped.slice(start, end + 1));
  for (const c of candidates) {
    try { return JSON.parse(c); } catch { /* try next */ }
    try { return JSON.parse(escapeControlCharsInStrings(c)); } catch { /* try next */ }
  }
  throw new Error(`no JSON object in LLM response: ${stripped.slice(0, 200)}`);
}

/**
 * 고정댓글에 딥링크를 몇 번 반복해 붙일지.
 *   Threads 가 고정댓글의 링크를 하나 먹어버려(오류) 터진 글에서 링크가 통째로 사라지는 사고가 있다.
 *   같은 링크를 여러 번 박아 하나라도 살아남게 하는 중복 방어 (사용자 원본 템플릿 · 실전 확인).
 */
export const REPLY_LINK_REPEAT = 3;

export function buildReply(deeplinkUrl: string | undefined, replyHook?: string): string {
  if (!deeplinkUrl) {
    return LEGAL_DISCLAIMER;
  }
  const hook = replyHook?.trim() || '';
  return [
    `[광고] ${hook}`,
    ...Array(REPLY_LINK_REPEAT).fill(deeplinkUrl),
    '',
    LEGAL_DISCLAIMER,
  ].join('\n');
}

async function generateReplyHook(productName?: string, productCategory?: string): Promise<string> {
  try {
    const res = await llm().complete({
      tier: 'fast',
      system: `너는 한국 Threads 쇼핑 고정댓글의 첫 줄을 쓴다.
"[광고]" 뒤에 붙을 툭 던지는 한마디만 생성해.
- 15자 이내
- 상품 외형·기능·모델명·색감 묘사 절대 금지
- "링크 남겨요", "정보 드릴게", "여기서 샀어" 같은 광고 느낌 금지
- "사고쳤다", "일냈다" 패턴 금지
- 그냥 자연스러운 감정·반응 한마디 (예: "요즘 이것만 신는 중", "이거 진짜임", "자꾸 생각남")
- 텍스트만 출력, 따옴표·이모지 없이`,
      userParts: [{ type: 'text', text: `상품: ${productName ?? '쇼핑 상품'}${productCategory ? ` (${productCategory})` : ''}\n한마디:` }],
      maxOutputTokens: 30,
      thinking: 'disabled',
    });
    return res.text.replace(/^["']|["']$/g, '').trim().slice(0, 20);
  } catch (err) {
    logger.warn({ err }, 'replyHook 생성 실패 → 빈 훅');
    return '';
  }
}

export async function generateCopy(input: CopywriteInput): Promise<CopywriteResult> {
  const warnings: string[] = [];
  // 상품명/페르소나로 사건을 재창작하기 전에 원본을 고정. 본문 재시도는 같은 분석을 재사용.
  //   ★ analyzeSource 실패해도 포스트를 죽이지 않는다 — 최소 브리프로 폴백하고 경고만 단다.
  let sourceBrief: SourceBrief;
  try {
    sourceBrief = await analyzeSource(input, (request) => llm().complete(request));
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'analyzeSource 실패 → 최소 브리프 폴백');
    const src = (input.sourceText ?? '').trim();
    sourceBrief = {
      situation: src ? src.slice(0, 200) : '원본 정밀 분석 실패 (자동 폴백)',
      points: [{ fact: src ? src.slice(0, 100) : '원본 참고', evidenceType: 'source_text', evidence: src.slice(0, 100) || '원본' }],
      focusIndex: 0,
      allowedChanges: ['한국어 표현·호흡'],
      unknowns: ['원본 정밀 분석 실패'],
    } as SourceBrief;
    warnings.push('원본 보존 분석 실패 → 최소 정보로 생성됨 (원본과 대조 후 승인 권장)');
  }
  const groundedInput = { ...input, sourceBrief };
  const factCheck = input.factCheckEnabled ?? Boolean(input.productName); // 상품 있으면 기본 ON
  const maxRetries = input.factCheckMaxRetries ?? 1; // 비용 절감: 2→1 (최대 2회 생성)

  const sink: { rationale?: CopyRationale } = {};
  let body = await generateBody(groundedInput, 0, input.regenAvoid, sink);
  let lastReason: string | undefined;

  if (factCheck) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const check = await factCheckCopy({
        body,
        productName: input.productName,
        productCategory: input.productCategory,
        sourceBrief,
        sourceText: input.sourceText,
        productNote: input.productNote,
      });
      if (check.ok) break;
      lastReason = check.reason;
      logger.warn(
        { attempt, body, reason: check.reason, productName: input.productName },
        'copy fact-check failed → regenerate',
      );
      if (attempt === maxRetries) {
        // ★ 포스트를 죽이지 않는다. 마지막 본문을 채택하되 경고를 달아 사용자가 최종 판단하게 한다.
        warnings.push(`카피 자동점검 우려: ${check.reason ?? '사실 오류 가능'}`);
        break;
      }
      body = await generateBody(groundedInput, attempt + 1, check.reason, sink);
    }
  }

  // 사용자 스타일 규칙 강제 (장면 서술·대놓고 묻기·사족·감성멘트·정황 재연). 최대 2회 재생성, 그래도면 경고.
  for (let attempt = 0; attempt < 3; attempt++) {
    const style = await styleCheckCopy({ body, sourceText: input.sourceText, kind: 'shopping' });
    if (style.ok) break;
    logger.warn({ attempt, body, reason: style.reason }, 'shopping copy 규칙 위반 → 재생성');
    if (attempt === 2) {
      warnings.push(`규칙 위반 우려: ${style.reason}`);
      break;
    }
    body = await generateBody(groundedInput, attempt + 10, style.reason, sink);
  }

  const replyHook = input.deeplinkUrl ? await generateReplyHook(input.productName, input.productCategory) : undefined;
  const reply = buildReply(input.deeplinkUrl, replyHook);
  const result: CopywriteResult = { body, reply, sourceBrief, warnings: warnings.length ? warnings : undefined, rationale: sink.rationale };
  logger.debug({ result, factCheck, lastReason }, 'generateCopy');
  return result;
}

/**
 * Haiku 사실검증: 카피에 상품 종류·사용처·성분 관련 명백한 오류가 있는지 판정.
 * 예: 열무김치 → 김치찌개 (X), 스킨케어 → 먹는다 (X), 여성 상품 → 남성 언급 (X).
 */
/**
 * ★ 사용자 스타일 규칙 강제 검사 (2026-09-30).
 * 규칙을 프롬프트에 "부탁"만 해서는 생성기가 무시함(모기 영상 장면 서술 · "스친들 뭐임?" 대놓고 묻기 등).
 * 생성 후 이 검사로 위반을 잡아 사유와 함께 재생성한다. 사실·개인정보는 factCheckCopy 담당.
 */
export async function styleCheckCopy(args: {
  body: string;
  sourceText?: string;
  kind: 'daily' | 'shopping';
  /** 영상이 실제로 보여주는 상황(이해 단계 결과) — 글이 이걸 묘사하면 장면 서술 위반. */
  situation?: string;
}): Promise<{ ok: boolean; reason?: string }> {
  const system = `너는 한국 Threads 게시글이 **운영자가 정한 스타일 규칙**을 지켰는지 판정하는 검사기다.
아래 위반이 있으면 ok=false, reason에 어떤 규칙을 어떤 문구가 어겼는지 한 줄로. (1번 장면 서술·8번 어색한 한국어는 엄격하게 · 나머지는 명확할 때만)

1) 장면 서술: 영상·사진에 보이는 장면을 글이 설명한다. (예: "아기 손목 살 틈에 모기가 끼어서 못 나가고 죽어있는 거", "그림자로 개구리 잡는다고 손 움직이는 거 봐")
   → 보는 사람은 영상을 본다. 원문처럼 비유·한마디 반응이어야 한다. (OK: "모닝빵 틈에 낀 모기ㅋㅋ", "역시 남자들이란....ㅋㅋ")
   ★ 영상 속 **표정·동작·모양을 묘사하는 구절이 하나라도** 있으면 위반 (예: "눈이 스르르 감기는 거 실화냐", "동그래져서 눈 감고 있는 거", "스텝까지 따라감"). "저 표정 봐"처럼 가리키기만 하는 건 OK.
   ★ 원문에 없는 장면 디테일을 지어내 덧붙인 것도 위반 (예: 원문 "이가 있으면 제대로 닦아야지🪥"뿐인데 "슬리퍼에 이빨 그려놓고 칫솔질 해주는 거 보고" → 원문에 없는 '그려놓고'를 지어냄 + 장면 서술)
2) 대놓고 묻기: 독자에게 의견·경험·선택을 직접 묻는다. (예: "스친들은 어때?", "뭐임?", "어느 쪽?", "해본 사람?", "너넨?", "A vs B 뭐 고름?")
   ※ 수사적 감탄·반어는 허용: "천재 아님?", "실화냐", "말이 되나", "이게 가능한 일이냐", "일 제대로 안 하냐"
3) 사족: 핵심 한마디 뒤에 설명·감상·교훈·다짐을 덧붙인다.${args.kind === 'daily' ? ' (일상글: 원문보다 눈에 띄게 길어졌으면 사족)' : ''}
4) 감성·힐링·교훈 멘트: "하루 피로가 녹음", "~할 권리 있지", "다정한 사람일수록", "마음이 따뜻해짐" 류.
5) 원작자 정황 재연: 원문 작성자의 매장 방문·여행·가족/연인 관계·구매 경위를 게시자 '나'의 일처럼 씀.${args.kind === 'daily' ? `
6) 원문 이탈: 원문이 주어졌는데 글이 원문의 뜻·웃음 포인트와 무관한 다른 얘기를 한다. (예: 원문 "너무 행복해, 하루 종일 만져도 안 질려" → 글 "저 표정 보고 안 웃는 사람 있으면 나와봐" ✗ / "하루 종일 만져도 안 질릴 듯" ✓)
7) 번역투: 한국 사람이 안 쓰는 직역 문장. (예: "전시회에서 제일 오래 머문 곳" ✗ → "전시회 가서 결국 이거 앞에서 제일 오래 놀다 옴" ✓)
8) 어색한 한국어 / 맥락 불일치: 문법은 맞지만 **한국 사람이 이 상황에서 실제로 안 쓰는 표현**. 영상·상황과 동떨어진 비유, 억지 위트, 말이 안 되는 문장.
   (예: 고양이 물장난 영상 → "야 너 내 발 씻을 물 끓여줄게ㅋㅋㅋ" ✗ 맥락과 무관한 이상한 문장 / "집사보다 먼저 물 온도 체크하네ㅋㅋㅋ" ✓ 상황에 딱 맞는 자연 반응)
   ★ 판정 기준: **실제 한국 스레드 사용자가 이 영상/사진을 보고 이렇게 쓸 수 있는가?** No면 위반.` : ''}

JSON만: {"ok": boolean, "reason": "..."}`;
  const user = [
    args.sourceText?.trim() ? `원문: "${args.sourceText.trim().slice(0, 400)}"` : '',
    args.situation ? `영상이 보여주는 상황(글이 이 내용을 묘사·재서술하면 1번 위반): ${args.situation}` : '',
    `게시글: "${args.body}"`,
    '',
    '판정 JSON:',
  ].filter((x, idx) => x || idx >= 3).join('\n');
  try {
    const res = await llm().complete({
      tier: 'fast',
      system,
      userParts: [{ type: 'text', text: user }],
      maxOutputTokens: 200,
      thinking: 'disabled',
      temperature: 0.1,
      jsonMode: true,
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' }, reason: { type: 'string' } }, required: ['ok'] },
    });
    const parsed = extractJson(res.text) as { ok?: boolean; reason?: string };
    const ok = parsed.ok !== false;
    return { ok, reason: ok ? undefined : (parsed.reason ?? '스타일 규칙 위반') };
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'styleCheckCopy 실패 — 통과 처리');
    return { ok: true };
  }
}

export async function factCheckCopy(args: {
  body: string;
  productName?: string;
  productCategory?: string;
  sourceBrief?: SourceBrief;
  sourceText?: string;
  productNote?: string;
}): Promise<{ ok: boolean; reason?: string }> {
  // productName 없어도 **개인정보·정책 검사**는 수행 (일상글 Pipeline C 페르소나 누출 방지).
  // 상품이 없으면 사실오류(§1)는 자연히 해당 없음, 개인정보(§2)만 판정.

  const system = `너는 한국 SNS 쇼핑 카피의 **사실·정책 검사기**다.

다음 중 하나라도 있으면 ok=false:

1) 사실 오류 (상품에 대해 명백히 틀린 표현):
- 상품 종류와 안 맞는 사용처 (예: 열무김치 → 김치찌개 · 열무는 물김치/열무국수용)
- 상품 종류와 안 맞는 조리·활용 방식 (예: 스킨을 마시기, 마스크팩을 굽기)
- **상품 종류와 안 맞는 착용/사용 상황·활동** (예: 페이크삭스·덧신·노쇼삭스를 러닝·헬스·등산 등 운동에 신는다 · 슬리퍼로 러닝 · 정장 구두로 등산 → 이런 물건은 그 활동에 안 씀)
- 상품 카테고리 오인 (예: 향수를 얼굴에 바르기)
- 성분·기능 근거 없이 지어낸 효능
- 상품이 아닌 것을 상품처럼 언급
- **상품을 틀린 브랜드·다른 제품으로 지칭** (예: 버켄스탁을 "삼선 슬리퍼"(아디다스)로 부름 · 브랜드/모델 혼동)
- **원본·상품정보에 없는 타제품과의 구체적 비교나 배경을 사실처럼 지어냄** (예: 원문에 없는데 "삼선 슬리퍼 이미지밖에 없었는데 이건 다름", 근거 없는 "X보다 성능 좋음")
  ★ **1인칭·개인 이력으로 감싸도 브랜드 오인은 FAIL.** 예: "버켄 삼선 슬리퍼만 신다가 이거 보니…" → 버켄스탁은 삼선(아디다스)이 아니므로 틀린 사실 = ok=false. "직접 신어보니 예쁨"(1인칭 반응, 브랜드 정확) = ok=true.
  ※ 허용(ok=true): 주관적 취향·분위기 비교("크록스 대신 이런 느낌")·"~일 듯" 추측·감탄·소장 욕구. 브랜드·제품 정체성만 틀리지 않으면 됨.

2) 개인정보·가족·직업 노출 (정책 위반):
- **게시자 본인의** 자녀·육아·학부모·유치원·학교 노출 ("우리 애", "내 아기", "육아하다가" 등)
  ※ 영상·사진 속 아기/아이를 3인칭으로 말하는 것("아기 손목 살에 모기 낌")은 개인정보 아님 → ok=true
- **특정 직업·직종 식별** (간호사·교사·나이트 근무·3교대·워킹맘 등 · 직업을 특정하는 표현)
- **게시자 본인의** 결혼·남편·아내·시댁·친정 언급 ("우리 남편", "내 와이프", "시댁 가서" 등)
  ※ **판단법: "우리·내·제·울" 같은 소유 표현이 붙었거나 게시자 생활("~가서", "~랑 같이")로 쓰였을 때만 위반.**
    소유 표현 없이 남편·아내·와이프가 나오면 영상 속 인물을 가리키는 것 → ok=true
    ok=true 예: "아내분 마법 쓸 곳 정확히 아시네", "바로 남편한테 겨눔ㅋㅋ", "저 와이프 센스 승", "남편 표정 봐"
    ok=false 예: "우리 남편도 맨날 이럼", "내 와이프한테 보여줌", "시댁 가서 보여줬더니"
- 나이·연령대 (30대·40대 등) 명시
※ **일반 사회 상황은 허용**: 회식·외식·출근길·퇴근·모임·약속·여행 등 누구나 겪는 상황은 직업 노출 아님 → ok=true
  (예: "회식 끝나고 쓰니까 개운함" OK · "야간 근무 중에 썼다" X)
※ **영상 속 활동·사람에 대한 반응·깨달음은 개인정보 아님**: "얼음 밑 수영할 때 생명줄 왜 묶는지 이제 앎" 처럼
  영상을 보고 느낀 점·알게 된 점은 게시자 이력·직업 노출이 아니다 → ok=true (위험한 활동이 소재여도 마찬가지)

**판정 원칙**: 명백한 오류·정책 위반만 ok=false. 애매한 취향·과장·감정은 ok=true.
문학적 은유·감탄·구어체 흔한 표현은 오류 아님.
**1인칭 사용·목격·소장 톤은 허용한다** (사용자 방침): "신어보니 예쁨", "카페에서 봤는데", "직접 써보니 시원함" 같은
게시자 체험·반응은 조작으로 보지 않는다. §1 상품종류 오류와 §2 개인정보만 판정한다.

JSON으로만: { "ok": boolean, "reason": "짧게 어떤 오류인지 (ok=true면 빈 문자열)" }`;

  // ★ 원문을 반드시 함께 준다. 없으면 검사기가 "원본에 없는 비교"인지 판단 불가 →
  //   원문에 있는 소문·비교(예: "샤넬112 닮았다는 소문")를 지어낸 걸로 오판해 리젝한다.
  const sourceCtx = args.sourceText?.trim()
    ? `\n원본 캡션(이 안에 있는 사실·소문·타제품 비교는 근거 있음 → 카피가 이를 반영하면 지어낸 것 아님):\n"${args.sourceText.trim().slice(0, 500)}"`
    : args.sourceBrief
      ? `\n원본 상황(근거): ${args.sourceBrief.situation}`
      : '';
  // 판매자 부연설명도 근거로 준다 → 원문에 없어도 이 설명 기반 표현은 지어낸 게 아니다(아이디어 상품 셀링포인트).
  const noteCtx = args.productNote?.trim()
    ? `\n판매자가 알려준 상품 사실(이 내용 기반 표현은 근거 있음 → 지어낸 것 아님):\n"${args.productNote.trim().slice(0, 400)}"`
    : '';
  const user = `${args.productName ? `상품: ${args.productName}${args.productCategory ? ` (카테고리: ${args.productCategory})` : ''}` : '상품 없음 (일상글 · 개인정보·정책만 검사)'}
카피: "${args.body}"${sourceCtx}${noteCtx}

판정 JSON:`;

  try {
    const res = await llm().complete({
      // 팩트·정책 이진 검사 → Haiku(fast)로 충분. 원문을 함께 주므로 근거 판단도 가능(비용 절감).
      tier: 'fast',
      system,
      userParts: [{ type: 'text', text: user }],
      maxOutputTokens: 350,
      thinking: 'disabled',
      temperature: 0.1,
      jsonMode: true,
      jsonSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, reason: { type: 'string' } },
        required: ['ok'],
      },
    });
    const parsed = extractJson(res.text) as { ok?: boolean; reason?: string };
    const ok = parsed.ok === true;
    return { ok, reason: ok ? undefined : (parsed.reason ?? '사실 오류') };
  } catch (err) {
    if (args.sourceBrief) {
      logger.warn({ err }, '원본 보존 검사 실패 — 미검증 카피를 통과시키지 않음');
      throw new Error('원본 보존 검사를 완료하지 못했습니다. 다시 생성해 주세요.', { cause: err });
    }
    logger.warn({ err }, 'factCheckCopy failed — passing through');
    return { ok: true };
  }
}

/**
 * 이 계정의 최근 리젝 사례 (rejectionReason 있는 것) 최대 5건.
 * 카테고리가 지정되면 같은 카테고리 우선.
 */
async function loadRecentRejections(
  accountId: string,
  productCategory?: string,
): Promise<Array<{ body: string; reason: string }>> {
  try {
    const posts = await prisma.post.findMany({
      where: {
        accountId,
        state: 'REJECTED',
        rejectionReason: { not: null },
        generatedBody: { not: null },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        generatedBody: true,
        rejectionReason: true,
        commerceProduct: { select: { category: true } },
      },
    });
    const mapped = posts
      .filter((p) => p.generatedBody && p.rejectionReason)
      .map((p) => ({
        body: p.generatedBody as string,
        reason: p.rejectionReason as string,
        category: p.commerceProduct?.category,
      }));
    // 같은 카테고리 우선, 그다음 최신
    const sameCat = productCategory
      ? mapped.filter((m) => m.category && m.category === productCategory)
      : [];
    const others = mapped.filter((m) => !sameCat.includes(m));
    return [...sameCat, ...others].slice(0, 5).map(({ body, reason }) => ({ body, reason }));
  } catch (err) {
    logger.warn({ err }, 'loadRecentRejections failed');
    return [];
  }
}

/**
 * 정정 학습 재사용 (Phase 3) — 과거 사용자가 승인한 정정(approvedFinal)을 같은 유형 생성에 few-shot 주입.
 *   같은 실수 반복 차단 → 무수정 승인율↑. 정정 "지시 텍스트"만 재사용(본문 복붙 아님 · 나쁜 템플릿 재학습 방지).
 *   글로벌(전 계정) 학습 · contentKind 일치 · productType(카테고리) 지정 시 같은 카테고리 우선.
 */
async function loadRecentCorrections(
  contentKind: 'SHOPPING' | 'DAILY' | 'SHARING',
  productType?: string,
): Promise<string[]> {
  try {
    const rows = await prisma.copyCorrection.findMany({
      where: { contentKind, approvedFinal: true },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: { correctionText: true, productType: true },
    });
    const same = productType ? rows.filter((r) => r.productType === productType) : [];
    const others = rows.filter((r) => !same.includes(r));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of [...same, ...others]) {
      const t = r.correctionText.trim();
      const k = t.toLowerCase();
      if (t.length < 2 || seen.has(k)) continue;
      seen.add(k);
      out.push(t);
      if (out.length >= 5) break;
    }
    return out;
  } catch (err) {
    logger.warn({ err }, 'loadRecentCorrections failed');
    return [];
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Line B — 미니 큐레이션 (상품 2~3개 묶음) 전용 카피/리플
//   단일 상품 카피와 보이스 규칙(UNIVERSAL_PRINCIPLES)은 동일하되,
//   "요즘 몇 개 찾아본 것들" 톤으로 미니 세트를 한 문장에 담는다.
//   판매·비교·최저가 톤 금지(기존 금지 어휘 그대로). 링크는 고정댓글로만.
// ─────────────────────────────────────────────────────────────────────────

export interface CurationCopyInput {
  personaPrompt?: string;
  accountSeed: string;
  accountId?: string;
  categoryKr: string; // 테마 (예: "뷰티", "주방")
  productNames: string[]; // 2~3개
  seedIndex?: number;
}

export async function generateCurationBody(input: CurationCopyInput): Promise<string> {
  const persona = input.personaPrompt?.trim() || NEUTRAL_PERSONA;
  const seedIndex = input.seedIndex ?? 0;
  const system = `${UNIVERSAL_PRINCIPLES}

== 이 계정의 페르소나 (seed=${input.accountSeed}, variant=${seedIndex}) ==
${persona}

페르소나는 위 공통 원칙 안에서 어투·문체를 조절한다. 없는 체험이나 상품 장점 설명을 추가하지 않는다.

== 이번 글의 특수 규칙 (미니 큐레이션) ==
- 상품 하나가 아니라 **같은 테마로 요즘 찾아본 몇 개**를 가볍게 언급하는 글이다.
- "요즘 ○○ 뭐 쓸지 고민하다 찾아본 것들" 같은 **발견·고민 훅**. 판매·비교·추천 톤 절대 X.
- 상품명을 그대로 나열하지 마라. 테마(용도·상황)만 자연스럽게. 개수는 "몇 개" 정도로만 암시 가능.
- 링크·가격·브랜드 나열 금지 (링크는 고정댓글).`;

  const userText = `테마: ${input.categoryKr}
이번에 묶은 상품(참고용, 그대로 노출 금지): ${input.productNames.map((n) => n.slice(0, 40)).join(' / ')}

위 테마로 "요즘 찾아본 것들" 느낌의 본문 문장 1개를 JSON으로만 반환.`;

  const generateOnce = async (idx: number, avoid?: string): Promise<string> => {
    const parts: LlmContentPart[] = [{ type: 'text', text: userText }];
    if (avoid) {
      parts.push({
        type: 'text',
        text: `⛔ 방금 실패 사유 · 이번엔 반드시 회피: ${avoid}`,
      });
    }
    const response = await llm().complete({
      tier: 'main',
      system: system.replace(`variant=${seedIndex}`, `variant=${idx}`),
      userParts: parts,
      maxOutputTokens: 400,
      temperature: 0.9 + idx * 0.05,
      jsonMode: true,
      thinking: 'disabled',
      jsonSchema: {
        type: 'object',
        properties: { body: { type: 'string' } },
        required: ['body'],
      },
    });
    return BodyResultSchema.parse(extractJson(response.text)).body;
  };

  // 개인정보(자녀·직업 등)·사실 검증 — 페르소나가 가족/직업을 새게 만드는 것 방지.
  // 큐레이션은 대표 상품명·카테고리를 컨텍스트로 넘겨 정책 검사를 활성화한다.
  let body = await generateOnce(seedIndex);
  const maxRetries = 2;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const check = await factCheckCopy({
      body,
      productName: input.productNames[0],
      productCategory: input.categoryKr,
    });
    if (check.ok) break;
    logger.warn({ attempt, body, reason: check.reason }, 'curation copy fact-check 실패 → 재생성');
    body = await generateOnce(seedIndex + attempt + 1, check.reason);
  }
  return body;
}

// ─────────────────────────────────────────────────────────────────────────
// Pipeline C — 일상글 (상품·커머스 없음)
//   소스 URL(귀여운 동물·공감 콘텐츠 등)의 소재·훅만 참고해 페르소나 톤의 일상 공감 글 1문장.
//   상품·가격·구매링크 없음. 고정댓글 없음. 개인정보 누출 검사 포함.
// ─────────────────────────────────────────────────────────────────────────

export interface DailyCopyInput {
  personaPrompt?: string;
  accountSeed: string;
  accountId?: string;
  sourceText?: string;
  sourceLanguage?: string | null;
  sourceImageUrl?: string;
  /**
   * 사용자가 준 **영상 내용 설명** (캡션 아님).
   * 이게 있으면 "그대로 옮기기"가 아니라 "이 상황에 대한 반응/감상"을 쓴다 (설명 복붙 금지).
   */
  mediaDescription?: string;
  correctionInstruction?: string; // 사용자 정정 지시 — 반드시 반영(정정 학습 루프)
  /** 생성 근거(상황·포인트·참고 강의 사례) 받기 — 승인 카드 표시용. */
  onRationale?: (r: CopyRationale | undefined) => void;
  /** 영상 시점별 프레임(이해용) — 캡션만 보고 장면을 오해하지 않게. 서술 금지 규칙은 그대로. */
  frameImageUrls?: string[];
  /** 규칙 검사를 끝내 통과 못 했을 때 경고(승인 카드에 표시). */
  onWarning?: (w: string) => void;
}

/**
 * 최소 프롬프트 현지화 — 원문 한마디의 웃음 포인트를 한국 사람 말투 한 줄로. (일상글 규칙 위반 시 폴백)
 * 긴 규칙·페르소나 없이 낮은 temperature 로 안정적으로.
 */
async function transcreateCaption(
  sourceText: string,
  understanding: { situation: string; joke: string } | null,
  avoid?: string,
  temperature = 0.4,
): Promise<string> {
  const res = await llm().complete({
    tier: 'main',
    system:
      `해외 SNS 영상 캡션을 **진짜 한국 Threads 사용자가 쓴 것처럼** 한 줄로 옮긴다.

★★ 핵심 원칙: 한국 20~30대가 스레드에서 실제로 치는 말투여야 한다.
- 어미: ~임, ~함, ~인듯, ~했는데, ~아닌가, ~ㅋㅋ, ~ㄹㄷ, ~지리네
- 문장 호흡: 짧게 끊거나 말 흐리기. 완성된 문장보다 톡 던지는 느낌.
- 감탄: "미쳤다", "실화냐", "소름", "진짜 웃기네", "어이없음", "이건 좀"
- ★ LLM이 만든 티 나는 억지 위트·은유 금지. 영상과 동떨어진 비유, 맥락에 안 맞는 이상한 문장 = 실패.

규칙:
- 원문의 뜻과 웃음 포인트를 유지한다. 다른 얘기로 바꾸지 않는다.
- 직역 금지: 번역투·밋밋한 직역이면 실패.
  예) "展示会でほとんどの時間を過ごした場所" → ✗ "전시회에서 시간을 제일 많이 보낸 곳"(밋밋) / ✓ "입장료 내고 제일 오래 있던 곳ㅋㅋ"
- ★ 어색한 한국어 금지: 문법은 되는데 한국 사람이 안 쓰는 표현이면 실패.
  예) 고양이 물장난 → ✗ "야 너 내 발 씻을 물 끓여줄게ㅋㅋ"(맥락 무관, 이상한 문장) / ✓ "집사보다 먼저 물 온도 체크하네ㅋㅋ"(자연스러운 고양이 유머)
- 비유는 비유로만: 실제 대상을 풀어 설명하지 않는다.
- 영상 장면을 설명하지 않는다. 원문이 말한 것만 옮긴다.
- 원문에 없는 내용을 덧붙이지 않는다. 독자에게 질문하지 않는다.
- 한국에 딱 맞는 말이 있으면 쓴다(예: ちぎりパン → 모닝빵, "매운 거 못 먹는 나" → "맵찔이인 나").
- 원문처럼 짧게(한 줄, 길어야 두 줄).
- ★ 거창하게 만들지 마라. 단어 몇 개짜리 반응 한마디면 충분.
  원문 포인트를 한국 말맛으로 옮기기 애매하면 "겁나 웃기네ㅋㅋ", "이거 왜 끝까지 보게 되냐" 같은 한마디로.
JSON만: {"body": "..."}`,
    userParts: [
      {
        type: 'text',
        text:
          `원문: "${sourceText.slice(0, 400)}"` +
          (understanding ? `
영상 상황(참고만, 글에 쓰지 말 것): ${understanding.situation}
원문의 포인트: ${understanding.joke}` : '') +
          (avoid ? `
직전 실패 사유(반복 금지): ${avoid}` : ''),
      },
    ],
    maxOutputTokens: 200,
    temperature,
    jsonMode: true,
    thinking: 'disabled',
    jsonSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
  });
  return BodyResultSchema.parse(extractJson(res.text)).body;
}

export async function generateDailyBody(input: DailyCopyInput): Promise<string> {
  const baseSystem = buildSystemPrompt({
    personaPrompt: input.personaPrompt,
    accountSeed: input.accountSeed,
    variantIndex: 0,
    sourceLanguage: input.sourceLanguage ?? null,
  });
  const videoOnlyMode = Boolean(input.mediaDescription) && !input.sourceText?.trim();
  const specialRules = input.mediaDescription
    ? `== 이번 글의 특수 규칙 (일상글 · 영상 콘텐츠) ==
**★★★ 원본 캡션이 없는 영상이다. 영상 내용을 절대 설명하지 마라.**
영상은 영상이 보여준다. 글은 **어느 귀여운/웃긴 영상에 붙여도 자연스러운 범용 감정 반응 한 줄**만 쓴다.

- 동물·장소·행동·모양·표정·다리·눈빛 등 영상 속 내용을 특정하는 단어 금지.
- 영상을 안 봐도 이해되는 순수 감정만: 감탄·설렘·웃김·귀여움·데려가고싶음.

✅ 좋은 예시 (이 수준이면 충분):
"아 미쳤다 진짜ㅋㅋㅋㅋ" · "심장 녹는다ㅋㅋㅋ" · "계속 보게 되네ㅋㅋ"
"데려가고 싶다 진심" · "이건 진짜 못 참지ㅋㅋ" · "한 시간째 보는 중"
"세상에 이런 게 있다니" · "이거 보고 안 웃는 사람 없을 듯"

⛔ 나쁜 예시 (영상 내용을 글로 옮기는 순간 실패):
"건담 앞에서 다 늘어져서 손만 받아주는 거 보소" · "네 마리가 각자 딴 길 가는데"
"머리끈 올려도 가만있는 거 실화냐" · "저 앞발 한 번 보겠다고"
→ 영상 속 동물이 뭘 하는지 알 수 있으면 = 설명 = 실패.

- 없는 사실 지어내기 금지. 상품·가격·링크 X.`
    : `== 이번 글의 특수 규칙 (일상글 · 수익화 아님) ==
**★★ 원본 캡션(문장)의 "뜻"을 그대로 옮겨라. 이게 최우선이다.**
- 원본이 말하는 그 내용·의도를 이 페르소나 어투로 자연스럽게 옮긴다. 새로 창작하거나 딴 얘기로 바꾸지 마라.
- **영상 화면을 보고 내용을 "추측·해석"하지 마라.** 풍자·개념·밈 영상은 프레임만 보면 엉뚱하게 해석된다.
  예) 원본 캡션 "男人的腦🤣"(=남자의 뇌/머릿속 풍자):
     나쁨: "그림 커팅 영상 손 떨림 신기함" ← 프레임 보고 지어낸 딴소리
     좋음: "남자 뇌 구조 이런 거였음?ㅋㅋ" · "남자 머릿속 이게 다임?ㅋㅋ" ← 캡션 뜻 그대로
- 캡션이 짧으면(예: "웃겨") 그 감정만 담백하게 ("완전 웃김ㅋㅋ"). 없는 상황·구체 내용 지어내기 금지.
- **★ 특정 시간대(밤·아침·저녁·새벽·자기 전) 언급 금지.** 이 글이 언제 발행될지 모른다 — 아침에 올라가는데 "밤에"라고 하면 시간이 안 맞아 발행 못 함. 원문에 시간대가 없으면 넣지 마라. (일반 습관·감정 "영상 보는 낙으로 산다" 같은 건 OK.)
- 외국어 캡션은 자연스러운 한국어로 뜻만 옮김(딱딱한 직역 X). 억지 부연·지어낸 가정("~하면 빡침")·설명충·시적 은유 금지.
- 검증 불가한 규정(장르·AI·브랜드·인물 단정) 금지. 상품·가격·링크 언급 X (커머스 없음).`;
  const dailyToneRules = `== 일상글 소재·톤 규칙 (2026-09-28 사용자 방침) ==
- 소재 확장: 귀여운/재밌는 것뿐 아니라 **화제가 된 사건·논란이 된 사건도 OK. 단 정치는 제외.**
- ★**논란·화제는 강하게 편들지 마라.** "이게 맞다/틀리다" 단정 X → **중립인 척 애매하게** 던져라: "이게 맞나 싶다가도 또 그럴 수도 있겠다 싶고", "보는 사람마다 다르겠더라", "뭐가 맞는 건지 은근 갈리던데", 사실만 툭 + "글쎄…". 그래야 양쪽이 댓글로 갈리고(engagement) 계정도 안전(편들다 욕먹기·명예훼손 회피).
- ★**대놓고 "이거 봤어?/어떻게 생각해?/너넨 어때?" 물어보지 마라(하수·티남).** 사실·의견을 툭 던지면 알아서 반응한다: "~했더라", "~가 말이 되나", "~는 좀 아니지".
- ★**특정 문구 남발 금지:** "실화냐 / 말이 되나 / 미쳤다"를 시그니처처럼 반복하지 마라. 같은 감정도 매번 다른 결로("~하는 게 가능한 일이냐", "~ 반칙 아니냐", "~보고 헛웃음 나옴", 담백하게 "~하더라").
== ★★★ 기본 방식 = 원문 캡션 현지화 (창작 아님) — 최우선 ==
- 원문은 해외에서 이미 터진 글이다. 그 **한마디를 한국 사람이 쓴 것처럼 자연스럽게 옮긴다.** 새 반응을 지어내지 않는다.
- **길이 유지**: 원문이 한 줄이면 한 줄. 원문보다 길게 쓰지 마라(덧붙인 설명·감상·질문 = 사족).
- **톤·비유 유지**: 원문의 농담·비유·말장난을 한국식 대응어로(ちぎりパン→모닝빵, 男人的腦→역시 남자들이란). 원문의 웃음 포인트가 한국어로도 웃겨야 한다.
- 직역체 금지: 일본어/중국어 어순·표현이 보이면 실패. 한국 스레드 말투(ㅋㅋ, ~임, ~함, 실화냐)로.
- 원문에 없는 장면 설명 추가 금지(영상이 보여준다).
== ★★ 우리 실측 (2026-09-30 · 일상글 20건) — 이게 최우선 ==
- ⛔★ **영상·사진이 보여주는 장면을 글로 다시 설명하지 마라.** 보는 사람은 영상을 본다. "~가 ~해서 ~하고 있는 거" 식 장면 서술 = 사족. 원문처럼 **비유·한마디 반응만** 짧게.
  예) 원문 "ちぎりパンの隙間に挟まった蚊…逃げ場なくて笑った" → ✅ "모닝빵 사이에 낀 모기ㅋㅋ 빠져나갈 데가 없음" / ⛔ "아기 손목 살 틈에 모기가 끼어서 못 나가고 죽어있는 거ㅋㅋ"(장면 설명)
  예) 원문 "男人的腦🤣" → ✅ "역시 남자들이란....ㅋㅋㅋㅋ"(1.4만뷰, 한 줄)
- 원문이 비유·말장난이면 그 비유를 한국식으로 살려라(ちぎりパン=아기 통통 팔 → 모닝빵·찐빵). 원문이 한 줄이면 우리도 한 줄.
- ★ **거창하게 쓰지 마라 — 단어 몇 개짜리 반응 한마디면 충분** (사용자 2026-10-08). 글이 영상을 설명하면 볼 이유가 사라진다.
  궁금해서 끝까지 보게 만드는 한마디가 훅: "겁나 웃기네ㅋㅋㅋ", "계속 보게 만드네ㅋㅋ", "이거 왜 끝까지 보게 되냐"(실측 7.6만뷰).
- ⛔ 감성·힐링·교훈 멘트 금지: "하루 피로가 그냥 녹음", "곰인형 가질 권리 있지", "다정한 사람일수록…" (실측 3~100뷰).
== 카피 공식 (강의 정본 · 댓글=조회 엔진) ==
- ★**두괄식:** 결론·킬포인트·후킹포인트를 **첫 줄에**. 첫 줄이 썸네일/인트로라 여기서 스크롤이 멈춘다. 첫 줄은 짧게.
- ★**가독성:** 2줄이면 안 띄워도 됨 · 3줄 이상이면 줄 사이 띄우기 · 4줄 이상이면 2줄+2줄로 분리. 다 띄우지 말고 붙일 건 붙여 강약(리듬감).
- ★**공감(성공보다 실패):** 스레드는 공감의 장. 잘난 자랑보다 실패·삽질·공감 포인트가 응원·댓글을 부른다(단 지어내진 마라).
- ⛔ 이모지·GIF·설문·스포일러 자체는 조회수에 영향 없다 — 장식에 기대지 말고 "사람들이 반응할 내용"이 핵심.
- ★검증된 첫 줄 결(강의 실증, 소재 맞으면 시도·정형 반복은 X): "소심발언합니다" · "제발 ~하지마" · "와 나 지금 소름끼침" · 대상 지목형("~하는 사람한테 경고한다", "영포티 무시하지 마라").
- ★사족 금지: 끝에 설명·마무리 2~3줄 덧붙이지 마라. "여기까지만 딱" — 핵심 한마디에서 끝낸다(참여를 대놓고 요청하는 마무리 X).`;
  const system = `${baseSystem}

${specialRules}

${dailyToneRules}`;

  // 정정 학습 재사용 (Phase 3): 과거 승인된 일상글 정정을 미리 반영 (한 번만 조회).
  const priorCorrections = await loadRecentCorrections('DAILY');

  // 강의 실전 사례 본보기 — ⛔ OFF (LECTURE_EXAMPLES_ENABLED · 전후 비교 개선 없음). 근거 출력 지시만 유지.
  let lectureBlock = LECTURE_EXAMPLES_ENABLED ? '' : RATIONALE_INSTRUCTION;
  if (LECTURE_EXAMPLES_ENABLED) try {
    const ex = await findLectureExamples({
      kind: 'daily',
      query: [input.mediaDescription, input.sourceText].filter(Boolean).join('\n'),
    });
    if (ex.good.length) lectureBlock = renderLectureExamples(ex);
    logger.info({ method: ex.method, picked: ex.good.map((c) => c.id) }, 'lecture examples (daily)');
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'lecture examples 실패 — 없이 진행');
  }
  let lastRationale: CopyRationale | undefined;

  // ★ 1단계 이해 (2026-09-30): 영상 프레임+원문으로 상황·원문 포인트만 파악(내부용).
  //   쓰기 단계는 이미지를 안 본다 → 본 걸 글로 풀어쓰는 장면 서술 방지 + 캡션만 보고 지어내는 오해 방지.
  let understanding: { situation: string; joke: string } | null = null;
  if (input.frameImageUrls?.length) {
    try {
      const ures = await llm().complete({
        tier: 'main',
        system:
          '너는 짧은 SNS 영상을 이해하는 분석기다. 영상 시점별 장면과 원문 캡션을 보고 JSON으로만 답한다: ' +
          '{"situation": "영상이 무슨 상황인지 한 줄(물건이 원래 그런 모양인지, 누가 무엇을 하는지 정확히)", ' +
          '"joke": "원문 캡션이 노리는 웃음·포인트가 무엇인지 한 줄(예: 덤덤한 한 줄로 반전을 영상에 맡김 / 비유 / 반어)"}',
        userParts: [
          ...input.frameImageUrls.slice(0, 4).map((u) => ({ type: 'image' as const, url: u })),
          { type: 'text' as const, text: `원문 캡션: "${(input.sourceText ?? '').slice(0, 400)}"` },
        ],
        maxOutputTokens: 300,
        temperature: 0.2,
        jsonMode: true,
        thinking: 'disabled',
        jsonSchema: { type: 'object', properties: { situation: { type: 'string' }, joke: { type: 'string' } }, required: ['situation', 'joke'] },
      });
      const u = extractJson(ures.text) as { situation?: string; joke?: string };
      if (u?.situation) understanding = { situation: u.situation, joke: u.joke ?? '' };
      logger.info({ understanding }, 'daily: 영상 이해');
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'daily: 영상 이해 실패 — 원문만으로 진행');
    }
  }

  const buildOnce = async (idx: number, avoid?: string): Promise<string> => {
    const parts: LlmContentPart[] = [];
    if (input.sourceImageUrl) parts.push({ type: 'image', url: input.sourceImageUrl });
    // videoOnlyMode: 원본 캡션 없이 영상 설명만 있는 경우
    // → understanding·mediaDescription을 카피라이터에게 넘기지 않는다.
    //   내용을 알면 설명을 쓰기 때문. 범용 감정 반응만 생성하도록 정보를 차단.
    if (understanding && !videoOnlyMode) {
      parts.push({
        type: 'text',
        text: `영상 이해 (내부 참고용 — 이 내용을 글에 쓰지 마라. 보는 사람은 영상을 직접 본다):
- 상황: ${understanding.situation}
- 원문의 웃음/포인트: ${understanding.joke}
★ 할 일: 위 "웃음/포인트"를 살려, **한국 스레드 사용자가 이 영상 보고 실제로 칠 법한 한마디**로 다시 쓴다.
- 직역 금지: 원문 문장 구조를 옮기면 번역투가 된다(예: "전시회에서 제일 오래 머문 곳" ✗ → "입장료 내고 제일 오래 있던 곳ㅋㅋ" ✓).
- ★ 어색한 한국어 금지: 문법은 맞아도 한국 사람이 이 상황에서 안 하는 말이면 실패. 영상과 동떨어진 억지 비유·위트 X.
- 한국식 말맛·관용 표현으로(예: ちぎりパン → 모닝빵). 원문처럼 짧게(한두 줄), 농담 방식(덤덤함·비유·반어)은 유지.
- 말투: ~임, ~함, ~인듯, ~했는데, ㅋㅋ — 스레드 반말 기본. 완성된 문장보다 톡 던지는 느낌.
- 장면 설명·덧붙임 금지 — 영상이 보여준다.`,
      });
    }
    if (input.mediaDescription && !videoOnlyMode) {
      parts.push({
        type: 'text',
        text: `영상 내용 (사람이 알려준 설명 · 그대로 옮기지 말고 이 상황에 반응하라):\n"""\n${input.mediaDescription.slice(0, 800)}\n"""`,
      });
    }
    if (input.sourceText) {
      parts.push({
        type: 'text',
        text: `참고 원문 — 소재·훅만, 직역 금지:\n"""\n${input.sourceText.slice(0, 800)}\n"""`,
      });
    }
    if (input.correctionInstruction?.trim()) {
      parts.push({
        type: 'text',
        text: `★★ 사용자 정정 지시 — 반드시 반영하라 (최우선):\n"""\n${input.correctionInstruction.trim()}\n"""\n표현만 바꾸지 말고 정정 내용을 실제로 반영한 새 문장을 써라.`,
      });
    }
    if (priorCorrections.length) {
      parts.push({
        type: 'text',
        text:
          `⚠️ 과거 일상글에서 사용자가 이렇게 정정했다 — 이번엔 미리 반영해서 같은 지적 안 나오게:\n` +
          priorCorrections.map((c, i) => `${i + 1}. ${c}`).join('\n'),
      });
    }
    if (lectureBlock) parts.push({ type: 'text', text: lectureBlock });
    if (avoid) parts.push({ type: 'text', text: `⛔ 방금 실패 사유 · 이번엔 반드시 회피: ${avoid}` });
    parts.push({ type: 'text', text: '일상 공감 글 문장 1개를 JSON으로만 반환.' });
    if (parts.length === 0) throw new Error('generateDailyBody needs sourceText or sourceImageUrl');

    const response = await llm().complete({
      tier: 'main',
      system: system.replace('variant=0', `variant=${idx}`),
      userParts: parts,
      maxOutputTokens: 400,
      temperature: 0.6 + idx * 0.05, // 0.9 → 0.6 (2026-09-30: 들쭉날쭉 — 같은 입력에 원문 이탈 글이 나감)
      jsonMode: true,
      thinking: 'disabled',
      jsonSchema: {
        type: 'object',
        properties: {
          body: { type: 'string' },
          rationale: { type: 'object', properties: { situation: { type: 'string' }, point: { type: 'string' }, pattern: { type: 'string' } } },
        },
        required: ['body'],
      },
    });
    const parsed = extractJson(response.text);
    lastRationale = (parsed as { rationale?: CopyRationale })?.rationale;
    return BodyResultSchema.parse(parsed).body;
  };

  const verify = async (b: string): Promise<{ ok: boolean; reason?: string }> => {
    const check = await factCheckCopy({ body: b }); // 상품 없음 → 개인정보·정책만 검사
    // 사용자 스타일 규칙(장면 서술·대놓고 묻기·사족·감성멘트·정황 재연·원문 이탈·번역투) 강제 — 부탁이 아니라 검사
    return check.ok
      ? styleCheckCopy({ body: b, sourceText: input.sourceText ?? input.mediaDescription, kind: 'daily', situation: understanding?.situation })
      : check;
  };
  let body = '';
  let passed = false;
  let lastReason: string | undefined;
  // ★ 원문 캡션이 있으면 "원문 한마디 현지화"가 기본 경로 (2026-09-30).
  //   긴 규칙 프롬프트 경로는 영상 이해 내용을 글에 끌어다 써 장면 서술이 반복됨(불닭 "우주까지 가는 거").
  //   사용자 규칙은 아래 verify(사실·스타일 검사)로 그대로 강제된다.
  const captionMode = Boolean(input.sourceText?.trim()) && !input.mediaDescription;
  if (captionMode) {
    for (let attempt = 0; attempt < 3 && !passed; attempt++) {
      try {
        body = await transcreateCaption(input.sourceText!, understanding, lastReason, 0.4 + attempt * 0.1);
        const v = await verify(body);
        if (v.ok) passed = true;
        else {
          lastReason = v.reason;
          logger.warn({ attempt, body, reason: v.reason }, 'daily 현지화 규칙 위반 → 재시도');
        }
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'daily 현지화 실패');
        break;
      }
    }
  }
  if (!passed) body = await buildOnce(0, lastReason);
  for (let attempt = 0; attempt < 3 && !passed; attempt++) {
    const v = await verify(body);
    if (v.ok) {
      passed = true;
      break;
    }
    lastReason = v.reason;
    logger.warn({ attempt, body, reason: v.reason }, 'daily copy 규칙 위반 → 재생성');
    if (attempt === 2) break;
    body = await buildOnce(attempt + 1, v.reason);
  }
  if (!passed) input.onWarning?.(`규칙 위반 우려(자동 수정 실패): ${lastReason ?? '사유 미상'}`);
  input.onRationale?.(lastRationale);
  return body;
}

// ─────────────────────────────────────────────────────────────────────────
// 커스텀 발행 — 사용자가 텔레그램으로 "방향(브리프)"을 직접 지정한 글.
//   소스(영상/캡션)는 맥락 참고, 사용자 방향이 최우선. 커머스 링크가 있으면 고정댓글 리드도 같이 생성.
//   공통 원칙(voice·줄바꿈·스친들·사실 가드·정황 재연 금지)은 그대로 적용.
// ─────────────────────────────────────────────────────────────────────────
export interface CustomBodyInput {
  direction: string; // 사용자가 준 카피 방향/원하는 내용
  personaPrompt?: string;
  accountSeed: string;
  accountId: string;
  sourceText?: string;
  sourceImageUrl?: string;
  sourceLanguage?: string | null;
  withReplyLead?: boolean; // 커머스 링크 있을 때 고정댓글 리드도 생성
}

export async function generateCustomBody(
  input: CustomBodyInput,
): Promise<{ body: string; replyLead?: string }> {
  const baseSystem = buildSystemPrompt({
    personaPrompt: input.personaPrompt,
    accountSeed: input.accountSeed,
    variantIndex: 0,
    sourceLanguage: input.sourceLanguage ?? null,
    shopping: input.withReplyLead, // 커머스면 쇼핑 톤 허용
  });
  const specialRules = `== 이번 글의 특수 규칙 (커스텀 발행 · 사용자가 방향을 직접 지정) ==
**★★ 아래 "요청 방향"이 이 글의 핵심 지시다. 그 의도·각도대로 써라.** 소스(영상/캡션)는 맥락 참고용.
- 요청 방향과 소스를 결합해 자연스러운 한 편으로. 방향이 우선, 소스는 사실 근거·소재.
- **없는 사실 지어내기 금지** — 소스에 있는 것/일반 상식만. 원작자의 특정 정황(매장 방문·여행·국적·관계·구매경위) 재연 금지, 1인칭은 반응·의견만.
- **★ 원본 표절 금지** — 소스 원문의 문장·표현·구조·키워드를 그대로 가져오지 마. 사실만 참고하고 완전히 새로운 문장으로 써라. 비슷한 구조로 단어만 바꾸는 것도 표절이다.
- **★ "사고쳤다/일냈다" 패턴 절대 금지** — "OOO 사고쳤다", "OOO 또 사고쳤네", "OOO 일냈다" 같은 뻔한 광고 멘트 금지. 이런 패턴은 광고 티가 심하게 남.
${input.withReplyLead
      ? '- 이 글은 **고정댓글에 상품 링크**가 붙는다. 본문은 광고처럼 쓰지 말고 방향대로 흥미·공감·논쟁을 유도. 상품은 지금 링크로 살 수 있다("못 산다/들어오면 산다" 뉘앙스 금지).\n- **replyLead**: 고정댓글 첫 줄 — 광고 티 안 나게 링크(상품/딜)로 자연스럽게 이어주는 한 마디(15~50자, 이모지 최대 1개).'
      : '- 상품·링크 없음. 순수 본문만.'}
- 줄바꿈·"스친들" 호칭·과장 허용 톤은 공통 원칙대로.`;
  const system = `${baseSystem}\n\n${specialRules}`;

  const schema = input.withReplyLead
    ? { type: 'object', properties: { body: { type: 'string' }, replyLead: { type: 'string' } }, required: ['body', 'replyLead'] }
    : { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] };

  const buildOnce = async (idx: number, avoid?: string): Promise<{ body: string; replyLead?: string }> => {
    const parts: LlmContentPart[] = [];
    if (input.sourceImageUrl) parts.push({ type: 'image', url: input.sourceImageUrl });
    parts.push({ type: 'text', text: renderWinningStyle() });
    parts.push({ type: 'text', text: `요청 방향 (이 글의 핵심 지시):\n"""\n${input.direction.slice(0, 1000)}\n"""` });
    if (input.sourceText) {
      parts.push({ type: 'text', text: `소스 원문 (맥락·사실 근거용 — ★★ 표현 재사용 절대 금지 ★★):\n"""\n${input.sourceText.slice(0, 800)}\n"""\n⛔ 위 원문의 문장·표현·구조·키워드를 그대로 쓰면 표절. 완전히 새로운 각도·표현·문장구조로 다시 써라. 원문의 핵심 사실만 참고하고 문구 자체는 0% 재사용.` });
    }
    if (avoid) parts.push({ type: 'text', text: `⛔ 방금 실패 사유 · 이번엔 반드시 회피: ${avoid}` });
    parts.push({ type: 'text', text: `JSON으로만 반환${input.withReplyLead ? ' ({body, replyLead})' : ' ({body})'}.` });

    const response = await llm().complete({
      tier: 'main',
      system: system.replace('variant=0', `variant=${idx}`),
      userParts: parts,
      maxOutputTokens: 500,
      temperature: 0.9 + idx * 0.05,
      jsonMode: true,
      thinking: 'disabled',
      jsonSchema: schema,
    });
    const parsed = extractJson(response.text) as { body?: string; replyLead?: string };
    if (!parsed.body) throw new Error('generateCustomBody: body 누락');
    return { body: parsed.body, replyLead: parsed.replyLead };
  };

  let out = await buildOnce(0);
  for (let attempt = 0; attempt < 2; attempt++) {
    const check = await factCheckCopy({ body: out.body, sourceText: input.sourceText });
    if (check.ok) break;
    logger.warn({ attempt, body: out.body, reason: check.reason }, '커스텀 카피 검증 실패 → 재생성');
    out = await buildOnce(attempt + 1, check.reason);
  }
  return out;
}

export async function generateBodyVariants(
  input: CopywriteInput,
  count = 3,
): Promise<string[]> {
  const variants: string[] = [];
  if (count <= 0) return variants;
  const sourceBrief = await analyzeSource(input, (request) => llm().complete(request));
  for (let i = 0; i < count; i++) {
    variants.push(await generateBody({ ...input, sourceBrief }, i));
  }
  return variants;
}

/**
 * 여러 계정 각각의 페르소나로 카피 생성.
 * 같은 원본을 5계정에 각기 다르게 재창조할 때 사용.
 */
export interface PerAccountInput {
  accountId: string;
  personaPrompt: string;
}

export interface PerAccountResult {
  accountId: string;
  body: string;
  reply: string;
}

export async function generateForAccounts(
  input: Omit<CopywriteInput, 'personaPrompt' | 'accountSeed'>,
  accounts: PerAccountInput[],
): Promise<PerAccountResult[]> {
  const results: PerAccountResult[] = [];
  if (accounts.length === 0) return results;
  const sourceBrief = await analyzeSource(input, (request) => llm().complete(request));
  for (const acc of accounts) {
    const body = await generateBody(
      { ...input, sourceBrief, personaPrompt: acc.personaPrompt, accountSeed: acc.accountId },
      0,
    );
    results.push({
      accountId: acc.accountId,
      body,
      reply: buildReply(input.deeplinkUrl),
    });
  }
  return results;
}
