/**
 * 월별 TBM 보고서 인쇄 페이지 — 브라우저 인쇄 다이얼로그에서 PDF로 저장.
 * Excel과 별도로 "결재 완료 요약 1페이지"를 PDF로 보관하고 싶을 때 사용.
 */
import { useEffect } from 'react';
import { useParams, useLocation } from 'wouter';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Printer, ArrowLeft } from 'lucide-react';

interface ApprovalDetail {
  id: string;
  status: string;
  requestedAt: string;
  approvedAt?: string | null;
  executiveSignature?: string | null;
  requesterSignature?: string | null;
  requester?: { name?: string | null; username: string };
  approver?: { name?: string | null; username: string };
  monthlyReport: {
    id: string;
    teamId: number;
    year: number;
    month: number;
    team?: { name: string };
  };
}

export default function MonthlyReportPrintPage() {
  const params = useParams<{ approvalId: string }>();
  const [, navigate] = useLocation();
  const approvalId = params.approvalId;

  const { data: ap, isLoading, error } = useQuery<ApprovalDetail>({
    queryKey: ['approval', approvalId],
    queryFn: async () => {
      const res = await fetch(`/api/approvals/${approvalId}`, { credentials: 'include' });
      if (!res.ok) throw new Error('결재 조회 실패');
      return res.json();
    },
    enabled: !!approvalId,
  });

  useEffect(() => {
    if (!ap) return;
    if (window.location.search.includes('autoprint=1')) {
      setTimeout(() => window.print(), 500);
    }
  }, [ap]);

  if (isLoading) return <div className="p-8 text-center text-muted-foreground">불러오는 중...</div>;
  if (error || !ap) {
    return (
      <div className="p-8 text-center">
        <p className="text-red-600 mb-4">결재를 찾을 수 없습니다.</p>
        <Button variant="outline" onClick={() => navigate('/approval-history')}>
          <ArrowLeft className="w-4 h-4 mr-1.5" /> 결재 이력으로
        </Button>
      </div>
    );
  }

  const mr = ap.monthlyReport;
  const approvedAt = ap.approvedAt ? new Date(ap.approvedAt) : null;
  const requestedAt = ap.requestedAt ? new Date(ap.requestedAt) : null;

  return (
    <>
      <style>{`
        @media print {
          @page { size: A4 portrait; margin: 15mm; }
          body { margin: 0; }
          .no-print { display: none !important; }
          .mr-page { box-shadow: none !important; padding: 0 !important; margin: 0 auto; }
        }
      `}</style>

      <div className="min-h-screen bg-gray-100 py-6">
        <div className="no-print max-w-4xl mx-auto mb-4 flex justify-between items-center px-4">
          <Button variant="outline" onClick={() => navigate('/approval-history')}>
            <ArrowLeft className="w-4 h-4 mr-1.5" /> 결재 이력
          </Button>
          <Button onClick={() => window.print()}>
            <Printer className="w-4 h-4 mr-1.5" /> 인쇄 / PDF 저장
          </Button>
        </div>

        <div className="mr-page bg-white shadow-xl max-w-[180mm] mx-auto p-12">
          <h1 className="text-3xl font-bold text-center mb-2">월별 TBM 안전점검 보고서</h1>
          <p className="text-center text-gray-600 mb-10">결재 요약</p>

          <table className="w-full border border-gray-400 border-collapse mb-10">
            <tbody>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold w-1/3">팀명</td>
                <td className="border border-gray-400 p-3">{mr.team?.name || '-'}</td>
              </tr>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold">보고 기간</td>
                <td className="border border-gray-400 p-3">{mr.year}년 {mr.month}월</td>
              </tr>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold">결재 상태</td>
                <td className="border border-gray-400 p-3">
                  <strong className={
                    ap.status === 'APPROVED' ? 'text-green-700' :
                    ap.status === 'REJECTED' ? 'text-red-700' : 'text-amber-700'
                  }>{ap.status}</strong>
                </td>
              </tr>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold">요청자</td>
                <td className="border border-gray-400 p-3">{ap.requester?.name || ap.requester?.username}</td>
              </tr>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold">결재자</td>
                <td className="border border-gray-400 p-3">{ap.approver?.name || ap.approver?.username}</td>
              </tr>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold">요청 일시</td>
                <td className="border border-gray-400 p-3">{requestedAt?.toLocaleString('ko-KR') || '-'}</td>
              </tr>
              <tr>
                <td className="border border-gray-400 bg-gray-50 p-3 font-semibold">승인 일시</td>
                <td className="border border-gray-400 p-3">{approvedAt?.toLocaleString('ko-KR') || '-'}</td>
              </tr>
            </tbody>
          </table>

          <div className="grid grid-cols-2 gap-8 mt-16">
            <div className="text-center">
              <p className="mb-16 text-gray-700">요청자 서명</p>
              {ap.requesterSignature ? (
                <img src={ap.requesterSignature} alt="요청자 서명" className="h-20 mx-auto" />
              ) : (
                <div className="h-20 border-b-2 border-gray-400 mx-8" />
              )}
              <p className="text-sm mt-2">{ap.requester?.name || ap.requester?.username}</p>
            </div>
            <div className="text-center">
              <p className="mb-16 text-gray-700">결재자 서명</p>
              {ap.executiveSignature ? (
                <img src={ap.executiveSignature} alt="결재자 서명" className="h-20 mx-auto" />
              ) : (
                <div className="h-20 border-b-2 border-gray-400 mx-8" />
              )}
              <p className="text-sm mt-2">{ap.approver?.name || ap.approver?.username}</p>
            </div>
          </div>

          <p className="text-xs text-center text-gray-400 mt-20">
            안전관리 통합 플랫폼 · 결재 ID {ap.id}
          </p>
        </div>
      </div>
    </>
  );
}
