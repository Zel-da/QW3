/**
 * 공지사항 조회자 모달 — 본 사람 / 안 본 사람 리스트.
 * HomePage 공지 뱃지, DashboardHomePage 최신 공지 팝업 등에서 공용.
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription,
} from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Search } from 'lucide-react';

interface Reader {
  userId: string;
  userName: string;
  teamName: string | null;
  site: string | null;
  firstReadAt?: string;
  lastReadAt?: string;
  readCount?: number;
}

interface Props {
  noticeId: string | null;
  noticeTitle?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function NoticeReadersDialog({ noticeId, noticeTitle, open, onOpenChange }: Props) {
  const [tab, setTab] = useState<'read' | 'unread'>('read');
  const [search, setSearch] = useState('');

  const { data, isLoading } = useQuery<{
    readers: Reader[];
    unread: Reader[];
    totalRecipients: number;
    totalReaders: number;
  }>({
    queryKey: ['notice-readers', noticeId],
    queryFn: async () => {
      const res = await fetch(`/api/notices/${noticeId}/readers`, { credentials: 'include' });
      if (!res.ok) throw new Error('조회 실패');
      return res.json();
    },
    enabled: !!noticeId && open,
  });

  const filterList = (list: Reader[]) => {
    const s = search.trim().toLowerCase();
    if (!s) return list;
    return list.filter(
      r =>
        r.userName.toLowerCase().includes(s) ||
        (r.teamName || '').toLowerCase().includes(s) ||
        (r.site || '').toLowerCase().includes(s)
    );
  };

  const readList = filterList(data?.readers || []);
  const unreadList = filterList(data?.unread || []);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle>조회 현황</DialogTitle>
          <DialogDescription>
            {noticeTitle && <span className="font-medium">「{noticeTitle}」 — </span>}
            {data && (
              <>
                전체 {data.totalRecipients}명 중{' '}
                <span className="text-green-700 font-medium">조회 {data.totalReaders}</span>
                {' / '}
                <span className="text-amber-700 font-medium">미조회 {data.totalRecipients - data.totalReaders}</span>
              </>
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="relative mb-2">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            placeholder="이름·팀·현장 검색"
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="pl-9"
          />
        </div>

        <Tabs value={tab} onValueChange={v => setTab(v as any)} className="flex-1 flex flex-col overflow-hidden">
          <TabsList className="grid grid-cols-2">
            <TabsTrigger value="read">
              조회 완료 <Badge variant="secondary" className="ml-2">{readList.length}</Badge>
            </TabsTrigger>
            <TabsTrigger value="unread">
              미조회 <Badge variant="secondary" className="ml-2 bg-amber-100 text-amber-800">{unreadList.length}</Badge>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="read" className="flex-1 overflow-y-auto mt-2">
            {isLoading ? (
              <p className="p-4 text-center text-muted-foreground">불러오는 중...</p>
            ) : readList.length === 0 ? (
              <p className="p-4 text-center text-muted-foreground">조회한 사람이 없습니다.</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-white border-b">
                  <tr className="text-left text-muted-foreground">
                    <th className="py-2 pr-3">이름</th>
                    <th className="py-2 pr-3">팀/현장</th>
                    <th className="py-2 text-right">조회 일시</th>
                  </tr>
                </thead>
                <tbody>
                  {readList.map(r => (
                    <tr key={r.userId} className="border-b border-slate-100">
                      <td className="py-2 pr-3">{r.userName}</td>
                      <td className="py-2 pr-3 text-xs text-muted-foreground">
                        {r.teamName || '-'} {r.site && `· ${r.site}`}
                      </td>
                      <td className="py-2 text-right text-xs text-muted-foreground">
                        {r.lastReadAt ? new Date(r.lastReadAt).toLocaleString('ko-KR') : '-'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </TabsContent>

          <TabsContent value="unread" className="flex-1 overflow-y-auto mt-2">
            {isLoading ? (
              <p className="p-4 text-center text-muted-foreground">불러오는 중...</p>
            ) : unreadList.length === 0 ? (
              <p className="p-4 text-center text-green-700">👏 모두가 조회했습니다.</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="sticky top-0 bg-white border-b">
                  <tr className="text-left text-muted-foreground">
                    <th className="py-2 pr-3">이름</th>
                    <th className="py-2">팀/현장</th>
                  </tr>
                </thead>
                <tbody>
                  {unreadList.map(r => (
                    <tr key={r.userId} className="border-b border-slate-100">
                      <td className="py-2 pr-3">{r.userName}</td>
                      <td className="py-2 text-xs text-muted-foreground">
                        {r.teamName || '-'} {r.site && `· ${r.site}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
