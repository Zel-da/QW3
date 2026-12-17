/**
 * 섹션 참여자 서명 입력 — 위험성평가 2~5번 섹션 공용.
 * 각 서명: { name: string, image: string(base64) }
 * - '서명 추가' → 이름 입력 → 서명 캔버스 모달 → 완료 시 리스트에 추가
 * - 썸네일 + 이름 + 삭제 버튼
 * - 서버 저장 포맷: participantsSig Json 배열
 */
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SignatureDialog } from '@/components/SignatureDialog';
import { Plus, Trash2 } from 'lucide-react';

export interface ParticipantSignature {
  name: string;
  image: string;
}

interface Props {
  value: ParticipantSignature[];
  onChange: (value: ParticipantSignature[]) => void;
  disabled?: boolean;
  label?: string;
}

export function ParticipantsSignatures({ value, onChange, disabled, label = '참여자 서명' }: Props) {
  const list = Array.isArray(value) ? value : [];
  const [addingName, setAddingName] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [preview, setPreview] = useState<string | null>(null);

  const startAdd = () => { setNewName(''); setAddingName(''); };
  const confirmName = () => {
    if (!newName.trim()) return;
    setAddingName(newName.trim());
  };
  const onSaveSignature = (image: string) => {
    if (!addingName) return;
    onChange([...list, { name: addingName, image }]);
    setAddingName(null);
    setNewName('');
  };
  const remove = (i: number) => {
    onChange(list.filter((_, idx) => idx !== i));
  };

  return (
    <div className="space-y-2 border rounded-md p-3 bg-slate-50/50">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">
          {label} <span className="text-xs text-muted-foreground">({list.length}명)</span>
        </span>
        {!disabled && (
          <Button type="button" size="sm" variant="outline" onClick={startAdd}>
            <Plus className="w-3.5 h-3.5 mr-1" /> 서명 추가
          </Button>
        )}
      </div>

      {list.length === 0 ? (
        <p className="text-xs text-muted-foreground text-center py-4">서명이 없습니다.</p>
      ) : (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
          {list.map((p, i) => (
            <div key={i} className="relative group border rounded-md overflow-hidden bg-white">
              <button
                type="button"
                onClick={() => setPreview(p.image)}
                className="block w-full aspect-[3/2] bg-white hover:opacity-80"
                title="서명 확대"
              >
                <img src={p.image} alt={p.name} className="w-full h-full object-contain p-1" />
              </button>
              <div className="px-2 py-1 bg-slate-100 text-xs text-center truncate">{p.name}</div>
              {!disabled && (
                <button
                  type="button"
                  onClick={() => remove(i)}
                  className="absolute top-1 right-1 w-6 h-6 bg-black/60 hover:bg-black/80 text-white rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity"
                  title="삭제"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 1단계: 이름 입력 */}
      <Dialog open={addingName === ''} onOpenChange={(o) => !o && setAddingName(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>참여자 이름 입력</DialogTitle>
          </DialogHeader>
          <Input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') confirmName(); }}
            placeholder="참여자 이름"
          />
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setAddingName(null)}>취소</Button>
            <Button onClick={confirmName} disabled={!newName.trim()}>다음 (서명)</Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* 2단계: 서명 캔버스 */}
      {addingName && addingName !== '' && (
        <SignatureDialog
          isOpen={!!addingName}
          onClose={() => setAddingName(null)}
          onSave={onSaveSignature}
          userName={addingName}
        />
      )}

      {/* 썸네일 확대 보기 */}
      <Dialog open={!!preview} onOpenChange={(o) => !o && setPreview(null)}>
        <DialogContent className="max-w-xl">
          {preview && <img src={preview} alt="서명 확대" className="w-full" />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
