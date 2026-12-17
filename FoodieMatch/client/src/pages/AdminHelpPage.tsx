import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { ArrowLeft } from 'lucide-react';

export default function AdminHelpPage() {
  const iframeRef = useRef<HTMLIFrameElement>(null);

  // iframe 내부(/admin-guide.html)에서 navigateTo 호출 시 부모 창에서 처리.
  // 보안: 같은 origin + 내부 상대 경로만 허용 (외부 하이재킹 방지).
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type !== 'navigate') return;
      const path = String(event.data.path ?? '');
      // 내부 상대 경로만 허용. "//" 프로토콜-상대·"http://" 절대 URL 차단.
      if (!path.startsWith('/') || path.startsWith('//')) return;
      window.location.href = path;
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, []);

  const handleGoBack = () => {
    // 브라우저 히스토리가 있으면 뒤로가기, 없으면 더보기로
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = '/more';
    }
  };

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <div className="sticky top-0 z-50 bg-white border-b shadow-sm">
        <div className="container mx-auto px-4 py-3 flex items-center gap-4">
          <Button
            variant="outline"
            size="sm"
            onClick={handleGoBack}
            className="flex items-center gap-2"
          >
            <ArrowLeft className="h-4 w-4" />
            돌아가기
          </Button>
          <h1 className="text-xl font-semibold">관리자 업무 절차서</h1>
        </div>
      </div>

      {/* Admin guide content iframe — 내부 same-origin 문서. sandbox로 top 네비게이션 차단 */}
      <iframe
        ref={iframeRef}
        src="/admin-guide.html"
        title="관리자 업무 절차서"
        className="w-full border-0"
        style={{ height: 'calc(100vh - 60px)' }}
        sandbox="allow-scripts allow-same-origin allow-popups"
      />
    </div>
  );
}
