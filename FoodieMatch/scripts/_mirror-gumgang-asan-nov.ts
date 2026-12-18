// 아산 총무지원팀 2026-11 결재를 화성 총무지원팀 2026-11 승인 건으로 복제 (2026-12-18, 관리자 요청)
// 배경: 10월분이 11월로 잘못 저장되어 아산 11월 요청이 막혀 있었음 → 10월로 이동 후 11월은 화성 결재 복제
// 사용: npx tsx scripts/_mirror-gumgang-asan-nov.ts [--apply]
import { PrismaClient } from '@prisma/client';
const p = new PrismaClient();
const apply = process.argv.includes('--apply');
const SRC_TEAM = 38, DST_TEAM = 71, YEAR = 2026, MONTH = 11;

(async () => {
  const src = await p.monthlyApproval.findUnique({
    where: { teamId_year_month: { teamId: SRC_TEAM, year: YEAR, month: MONTH } },
    include: { approvalRequest: true, team: { select: { name: true, site: true } } },
  });
  const dst = await p.monthlyApproval.findUnique({ where: { teamId_year_month: { teamId: DST_TEAM, year: YEAR, month: MONTH } } });
  const dstTeam = await p.team.findUnique({ where: { id: DST_TEAM }, select: { name: true, site: true, approverId: true } });
  if (!src?.approvalRequest || src.approvalRequest.status !== 'APPROVED') throw new Error('화성 11월 승인 건이 없음');
  if (dst) throw new Error('아산 11월 기록이 이미 있음 — 중단');
  if (dstTeam?.name !== src.team.name || dstTeam?.site !== '아산') throw new Error('대상 팀이 예상과 다름');
  const ar = src.approvalRequest;
  console.log(`복제: ${src.team.site}/${src.team.name} ${YEAR}-${MONTH} → ${dstTeam.site}/${dstTeam.name}`);
  console.log(`  요청 ${ar.requestedAt.toISOString()} / 승인 ${ar.approvedAt?.toISOString()} / 결재자 ${ar.approverId} / 서명 요청=${!!ar.requesterSignature} 임원=${!!ar.executiveSignature}`);
  if (!apply) return;
  await p.$transaction(async (tx) => {
    const ma = await tx.monthlyApproval.create({
      data: { teamId: DST_TEAM, year: YEAR, month: MONTH, status: 'APPROVED', approverId: src.approverId ?? ar.approverId, approvedAt: ar.approvedAt },
    });
    await tx.approvalRequest.create({
      data: {
        reportId: ma.id, requesterId: ar.requesterId, approverId: ar.approverId, status: 'APPROVED',
        requestedAt: ar.requestedAt, approvedAt: ar.approvedAt,
        requesterSignature: ar.requesterSignature, executiveSignature: ar.executiveSignature,
      },
    });
    await tx.auditLog.create({
      data: {
        action: 'CREATE', entityType: 'APPROVAL', entityId: ma.id,
        newValue: { note: '관리자 요청: 화성 총무지원팀 2026-11 승인 건을 아산 총무지원팀으로 복제', sourceApprovalRequestId: ar.id } as any,
      },
    });
  });
  console.log('적용 완료');
})().catch(e => { console.error('중단:', e.message); process.exit(1); }).finally(() => p.$disconnect());
