// 모든 메일 템플릿 렌더링 후 링크 검사 (발송 없음)
import { PrismaClient } from '@prisma/client';
import { buildEmailContent } from '../server/simpleEmailService';
const p = new PrismaClient();
(async () => {
  process.env.NODE_ENV = 'production'; delete process.env.BASE_URL; delete process.env.APP_URL;
  const rows = await p.simpleEmailConfig.findMany({ orderBy: { emailType: 'asc' } });
  const sample: Record<string, any> = { APPROVAL_URL: undefined, RESET_URL: 'https://tbm-0nu9.onrender.com/reset-password/TOKEN', LOGIN_URL: 'https://tbm-0nu9.onrender.com/login' };
  let bad = 0;
  for (const r of rows) {
    const { html } = buildEmailContent(r.emailType, r.subject, r.content, { ...sample });
    const hrefs = Array.from(html.matchAll(/href="([^"]*)"/g)).map(m => m[1]);
    const broken = hrefs.filter(h => !h.startsWith('https://tbm-0nu9.onrender.com/') || /localhost|soosan|\{\{/.test(h));
    if (broken.length || hrefs.length === 0) bad++;
    console.log(`${broken.length || !hrefs.length ? '❌' : '✅'} ${r.emailType}: ${hrefs.join(' , ') || '(링크 없음)'}`);
  }
  console.log(bad ? `문제 ${bad}건` : '모든 템플릿 링크 정상');
})().catch(e => console.error(e)).finally(() => p.$disconnect());
