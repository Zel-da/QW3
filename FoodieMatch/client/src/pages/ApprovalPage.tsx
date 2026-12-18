import { useState, useMemo } from 'react';
import { useRoute, useLocation } from 'wouter';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/context/AuthContext';
import { LoadingSpinner } from '@/components/LoadingSpinner';
import {
  CheckCircle,
  XCircle,
  ClipboardCheck,
  ShieldCheck,
  AlertTriangle,
  Users,
  FileText,
  ExternalLink,
  Calendar,
  User,
  Clock,
  Download,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { SignatureDialog } from '@/components/SignatureDialog';

interface ApprovalRequest {
  id: string;
  status: string;
  requestedAt: string;
  approvedAt?: string;
  monthlyReport: {
    id: string;
    teamId: number;
    year: number;
    month: number;
    team?: {
      id: number;
      name: string;
    };
  };
  requester: {
    id: string;
    name: string;
    username: string;
  };
  approver: {
    id: string;
    name: string;
    username: string;
  };
}

interface DailyReport {
  id: number;
  reportDate: string;
  managerName?: string;
  remarks?: string;
  reportDetails: {
    id: number;
    itemId: number;
    checkState?: string;
    actionDescription?: string;
    actionTaken?: string;
    actionStatus?: string;
  }[];
  reportSignatures: {
    id: number;
    userId?: string;
    memberId?: number;
    signedAt: string;
    signatureImage?: string;
  }[];
}

interface TemplateItem {
  id: number;
  category: string;
  description: string;
  displayOrder: number;
}

interface MonthlyData {
  dailyReports: DailyReport[];
  teamName?: string;
  year: string;
  month: string;
  checklistTemplate?: { templateItems: TemplateItem[] };
  monthlyApproval?: any;
  approver?: any;
}

const fetchApprovalRequest = async (approvalId: string) => {
  const res = await axios.get(`/api/approvals/${approvalId}`);
  return res.data;
};

const fetchMonthlyData = async (teamId: number, year: number, month: number) => {
  const res = await axios.get(`/api/tbm/monthly?teamId=${teamId}&year=${year}&month=${month}`);
  return res.data;
};

// Skeleton 로딩 컴포넌트
function TBMSummarySkeleton() {
  return (
    <div className="space-y-6">
      {/* 통계 카드 스켈레톤 */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {[1, 2, 3].map((i) => (
          <Card key={i}>
            <CardContent className="pt-6">
              <div className="flex items-center gap-3">
                <Skeleton className="h-10 w-10 rounded-lg" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-20" />
                  <Skeleton className="h-6 w-32" />
                </div>
              </div>
              <Skeleton className="h-2 w-full mt-3" />
            </CardContent>
          </Card>
        ))}
      </div>
      {/* 테이블 스켈레톤 */}
      <Card>
        <CardContent className="pt-6">
          <Skeleton className="h-5 w-40 mb-4" />
          <div className="space-y-3">
            {[1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// 점검항목 일별 그리드
function ChecklistGrid({ monthlyData, year, month }: { monthlyData: MonthlyData; year: number; month: number }) {
  const items = monthlyData.checklistTemplate?.templateItems || [];
  const reports = monthlyData.dailyReports;
  const daysInMonth = new Date(year, month, 0).getDate();

  if (items.length === 0) return null;

  // 날짜별 report 매핑
  const reportByDay = new Map<number, DailyReport>();
  reports.forEach(r => {
    const d = new Date(r.reportDate).getDate();
    reportByDay.set(d, r);
  });

  // 카테고리별 그룹핑
  const categories = new Map<string, TemplateItem[]>();
  items.forEach((item: TemplateItem) => {
    const cat = item.category || '기타';
    if (!categories.has(cat)) categories.set(cat, []);
    categories.get(cat)!.push(item);
  });

  const getCheckSymbol = (day: number, itemId: number) => {
    const report = reportByDay.get(day);
    if (!report) return { symbol: '', bg: 'bg-gray-50' };
    const detail = report.reportDetails.find(d => d.itemId === itemId);
    if (!detail?.checkState) return { symbol: '', bg: 'bg-gray-50' };
    const s = detail.checkState.toUpperCase();
    if (s === 'X' || s === 'BAD' || s === 'NG' || s === '불량' || s === '×')
      return { symbol: 'X', bg: 'bg-red-100 text-red-700' };
    if (s === '△' || s === 'WARNING' || s === '주의')
      return { symbol: '△', bg: 'bg-yellow-100 text-yellow-700' };
    return { symbol: 'O', bg: 'bg-white text-green-700' };
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">월별 점검 항목</CardTitle>
      </CardHeader>
      <CardContent className="pt-0">
        <div className="overflow-x-auto border rounded-md">
          <table className="text-xs border-collapse min-w-max">
            <thead>
              <tr className="bg-muted/50">
                <th className="border px-2 py-1.5 text-left sticky left-0 bg-muted/50 z-10 min-w-[60px]">구분</th>
                <th className="border px-2 py-1.5 text-left sticky left-[60px] bg-muted/50 z-10 min-w-[200px]">점검내용</th>
                {Array.from({ length: daysInMonth }, (_, i) => i + 1).map(d => (
                  <th key={d} className="border px-1 py-1.5 text-center min-w-[24px]">{d}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from(categories.entries()).map(([cat, catItems]) =>
                catItems.map((item, idx) => (
                  <tr key={item.id}>
                    {idx === 0 && (
                      <td rowSpan={catItems.length} className="border px-2 py-1 font-medium sticky left-0 bg-white z-10 align-top">
                        {cat}
                      </td>
                    )}
                    <td className="border px-2 py-1 sticky left-[60px] bg-white z-10 whitespace-nowrap overflow-hidden max-w-[200px] text-ellipsis">
                      {item.description}
                    </td>
                    {Array.from({ length: daysInMonth }, (_, i) => i + 1).map(d => {
                      const { symbol, bg } = getCheckSymbol(d, item.id);
                      return (
                        <td key={d} className={`border px-0 py-0 text-center font-medium ${bg}`}>
                          {symbol}
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

export default function ApprovalPage() {
  const [, params] = useRoute('/approval/:approvalId');
  const [, navigate] = useLocation();
  const approvalId = params?.approvalId || '';
  const { toast } = useToast();

  const queryClient = useQueryClient();
  const { user: currentUser } = useAuth();

  // 관리자: 잘못 승인·요청된 결재 취소 (취소 후 팀이 다시 요청 가능)
  const adminCancelMutation = useMutation({
    mutationFn: async (reason: string) => {
      const res = await axios.post(`/api/approvals/${approvalId}/admin-cancel`, { reason });
      return res.data;
    },
    onSuccess: (data: any) => {
      toast({ title: '결재 취소 완료', description: data?.message });
      queryClient.invalidateQueries({ queryKey: ['approvalRequest', approvalId] });
      queryClient.invalidateQueries({ queryKey: ['sentApprovals'] });
      queryClient.invalidateQueries({ queryKey: ['receivedApprovals'] });
      queryClient.invalidateQueries({ queryKey: ['monthly-approval-status'] });
      queryClient.invalidateQueries({ queryKey: ['monthlyReport'] });
      queryClient.invalidateQueries({ queryKey: ['approvals-pending-home'] });
    },
    onError: (e: any) => toast({ title: '결재 취소 실패', description: e?.response?.data?.message || e.message, variant: 'destructive' }),
  });
  const handleAdminCancel = () => {
    const reason = window.prompt('결재 취소 사유를 입력하세요 (예: 월 선택 오류 — 11월로 잘못 요청됨)\n취소하면 팀에서 다시 결재를 요청할 수 있습니다.');
    if (reason && reason.trim()) adminCancelMutation.mutate(reason.trim());
  };
  const [signatureImage, setSignatureImage] = useState<string | null>(null);
  const [isSigDialogOpen, setIsSigDialogOpen] = useState(false);
  const [showRejectDialog, setShowRejectDialog] = useState(false);
  const [rejectionReason, setRejectionReason] = useState('');
  const [approvalComplete, setApprovalComplete] = useState<'approved' | 'rejected' | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);

  const { data: approvalRequest, isLoading, error } = useQuery<ApprovalRequest>({
    queryKey: ['approvalRequest', approvalId],
    queryFn: () => fetchApprovalRequest(approvalId),
    enabled: !!approvalId,
    staleTime: 0, // 항상 최신 데이터 가져오기 (이미 처리된 결재 상태 즉시 반영)
  });

  // TBM 월별 데이터 조회
  const { data: monthlyData, isLoading: isMonthlyLoading } = useQuery<MonthlyData>({
    queryKey: [
      'tbmMonthly',
      approvalRequest?.monthlyReport.teamId,
      approvalRequest?.monthlyReport.year,
      approvalRequest?.monthlyReport.month,
    ],
    queryFn: () =>
      fetchMonthlyData(
        approvalRequest!.monthlyReport.teamId,
        approvalRequest!.monthlyReport.year,
        approvalRequest!.monthlyReport.month
      ),
    enabled: !!approvalRequest && (approvalRequest.status === 'PENDING' || approvalRequest.status === 'APPROVED'),
  });

  // 요약 통계 계산
  const summary = useMemo(() => {
    if (!monthlyData?.dailyReports) return null;

    const reports = monthlyData.dailyReports;
    const totalDays = new Date(
      approvalRequest!.monthlyReport.year,
      approvalRequest!.monthlyReport.month,
      0
    ).getDate();
    const writtenDays = reports.length;
    const writeRate = totalDays > 0 ? Math.round((writtenDays / totalDays) * 100) : 0;

    // 점검 결과 집계
    let checkOk = 0;
    let checkWarning = 0;
    let checkBad = 0;
    let totalItems = 0;

    reports.forEach((r) => {
      r.reportDetails.forEach((d) => {
        totalItems++;
        const state = d.checkState?.toUpperCase();
        if (state === 'O' || state === 'OK' || state === 'GOOD' || state === '양호' || state === '○') {
          checkOk++;
        } else if (state === 'X' || state === 'BAD' || state === 'NG' || state === '불량' || state === '×') {
          checkBad++;
        } else if (state === '△' || state === 'WARNING' || state === '주의') {
          checkWarning++;
        } else if (state) {
          // 다른 상태값이 있으면 양호로 처리
          checkOk++;
        }
      });
    });

    // 서명 현황
    const totalSignatures = reports.reduce((sum, r) => sum + r.reportSignatures.length, 0);

    // 특이사항 (불량/주의 건수)
    const issueCount = checkBad + checkWarning;

    return {
      totalDays,
      writtenDays,
      writeRate,
      checkOk,
      checkWarning,
      checkBad,
      totalItems,
      totalSignatures,
      issueCount,
    };
  }, [monthlyData, approvalRequest]);

  // 이상 항목(△/X) 평탄화 — 날짜 오름차순
  const issueRows = useMemo(() => {
    if (!monthlyData?.dailyReports) return [];
    const itemMap = new Map<number, string>();
    (monthlyData.checklistTemplate?.templateItems || []).forEach((item) => {
      itemMap.set(item.id, item.description);
    });
    const rows: {
      key: string;
      sortKey: number;
      dateStr: string;
      itemDescription: string;
      checkState: string;
      actionDescription?: string;
      actionTaken?: string;
    }[] = [];
    for (const report of monthlyData.dailyReports) {
      const date = new Date(report.reportDate);
      const dateStr = `${date.getMonth() + 1}/${date.getDate()}`;
      for (const d of report.reportDetails) {
        const s = d.checkState?.toUpperCase();
        const isIssue =
          s === 'X' || s === 'BAD' || s === 'NG' || s === '불량' || s === '×' ||
          s === '△' || s === 'WARNING' || s === '주의';
        if (!isIssue) continue;
        rows.push({
          key: `${report.id}-${d.id}`,
          sortKey: date.getTime(),
          dateStr,
          itemDescription: itemMap.get(d.itemId) ?? '-',
          checkState: d.checkState ?? '',
          actionDescription: d.actionDescription,
          actionTaken: d.actionTaken,
        });
      }
    }
    return rows.sort((a, b) => a.sortKey - b.sortKey);
  }, [monthlyData]);

  const approveMutation = useMutation({
    mutationFn: async (signature: string) => {
      const res = await axios.post(`/api/approvals/${approvalId}/approve`, {
        signature,
      });
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['approvalRequest', approvalId] });
      queryClient.invalidateQueries({ queryKey: ['sentApprovals'] });
      queryClient.invalidateQueries({ queryKey: ['receivedApprovals'] });
      queryClient.invalidateQueries({ queryKey: ['approvals-pending-home'] });
      queryClient.invalidateQueries({ queryKey: ['monthlyReport'] });
      queryClient.invalidateQueries({ queryKey: ['monthly-approval-status'] });
      toast({
        title: "결재 완료",
        description: "결재가 성공적으로 완료되었습니다. 결재 이력으로 이동합니다.",
      });
      setApprovalComplete('approved');
      // 화면 전환이 사용자에게 확실히 보이도록 결재 이력 페이지로 자동 이동
      setTimeout(() => navigate('/approval-history'), 1500);
    },
    onError: (error: any) => {
      queryClient.invalidateQueries({ queryKey: ['approvalRequest', approvalId] });
      const serverMsg = error?.response?.data?.message;
      const statusCode = error?.response?.status;
      console.error('[Approval] approve failed:', statusCode, serverMsg, error);
      toast({
        title: `결재 처리 실패${statusCode ? ` (${statusCode})` : ''}`,
        description: serverMsg
          || (statusCode === 403 ? '결재 권한이 없습니다. 팀 관리에서 결재자로 지정되어 있는지 확인해주세요.' : '')
          || (statusCode === 400 ? '이미 처리된 결재이거나 잘못된 요청입니다. 새로고침 후 다시 시도해주세요.' : '')
          || '결재 처리 중 오류가 발생했습니다. 관리자에게 문의해주세요.',
        variant: "destructive",
      });
    },
  });

  const rejectMutation = useMutation({
    mutationFn: async (reason: string) => {
      const res = await axios.post(`/api/approvals/${approvalId}/reject`, {
        rejectionReason: reason,
      });
      return res.data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['approvalRequest', approvalId] });
      queryClient.invalidateQueries({ queryKey: ['sentApprovals'] });
      queryClient.invalidateQueries({ queryKey: ['receivedApprovals'] });
      queryClient.invalidateQueries({ queryKey: ['approvals-pending-home'] });
      queryClient.invalidateQueries({ queryKey: ['monthlyReport'] });
      queryClient.invalidateQueries({ queryKey: ['monthly-approval-status'] });
      toast({
        title: "반려 완료",
        description: "결재가 반려되었습니다. 결재 이력으로 이동합니다.",
      });
      setShowRejectDialog(false);
      setApprovalComplete('rejected');
      setTimeout(() => navigate('/approval-history'), 1500);
    },
    onError: (error: any) => {
      queryClient.invalidateQueries({ queryKey: ['approvalRequest', approvalId] });
      const serverMsg = error?.response?.data?.message;
      const statusCode = error?.response?.status;
      console.error('[Approval] reject failed:', statusCode, serverMsg, error);
      toast({
        title: `반려 처리 실패${statusCode ? ` (${statusCode})` : ''}`,
        description: serverMsg
          || (statusCode === 403 ? '결재 권한이 없습니다. 팀 관리에서 결재자로 지정되어 있는지 확인해주세요.' : '')
          || (statusCode === 400 ? '이미 처리된 결재이거나 잘못된 요청입니다. 새로고침 후 다시 시도해주세요.' : '')
          || '반려 처리 중 오류가 발생했습니다. 관리자에게 문의해주세요.',
        variant: "destructive",
      });
    },
  });

  const handleApprove = async () => {
    if (!signatureImage) {
      toast({
        title: "서명 필요",
        description: "서명을 해주세요.",
        variant: "destructive",
      });
      return;
    }

    await approveMutation.mutateAsync(signatureImage);
  };

  const handleDownloadExcel = async () => {
    if (!approvalRequest) return;
    setIsDownloading(true);
    try {
      const { teamId, year, month } = approvalRequest.monthlyReport;
      const params = new URLSearchParams({ teamId: String(teamId), year: String(year), month: String(month) });
      const response = await fetch(`/api/tbm/monthly-excel?${params}`, { credentials: 'include' });
      if (!response.ok) throw new Error('Download failed');
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const teamName = approvalRequest.monthlyReport.team?.name || 'Team';
      link.setAttribute('download', `TBM_${teamName}_${year}_${String(month).padStart(2, '0')}.xlsx`);
      document.body.appendChild(link);
      link.click();
      if (link.parentNode) link.parentNode.removeChild(link);
      window.URL.revokeObjectURL(url);
      toast({ title: "성공", description: "종합보고서가 다운로드되었습니다." });
    } catch (error) {
      toast({ title: "오류", description: "다운로드 중 오류가 발생했습니다.", variant: "destructive" });
    } finally {
      setIsDownloading(false);
    }
  };

  const handleReject = async () => {
    if (!rejectionReason.trim()) {
      toast({
        title: "반려 사유 필요",
        description: "반려 사유를 입력해주세요.",
        variant: "destructive",
      });
      return;
    }

    await rejectMutation.mutateAsync(rejectionReason);
  };

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (error || !approvalRequest) {
    const isUnauthorized = error && 'response' in error && (error as any).response?.status === 401;
    const isForbidden = error && 'response' in error && (error as any).response?.status === 403;

    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6">
            <div className="text-center">
              <XCircle className="h-12 w-12 text-red-500 mx-auto mb-4" />
              {isUnauthorized ? (
                <>
                  <h2 className="text-xl font-semibold mb-2">로그인이 필요합니다</h2>
                  <p className="text-muted-foreground mb-4">
                    결재를 진행하려면 먼저 로그인해 주세요.
                  </p>
                  <Button
                    onClick={() => navigate(`/login?redirect=/approval/${approvalId}`)}
                    className="mt-2"
                  >
                    로그인하기
                  </Button>
                </>
              ) : isForbidden ? (
                <>
                  <h2 className="text-xl font-semibold mb-2">결재 권한이 없습니다</h2>
                  <p className="text-muted-foreground">
                    이 결재는 지정된 결재자만 승인할 수 있습니다.
                  </p>
                </>
              ) : (
                <>
                  <h2 className="text-xl font-semibold mb-2">결재 요청을 찾을 수 없습니다</h2>
                  <p className="text-muted-foreground">
                    유효하지 않은 링크이거나 이미 처리된 결재 요청입니다.
                  </p>
                </>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // 방금 반려된 경우만 간단 메시지
  if (approvalComplete === 'rejected') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6">
            <div className="text-center">
              <XCircle className="h-12 w-12 text-red-500 mx-auto mb-4" />
              <h2 className="text-xl font-semibold mb-2">결재가 반려되었습니다</h2>
              <p className="text-muted-foreground mb-4">요청자에게 알림이 발송되었습니다.</p>
              <Button onClick={() => navigate('/')}>대시보드로 이동</Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // APPROVED 또는 방금 승인 완료: 보고서 뷰어와 함께 표시 (아래 본문에서 처리)
  const isApproved = approvalRequest.status === 'APPROVED' || approvalComplete === 'approved';
  // 결재 버튼은 지정된 결재자에게만 (요청자·관리자가 열면 403 나는 버튼이 보이던 문제)
  const isMyApproval = !!currentUser && ((approvalRequest as any).approverId || approvalRequest.approver?.id) === currentUser.id;

  // 회수된 결재: 대기로 보이며 승인 버튼이 남던 문제 → 회수 안내
  if (approvalRequest.status === 'WITHDRAWN') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6 text-center">
            <Clock className="h-12 w-12 text-slate-400 mx-auto mb-4" />
            <h2 className="text-xl font-semibold mb-2">요청자가 회수한 결재입니다</h2>
            <p className="text-muted-foreground mb-4">이 결재 요청은 회수되어 더 이상 처리할 필요가 없습니다. 다시 요청되면 새 알림이 발송됩니다.</p>
            <Button onClick={() => navigate('/')}>대시보드로 이동</Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (approvalRequest.status === 'REJECTED') {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <Card className="max-w-md w-full">
          <CardContent className="pt-6">
            <div className="text-center">
              <XCircle className="h-12 w-12 text-red-500 mx-auto mb-4" />
              <h2 className="text-xl font-semibold mb-2">결재가 반려되었습니다</h2>
              <p className="text-muted-foreground mb-2">
                이 문서는 반려 처리되었습니다.
              </p>
              <div className="text-sm text-muted-foreground space-y-1 mb-4">
                <p>결재자: {approvalRequest.approver?.name || approvalRequest.approver?.username || '-'}</p>
                <p>처리 일시: {approvalRequest.approvedAt ? new Date(approvalRequest.approvedAt).toLocaleString('ko-KR') : '-'}</p>
              </div>
              {(approvalRequest as any).rejectionReason && (
                <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded p-2 mb-4 text-left">
                  반려 사유: {(approvalRequest as any).rejectionReason}
                </p>
              )}
              <p className="text-xs text-muted-foreground mb-4">월별 보고서 화면에서 내용을 보완해 다시 결재를 요청할 수 있습니다.</p>
              <Button
                onClick={() => navigate('/')}
              >
                대시보드로 이동
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  const teamName = approvalRequest.monthlyReport.team?.name || '알 수 없음';
  const year = approvalRequest.monthlyReport.year;
  const month = approvalRequest.monthlyReport.month;
  const requesterName = approvalRequest.requester.name || approvalRequest.requester.username;

  return (
    <div className="min-h-screen bg-background p-4 lg:p-8">
      <div className="max-w-4xl mx-auto space-y-6">
        {/* A. 페이지 헤더 */}
        <Card>
          <CardHeader className="pb-4">
            <div className="flex items-center gap-3 mb-1">
              <div className="h-10 w-10 rounded-lg bg-primary/10 flex items-center justify-center">
                <FileText className="h-5 w-5 text-primary" />
              </div>
              <div>
                <CardTitle className="text-xl lg:text-2xl">TBM 월별 보고서 결재</CardTitle>
                <Badge variant={isApproved ? "default" : "outline"} className={`mt-1 ${isApproved ? 'bg-green-500' : ''}`}>
                  {isApproved ? '결재 완료' : '결재 대기'}
                </Badge>
              </div>
            </div>
          </CardHeader>
          <CardContent className="pt-0">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2 text-sm">
              <div className="flex items-center gap-2 text-muted-foreground">
                <Users className="h-4 w-4 shrink-0" />
                <span>팀:</span>
                <span className="font-medium text-foreground">{teamName}</span>
              </div>
              <div className="flex items-center gap-2 text-muted-foreground">
                <Calendar className="h-4 w-4 shrink-0" />
                <span>기간:</span>
                <span className="font-medium text-foreground">{year}년 {month}월</span>
              </div>
              <div className="flex items-center gap-2 text-muted-foreground">
                <User className="h-4 w-4 shrink-0" />
                <span>요청자:</span>
                <span className="font-medium text-foreground">{requesterName}</span>
              </div>
              <div className="flex items-center gap-2 text-muted-foreground">
                <Clock className="h-4 w-4 shrink-0" />
                <span>요청일:</span>
                <span className="font-medium text-foreground">
                  {new Date(approvalRequest.requestedAt).toLocaleString('ko-KR')}
                </span>
              </div>
            </div>
            {isApproved && (
              <div className="mt-3 p-3 bg-green-50 rounded-lg border border-green-200 flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-green-700">결재 완료</p>
                  <p className="text-xs text-green-600">
                    {approvalRequest.approvedAt ? new Date(approvalRequest.approvedAt).toLocaleString('ko-KR') : ''} | 결재자: {approvalRequest.approver?.name || '-'}
                  </p>
                </div>
                <Button variant="outline" size="sm" className="gap-2" onClick={handleDownloadExcel} disabled={isDownloading}>
                  <Download className="h-4 w-4" />
                  {isDownloading ? '다운로드 중...' : '종합보고서 다운로드'}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        {/* 다운로드 버튼 (PENDING) */}
        {!isApproved && (
          <Card>
            <CardContent className="py-4">
              <div className="flex items-center justify-between">
                <p className="text-sm text-muted-foreground">결재 전 보고서를 확인하세요</p>
                <Button variant="outline" size="sm" className="gap-2" onClick={handleDownloadExcel} disabled={isDownloading}>
                  <Download className="h-4 w-4" />
                  {isDownloading ? '다운로드 중...' : '종합보고서 다운로드'}
                </Button>
              </div>
            </CardContent>
          </Card>
        )}

        {/* B-C. TBM 요약 및 일별 현황 */}
        {isMonthlyLoading ? (
          <TBMSummarySkeleton />
        ) : summary && monthlyData ? (
          <>
            {/* B. 요약 통계 카드 (3열 그리드) */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {/* 보고서 작성 */}
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-lg bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center">
                      <ClipboardCheck className="h-5 w-5 text-blue-600 dark:text-blue-400" />
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">보고서 작성</p>
                      <p className="text-lg font-bold">
                        {summary.writtenDays}<span className="text-sm font-normal text-muted-foreground">/{summary.totalDays}일</span>
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-muted-foreground">작성률</span>
                      <span className="font-medium">{summary.writeRate}%</span>
                    </div>
                    <Progress value={summary.writeRate} className="h-2" />
                  </div>
                </CardContent>
              </Card>

              {/* 점검 결과 */}
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-3">
                    <div className="h-10 w-10 rounded-lg bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
                      <ShieldCheck className="h-5 w-5 text-green-600 dark:text-green-400" />
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">점검 결과</p>
                      <p className="text-lg font-bold">
                        {summary.totalItems}<span className="text-sm font-normal text-muted-foreground"> 항목</span>
                      </p>
                    </div>
                  </div>
                  <div className="mt-3 flex items-center gap-2 flex-wrap">
                    <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 border-0 hover:bg-green-100">
                      ○ {summary.checkOk}
                    </Badge>
                    <Badge className="bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400 border-0 hover:bg-yellow-100">
                      △ {summary.checkWarning}
                    </Badge>
                    <Badge className="bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 border-0 hover:bg-red-100">
                      X {summary.checkBad}
                    </Badge>
                  </div>
                </CardContent>
              </Card>

              {/* 특이사항 */}
              <Card>
                <CardContent className="pt-6">
                  <div className="flex items-center gap-3">
                    <div className={`h-10 w-10 rounded-lg flex items-center justify-center ${
                      summary.issueCount > 0
                        ? 'bg-amber-100 dark:bg-amber-900/30'
                        : 'bg-emerald-100 dark:bg-emerald-900/30'
                    }`}>
                      <AlertTriangle className={`h-5 w-5 ${
                        summary.issueCount > 0
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-emerald-600 dark:text-emerald-400'
                      }`} />
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">특이사항</p>
                      <p className="text-lg font-bold">
                        {summary.issueCount > 0 ? (
                          <span className="text-amber-600 dark:text-amber-400">주의 {summary.issueCount}건</span>
                        ) : (
                          <span className="text-emerald-600 dark:text-emerald-400">양호</span>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="mt-3">
                    {summary.issueCount > 0 ? (
                      <p className="text-xs text-muted-foreground">
                        불량 {summary.checkBad}건, 주의 {summary.checkWarning}건이 확인되었습니다.
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        점검 항목에서 특이사항이 없습니다.
                      </p>
                    )}
                  </div>
                </CardContent>
              </Card>
            </div>

            {/* C. 이상 항목 내역 (△/X) */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">이상 항목 내역</CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="max-h-[400px] overflow-auto rounded-md border">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/50">
                        <TableHead className="w-[100px]">날짜</TableHead>
                        <TableHead>점검항목</TableHead>
                        <TableHead className="w-[80px] text-center">상태</TableHead>
                        <TableHead>위험예측</TableHead>
                        <TableHead>조치사항</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {issueRows.length > 0 ? (
                        issueRows.map((row) => {
                          const isBad = row.checkState === 'X' || row.checkState === '×' ||
                            row.checkState.toUpperCase() === 'BAD' ||
                            row.checkState.toUpperCase() === 'NG' ||
                            row.checkState === '불량';
                          return (
                            <TableRow key={row.key}>
                              <TableCell className="font-medium whitespace-nowrap">
                                {row.dateStr}
                              </TableCell>
                              <TableCell className="text-sm">{row.itemDescription}</TableCell>
                              <TableCell className="text-center">
                                <Badge className={
                                  isBad
                                    ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 border-0 hover:bg-red-100'
                                    : 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 border-0 hover:bg-amber-100'
                                }>
                                  {row.checkState}
                                </Badge>
                              </TableCell>
                              <TableCell className="text-sm">
                                {row.actionDescription || '-'}
                              </TableCell>
                              <TableCell className="text-sm">
                                {row.actionTaken || '-'}
                              </TableCell>
                            </TableRow>
                          );
                        })
                      ) : (
                        <TableRow>
                          <TableCell colSpan={5} className="text-center text-muted-foreground py-8">
                            이상 항목이 없습니다.
                          </TableCell>
                        </TableRow>
                      )}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          </>
        ) : null}

        {/* 점검항목 일별 그리드 */}
        {monthlyData && approvalRequest && (
          <ChecklistGrid
            monthlyData={monthlyData}
            year={approvalRequest.monthlyReport.year}
            month={approvalRequest.monthlyReport.month}
          />
        )}

        {/* D. 상세 보고서 링크 */}
        <Card>
          <CardContent className="py-4">
            <div className="flex items-center justify-between">
              <div>
                <p className="font-medium text-sm">상세 보고서</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {teamName}의 {year}년 {month}월 TBM 일지 전체 내역을 확인합니다.
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                asChild
              >
                <a
                  href={`/monthly-report?teamId=${approvalRequest.monthlyReport.teamId}&year=${year}&month=${month}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="gap-1.5"
                >
                  <ExternalLink className="h-4 w-4" />
                  보고서 보기
                </a>
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* E. 서명 + 결재 버튼 (PENDING만) */}
        {!isApproved && !isMyApproval && (
          <Card>
            <CardContent className="pt-6 text-center text-sm text-muted-foreground">
              결재자 {approvalRequest.approver?.name || approvalRequest.approver?.username || ''}님의 결재를 기다리는 중입니다.
            </CardContent>
          </Card>
        )}
        {!isApproved && isMyApproval && <Card>
          <CardContent className="pt-6 space-y-4">
            {/* 서명 영역 */}
            <div className="space-y-2">
              <label className="font-semibold text-sm">결재 서명</label>
              {signatureImage ? (
                <div className="flex items-center gap-4 p-4 border rounded-lg bg-muted/30">
                  <CheckCircle className="h-5 w-5 text-green-600 shrink-0" />
                  <span className="text-sm text-green-600 font-medium">서명 완료</span>
                  <img
                    src={signatureImage}
                    alt="결재 서명"
                    className="h-16 w-32 object-contain border rounded bg-white"
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setIsSigDialogOpen(true)}
                    disabled={approveMutation.isPending || rejectMutation.isPending}
                  >
                    다시 서명
                  </Button>
                </div>
              ) : (
                <div className="p-6 border-2 border-dashed rounded-lg bg-muted/20 text-center">
                  <Button
                    onClick={() => setIsSigDialogOpen(true)}
                    disabled={approveMutation.isPending || rejectMutation.isPending}
                    variant="outline"
                    className="gap-2"
                  >
                    <ClipboardCheck className="h-4 w-4" />
                    서명하기
                  </Button>
                  <p className="text-xs text-muted-foreground mt-2">
                    결재를 위해 서명을 해주세요.
                  </p>
                </div>
              )}
            </div>

            {/* 결재 버튼 */}
            <div className="flex justify-between gap-4 pt-2 border-t">
              <Button
                onClick={() => setShowRejectDialog(true)}
                disabled={approveMutation.isPending || rejectMutation.isPending}
                variant="destructive"
                size="lg"
                className="gap-2"
              >
                <XCircle className="h-4 w-4" />
                반려
              </Button>
              <Button
                onClick={handleApprove}
                disabled={!signatureImage || approveMutation.isPending || rejectMutation.isPending}
                size="lg"
                className="gap-2"
              >
                <CheckCircle className="h-4 w-4" />
                {approveMutation.isPending ? '처리 중...' : '결재 완료'}
              </Button>
            </div>
          </CardContent>
        </Card>}

        {/* 대시보드 이동 (APPROVED) */}
        {isApproved && (
          <div className="flex justify-center gap-2 flex-wrap">
            <Button
              variant="outline"
              onClick={() => window.open(`/monthly-approval-print/${approvalId}`, '_blank', 'noopener')}
            >
              <FileText className="h-4 w-4 mr-1.5" />결재 보고서 인쇄
            </Button>
            <Button variant="outline" onClick={() => navigate('/')}>대시보드로 이동</Button>
          </div>
        )}

        {/* 관리자 전용: 잘못된 결재 취소 */}
        {currentUser?.role === 'ADMIN' && (approvalRequest.status === 'APPROVED' || approvalRequest.status === 'PENDING') && (
          <div className="flex justify-center">
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive hover:text-destructive"
              disabled={adminCancelMutation.isPending}
              onClick={handleAdminCancel}
            >
              <XCircle className="h-4 w-4 mr-1.5" />
              {adminCancelMutation.isPending ? '취소 중...' : '관리자: 이 결재 취소 (팀 재요청 가능)'}
            </Button>
          </div>
        )}

        {/* 반려 사유 입력 Dialog */}
        <Dialog open={showRejectDialog} onOpenChange={setShowRejectDialog}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>결재 반려</DialogTitle>
              <DialogDescription>
                결재를 반려하는 사유를 입력해주세요. 요청자에게 반려 사유가 전달됩니다.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label htmlFor="rejection-reason">반려 사유</Label>
                <Textarea
                  id="rejection-reason"
                  placeholder="반려 사유를 상세히 입력해주세요..."
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  rows={5}
                  className="resize-none"
                />
              </div>
            </div>
            <DialogFooter>
              <Button
                variant="outline"
                onClick={() => {
                  setShowRejectDialog(false);
                  setRejectionReason('');
                }}
                disabled={rejectMutation.isPending}
              >
                취소
              </Button>
              <Button
                variant="destructive"
                onClick={handleReject}
                disabled={!rejectionReason.trim() || rejectMutation.isPending}
              >
                {rejectMutation.isPending ? '처리 중...' : '반려 확인'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <SignatureDialog
          isOpen={isSigDialogOpen}
          onClose={() => setIsSigDialogOpen(false)}
          onSave={(data) => { setSignatureImage(data); setIsSigDialogOpen(false); }}
          userName={approvalRequest.approver?.name || approvalRequest.approver?.username || '결재자'}
        />
      </div>
    </div>
  );
}
