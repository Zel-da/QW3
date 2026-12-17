/**
 * 수료증 인쇄 페이지 — 브라우저 인쇄 다이얼로그에서 PDF로 저장 가능.
 * A4 세로 비율로 디자인. 자동으로 window.print() 호출 (쿼리 ?autoprint=1일 때).
 */
import { useEffect } from 'react';
import { useParams, useLocation } from 'wouter';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Printer, ArrowLeft } from 'lucide-react';

interface CertificateData {
  id: string;
  certificateNumber: string;
  issuedAt: string;
  score: number;
  course: { title: string; description?: string | null };
  user: { id: string; name?: string | null; username: string };
}

export default function CertificatePrintPage() {
  const params = useParams<{ certNumber: string }>();
  const [, navigate] = useLocation();
  const certNumber = params.certNumber;

  const { data: cert, isLoading, error } = useQuery<CertificateData>({
    queryKey: ['certificate', certNumber],
    queryFn: async () => {
      const res = await fetch(`/api/certificates/${encodeURIComponent(certNumber!)}`, { credentials: 'include' });
      if (!res.ok) throw new Error('수료증 조회 실패');
      return res.json();
    },
    enabled: !!certNumber,
  });

  // ?autoprint=1 이면 로드 후 자동 인쇄 다이얼로그 열기
  useEffect(() => {
    if (!cert) return;
    const search = window.location.search;
    if (search.includes('autoprint=1')) {
      setTimeout(() => window.print(), 500);
    }
  }, [cert]);

  if (isLoading) {
    return <div className="p-8 text-center text-muted-foreground">수료증을 불러오는 중...</div>;
  }
  if (error || !cert) {
    return (
      <div className="p-8 text-center">
        <p className="text-red-600 mb-4">수료증을 찾을 수 없습니다.</p>
        <Button variant="outline" onClick={() => navigate('/my-certificates')}>
          <ArrowLeft className="w-4 h-4 mr-1.5" /> 수료 이력으로
        </Button>
      </div>
    );
  }

  const issuedDate = new Date(cert.issuedAt);
  const issuedStr = `${issuedDate.getFullYear()}년 ${issuedDate.getMonth() + 1}월 ${issuedDate.getDate()}일`;

  return (
    <>
      {/* 인쇄 전용 CSS */}
      <style>{`
        @media print {
          @page { size: A4 portrait; margin: 0; }
          body { margin: 0; }
          .no-print { display: none !important; }
          .cert-page { width: 210mm; min-height: 297mm; margin: 0 auto; padding: 20mm; box-shadow: none !important; }
        }
        .cert-page {
          font-family: 'Noto Serif KR', serif;
        }
      `}</style>

      <div className="min-h-screen bg-gray-100 py-6">
        {/* 액션 바 (인쇄 시 숨김) */}
        <div className="no-print max-w-4xl mx-auto mb-4 flex justify-between items-center px-4">
          <Button variant="outline" onClick={() => navigate('/my-certificates')}>
            <ArrowLeft className="w-4 h-4 mr-1.5" /> 수료 이력
          </Button>
          <Button onClick={() => window.print()}>
            <Printer className="w-4 h-4 mr-1.5" /> 인쇄 / PDF 저장
          </Button>
        </div>

        {/* 수료증 본문 (A4) */}
        <div className="cert-page bg-white shadow-xl max-w-[210mm] mx-auto p-16 border-8 border-double border-blue-800">
          <div className="text-center flex flex-col justify-between h-full min-h-[257mm]">
            <div>
              <p className="text-sm text-gray-500 mb-2">CERTIFICATE OF COMPLETION</p>
              <h1 className="text-5xl font-bold text-blue-900 mb-2 tracking-wider" style={{ letterSpacing: '0.3em' }}>
                수 료 증
              </h1>
              <p className="text-xs text-gray-500">No. {cert.certificateNumber}</p>
            </div>

            <div className="my-12">
              <p className="text-xl text-gray-700 mb-8">
                안전관리 통합 플랫폼 교육 과정
              </p>
              <h2 className="text-3xl font-bold mb-10 text-gray-900 border-b-2 border-gray-300 pb-4 inline-block px-6">
                {cert.course.title}
              </h2>
              <p className="text-2xl mb-2 text-gray-600">성명</p>
              <p className="text-4xl font-bold mb-10 text-gray-900">
                {cert.user.name || cert.user.username}
              </p>
              <p className="text-lg text-gray-700 leading-relaxed">
                위 사람은 본 과정을 성실히 이수하고
                <br />
                최종 평가에서 <strong className="text-blue-800">{cert.score}점</strong>을 획득하여
                <br />
                이에 수료증을 수여합니다.
              </p>
            </div>

            <div>
              <p className="text-xl text-gray-800 mb-10">{issuedStr}</p>
              <div className="flex items-center justify-center gap-4">
                <div>
                  <div className="w-32 h-16 border-b border-gray-400 mb-1"></div>
                  <p className="text-sm text-gray-700">발급: 수산중공업 안전관리팀</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
