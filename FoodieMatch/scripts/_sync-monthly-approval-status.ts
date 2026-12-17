// MonthlyApproval.status를 연결된 ApprovalRequest 상태와 동기화 (과거 불일치 정정)
// 사용: npx tsx scripts/_sync-monthly-approval-status.ts [--apply]
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');
async function main() {
  const mas = await prisma.monthlyApproval.findMany({ include: { approvalRequest: { select: { status: true, approvedAt: true, approverId: true } } } });
  const changes: { id: string; data: any }[] = [];
  for (const ma of mas) {
    const ar = ma.approvalRequest;
    const target = !ar ? 'DRAFT' : ar.status === 'APPROVED' ? 'APPROVED' : ar.status === 'PENDING' ? 'PENDING' : 'DRAFT';
    if (ma.status !== target) {
      const data: any = { status: target };
      if (target === 'APPROVED') { data.approvedAt = ma.approvedAt ?? ar!.approvedAt; data.approverId = ma.approverId ?? ar!.approverId; }
      changes.push({ id: ma.id, data });
    }
  }
  const byTarget = changes.reduce((a: any, c) => (a[c.data.status] = (a[c.data.status] || 0) + 1, a), {});
  console.log(`전체 ${mas.length}건 중 변경 대상 ${changes.length}건`, byTarget);
  if (apply) {
    await prisma.$transaction(changes.map(c => prisma.monthlyApproval.update({ where: { id: c.id }, data: c.data })));
    console.log('적용 완료');
  }
}
main().finally(() => prisma.$disconnect());
