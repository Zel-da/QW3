// 평가가 있는 과정인데 합격 기록·수료증 없이 completed=true인 진행 기록 조사/정정
// 사용: npx tsx scripts/_fix-failed-completions.ts [--apply]
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const apply = process.argv.includes('--apply');

async function main() {
  const courseIds = (await prisma.assessment.findMany({ select: { courseId: true }, distinct: ['courseId'] })).map(c => c.courseId);
  const [completed, passed, certs] = await Promise.all([
    prisma.userProgress.findMany({
      where: { completed: true, courseId: { in: courseIds } },
      select: { id: true, userId: true, courseId: true, user: { select: { name: true, username: true } }, course: { select: { title: true } } },
    }),
    prisma.userAssessment.findMany({ where: { passed: true }, select: { userId: true, courseId: true } }),
    prisma.certificate.findMany({ select: { userId: true, courseId: true } }),
  ]);
  const ok = new Set([...passed, ...certs].map(x => `${x.userId}|${x.courseId}`));
  const wrong = completed.filter(p => !ok.has(`${p.userId}|${p.courseId}`));
  console.log(`평가 있는 과정 ${courseIds.length}개, 수료 처리 ${completed.length}건 중 합격·수료증 없는 건: ${wrong.length}`);
  for (const w of wrong.slice(0, 50)) console.log(` - ${w.user?.name || w.user?.username} / ${w.course?.title}`);
  if (apply && wrong.length) {
    const r = await prisma.userProgress.updateMany({ where: { id: { in: wrong.map(w => w.id) } }, data: { completed: false, currentStep: 2 } });
    console.log(`정정 완료: ${r.count}건`);
  }
}
main().finally(() => prisma.$disconnect());
