// 메일 템플릿의 접속 불가 도메인(safety.soosan.co.kr) → 링크 변수로 교체 (2026-12-18)
import { PrismaClient } from '@prisma/client';
const p = new PrismaClient();
const apply = process.argv.includes('--apply');
(async () => {
  const rows = await p.simpleEmailConfig.findMany({ where: { OR: [{ content: { contains: 'safety.soosan.co.kr' } }, { subject: { contains: 'safety.soosan.co.kr' } }] } });
  for (const r of rows) {
    const content = r.content
      .replace(/href="https?:\/\/safety\.soosan\.co\.kr[^"]*"/g, 'href="{{LINK_URL}}"')
      .replace(/https?:\/\/safety\.soosan\.co\.kr/g, '{{APP_URL}}');
    console.log(`${r.emailType}: ${(r.content.match(/safety\.soosan\.co\.kr[^"<\s]*/g) || []).join(', ')} → LINK_URL/APP_URL`);
    if (apply) await p.simpleEmailConfig.update({ where: { id: r.id }, data: { content } });
  }
  console.log(apply ? '적용 완료' : `미리보기 ${rows.length}건`);
})().catch(e => console.error(e.message)).finally(() => p.$disconnect());
