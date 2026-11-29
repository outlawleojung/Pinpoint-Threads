// 새 설계(상호 이익 계약 톤)로 4계정 스하리 재생성
import { prisma } from '../../src/db/prisma.js';
import { runSharingPipeline } from '../../src/modules/pipeline-b/sharing-publisher/orchestrator.js';

const HANDLES = ['hanseoa.pick', 'kle0_lee', 'minyoung.jung', 'pikkseetem'];
for (const handle of HANDLES) {
  const acc = await prisma.account.findFirstOrThrow({ where: { handle } });
  const r = await runSharingPipeline({ accountId: acc.id, variantCount: 2 });
  console.log(`\n═══ @${handle} [${r.status}] ═══`);
  if (r.reason) console.log(`reason: ${r.reason}`);
  if (r.postId) {
    const fresh = await prisma.post.findUnique({
      where: { id: r.postId },
      select: { generatedBody: true, telegramMessageId: true, scheduledAt: true, sourceBrief: true },
    });
    console.log(`postId: ${r.postId}, tg msg: ${fresh?.telegramMessageId}`);
    if (fresh?.scheduledAt) console.log(`예약: ${fresh.scheduledAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`);
    console.log(`① ${fresh?.generatedBody}`);
    const alts = (fresh?.sourceBrief as { altBodies?: string[] } | null)?.altBodies;
    if (alts?.[1]) console.log(`② ${alts[1]}`);
  }
}
process.exit(0);
