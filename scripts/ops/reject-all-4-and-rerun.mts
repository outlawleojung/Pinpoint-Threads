// 4건 전부 REJECT 후 4계정 재생성 (새 룰: 스하리 본체=요청, 요일 정합, 팔로워 맥락)
import { prisma } from '../../src/db/prisma.js';
import { runSharingPipeline } from '../../src/modules/pipeline-b/sharing-publisher/orchestrator.js';

const BAD_IDS = [
  'cmx0kwytm00018cjpw9cfqlys', // hanseoa msg 4296
  'cmx0kdkv800058cfjm388aynm', // kle0 APPROVED
  'cmx0kdf4h00038cfjx60fjh05', // minyoung APPROVED
  'cmx0kd7qd00018cfjvbgc5lw3', // pikk APPROVED
];

console.log('═══ [1] 4건 REJECT ═══');
for (const id of BAD_IDS) {
  const p = await prisma.post.findUnique({
    where: { id },
    select: { state: true, generatedBody: true, account: { select: { handle: true } } },
  });
  if (!p) { console.log(`  ${id}: NOT FOUND`); continue; }
  await prisma.post.update({
    where: { id },
    data: { state: 'REJECTED', rejectionReason: '스하리 본체·요일·팔로워 룰 미준수 — 2026-11-29 재설계' },
  });
  console.log(`  REJECT @${p.account.handle} [${p.state}]: "${p.generatedBody?.slice(0, 80)}..."`);
}

// publishQueue 큐에서도 혹시 남은 delayed job 제거
console.log('\n═══ [2] 큐 정리 (BullMQ job) ═══');
try {
  const { publishQueue } = await import('../../src/queues/queues.js');
  for (const id of BAD_IDS) {
    const job = await publishQueue.getJob(`publish-${id}`);
    if (job) {
      await job.remove();
      console.log(`  removed job publish-${id}`);
    }
  }
} catch (e) {
  console.log(`  큐 정리 skip: ${(e as Error).message.slice(0, 80)}`);
}

console.log('\n═══ [3] 4계정 새 로직으로 재생성 ═══');
const HANDLES = ['hanseoa.pick', 'kle0_lee', 'minyoung.jung', 'pikkseetem'];
for (const handle of HANDLES) {
  const acc = await prisma.account.findFirstOrThrow({ where: { handle } });
  const r = await runSharingPipeline({ accountId: acc.id, variantCount: 2 });
  console.log(`\n@${handle} [${r.status}]`);
  if (r.reason) console.log(`  reason: ${r.reason}`);
  if (r.postId) {
    const fresh = await prisma.post.findUnique({
      where: { id: r.postId },
      select: { generatedBody: true, telegramMessageId: true, scheduledAt: true, sourceBrief: true },
    });
    console.log(`  postId: ${r.postId}`);
    console.log(`  tg: ${fresh?.telegramMessageId}`);
    if (fresh?.scheduledAt) console.log(`  예약: ${fresh.scheduledAt.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })}`);
    console.log(`  ① ${fresh?.generatedBody}`);
    const alts = (fresh?.sourceBrief as { altBodies?: string[] } | null)?.altBodies;
    if (alts && alts[1]) console.log(`  ② ${alts[1]}`);
  }
}
process.exit(0);
