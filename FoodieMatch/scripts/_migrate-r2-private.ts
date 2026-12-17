// R2 공개 URL → 비공개 앱 경로(/r2/…) 일괄 변환
// 사용: npx tsx scripts/_migrate-r2-private.ts            (미리보기)
//       npx tsx scripts/_migrate-r2-private.ts --apply    (적용)
//       npx tsx scripts/_migrate-r2-private.ts --revert   (되돌리기: /r2/ → 공개 URL)
// 반드시 /r2/* 라우트가 배포된 뒤 실행 (이전 서버는 /r2 경로를 모름)
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();
const PUBLIC = 'https://pub-1a48d08cdc484562bf1ba171b12fb4f5.r2.dev/';
const PRIVATE = '/r2/';
const apply = process.argv.includes('--apply');
const revert = process.argv.includes('--revert');
const [from, to] = revert ? [`"${PRIVATE}`, `"${PUBLIC}`] : [PUBLIC, PRIVATE];

async function main() {
  const cols = await prisma.$queryRaw<any[]>`
    SELECT table_name, column_name, data_type FROM information_schema.columns
    WHERE table_schema='public' AND data_type IN ('text','character varying','json','jsonb')`;
  let total = 0;
  for (const c of cols) {
    const t = `"${c.table_name}"`, col = `"${c.column_name}"`;
    // 되돌리기는 JSON/텍스트 안의 "/r2/ 로 시작하는 값만 (따옴표 포함 매칭) + 텍스트 컬럼 전체값
    const like = revert ? `%/r2/uploads/%` : `%${PUBLIC}%`;
    const r = await prisma.$queryRawUnsafe<any[]>(`SELECT COUNT(*)::int AS n FROM ${t} WHERE ${col}::text LIKE $1`, like);
    const n = r[0].n;
    if (!n) continue;
    total += n;
    console.log(`${c.table_name}.${c.column_name} [${c.data_type}]: ${n}행`);
    if (apply || revert) {
      const cast = c.data_type === 'jsonb' ? '::jsonb' : c.data_type === 'json' ? '::json' : '';
      if (revert && (c.data_type === 'text' || c.data_type === 'character varying')) {
        // 텍스트: 값 자체가 /r2/로 시작하는 경우 + JSON 문자열이 들어있는 텍스트(remarks 등)
        await prisma.$executeRawUnsafe(`UPDATE ${t} SET ${col} = regexp_replace(${col}, '^/r2/', $1) WHERE ${col} LIKE '/r2/%'`, PUBLIC);
        await prisma.$executeRawUnsafe(`UPDATE ${t} SET ${col} = replace(${col}, $1, $2) WHERE ${col} LIKE $3`, `"${PRIVATE}`, `"${PUBLIC}`, like);
      } else {
        await prisma.$executeRawUnsafe(`UPDATE ${t} SET ${col} = replace(${col}::text, $1, $2)${cast} WHERE ${col}::text LIKE $3`, from, to, like);
      }
    }
  }
  console.log(`${revert ? '되돌리기' : apply ? '적용' : '미리보기'} 대상 합계: ${total}행`);
}
main().catch(e => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
