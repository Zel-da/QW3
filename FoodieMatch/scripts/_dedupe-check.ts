// 고유 제약 추가 전 중복 데이터 조사 / 정리
// 사용: npx tsx scripts/_dedupe-check.ts [--apply]
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

async function main() {
  // 1. UserProgress (userId, courseId)
  const up = await prisma.$queryRaw<any[]>`
    SELECT "userId", "courseId", COUNT(*)::int AS c FROM "UserProgress" GROUP BY 1,2 HAVING COUNT(*) > 1`;
  console.log(`UserProgress 중복 그룹: ${up.length}`);

  // 2. ReportSignature (reportId, userId) / (reportId, memberId)
  const rsU = await prisma.$queryRaw<any[]>`
    SELECT "reportId", "userId", COUNT(*)::int AS c FROM "ReportSignatures" WHERE "userId" IS NOT NULL GROUP BY 1,2 HAVING COUNT(*) > 1`;
  const rsM = await prisma.$queryRaw<any[]>`
    SELECT "reportId", "memberId", COUNT(*)::int AS c FROM "ReportSignatures" WHERE "memberId" IS NOT NULL GROUP BY 1,2 HAVING COUNT(*) > 1`;
  console.log(`ReportSignature 중복: user ${rsU.length}그룹, member ${rsM.length}그룹`);

  // 3. DailyReport (teamId, reportDate, shift)
  const dr = await prisma.$queryRaw<any[]>`
    SELECT "teamId", "reportDate", COALESCE("shift",'(null)') AS shift, COUNT(*)::int AS c
    FROM "DailyReports" GROUP BY 1,2,3 HAVING COUNT(*) > 1 ORDER BY 2 DESC`;
  console.log(`DailyReport 같은 팀·날짜·근무조 중복: ${dr.length}그룹`);
  for (const d of dr.slice(0, 15)) console.log('   ', d.teamId, new Date(d.reportDate).toISOString().slice(0, 10), d.shift, d.c);
  const nullShift = await prisma.dailyReport.count({ where: { shift: null } });
  console.log(`DailyReport shift NULL: ${nullShift}`);

  // 상태값 분포
  const dist = async (label: string, q: Promise<any[]>, key: string) => console.log(label, (await q).map(r => `${r[key]}=${r._count._all}`).join(', '));
  await dist('RiskAssessment.status', (prisma.riskAssessment.groupBy as any)({ by: ['status'], _count: { _all: true } }), 'status');
  await dist('PotentialRisk.status', (prisma.potentialRisk.groupBy as any)({ by: ['status'], _count: { _all: true } }), 'status');
  await dist('MonthlyApproval.status', (prisma.monthlyApproval.groupBy as any)({ by: ['status'], _count: { _all: true } }), 'status');
  await dist('ApprovalRequest.status', (prisma.approvalRequest.groupBy as any)({ by: ['status'], _count: { _all: true } }), 'status');
  await dist('User.role', (prisma.user.groupBy as any)({ by: ['role'], _count: { _all: true } }), 'role');
  await dist('User.status', (prisma.user.groupBy as any)({ by: ['status'], _count: { _all: true } }), 'status');
  await dist('RAEvaluation.riskLevel', (prisma.rAEvaluation.groupBy as any)({ by: ['riskLevel'], _count: { _all: true } }), 'riskLevel');
  console.log('UserProgress 중복 상세:', JSON.stringify(up));

  if (apply) {
    // UserProgress: 그룹별로 가장 진척된 행(completed→progress→lastAccessed) 1개만 남김
    let removed = 0;
    for (const g of up) {
      const rows = await prisma.userProgress.findMany({ where: { userId: g.userId, courseId: g.courseId } });
      rows.sort((a, b) => Number(b.completed) - Number(a.completed) || b.progress - a.progress || b.timeSpent - a.timeSpent);
      const keep = rows[0];
      const merged = { completed: rows.some(r => r.completed), progress: Math.max(...rows.map(r => r.progress)), currentStep: Math.max(...rows.map(r => r.currentStep)), timeSpent: Math.max(...rows.map(r => r.timeSpent)) };
      await prisma.userProgress.update({ where: { id: keep.id }, data: merged });
      const r = await prisma.userProgress.deleteMany({ where: { id: { in: rows.slice(1).map(x => x.id) } } });
      removed += r.count;
    }
    console.log(`UserProgress 병합 삭제: ${removed}`);
    // ReportSignature: 같은 사람 중복 서명은 서명 이미지 있는 최신 1개만
    let sigRemoved = 0;
    for (const g of [...rsU.map(x => ({ reportId: x.reportId, userId: x.userId })), ...rsM.map(x => ({ reportId: x.reportId, memberId: x.memberId }))]) {
      const rows = await prisma.reportSignature.findMany({ where: g as any, orderBy: { signedAt: 'desc' } });
      rows.sort((a, b) => Number(!!b.signatureImage) - Number(!!a.signatureImage));
      const r = await prisma.reportSignature.deleteMany({ where: { id: { in: rows.slice(1).map(x => x.id) } } });
      sigRemoved += r.count;
    }
    console.log(`ReportSignature 중복 삭제: ${sigRemoved}`);
  }
}
main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
