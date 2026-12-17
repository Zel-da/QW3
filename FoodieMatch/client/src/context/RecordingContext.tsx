import React, { createContext, useContext, useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { useLocation } from 'wouter';
import type { AudioRecordingData } from '@/components/InlineAudioPanel';
import { toast } from '@/hooks/use-toast';

// 임시 저장용 키 (TBM이 없을 때)
const PENDING_RECORDING_KEY = 'pending_tbm_recording';

// IndexedDB 설정
const DB_NAME = 'TBMRecordingDB';
const DB_VERSION = 1;
const STORE_NAME = 'pausedRecordings';
const PAUSED_STATE_KEY = 'paused_recording_state';

// ============ IndexedDB Helper Functions ============

interface PausedRecordingData {
  id: string;
  blob: Blob;
  duration: number;
  teamId: number;
  teamName: string;
  date: string;
  pausedAt: string;
  mimeType: string;
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
  });
}

async function savePausedRecordingToDB(data: PausedRecordingData): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, 'readwrite');
    const store = transaction.objectStore(STORE_NAME);
    const request = store.put(data);

    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      // localStorage에 상태 정보 저장 (메타데이터만)
      const stateInfo = {
        id: data.id,
        duration: data.duration,
        teamId: data.teamId,
        teamName: data.teamName,
        date: data.date,
        pausedAt: data.pausedAt,
        mimeType: data.mimeType,
      };
      localStorage.setItem(PAUSED_STATE_KEY, JSON.stringify(stateInfo));
      resolve();
    };

    transaction.oncomplete = () => db.close();
  });
}

async function loadPausedRecordingFromDB(id: string): Promise<PausedRecordingData | null> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readonly');
      const store = transaction.objectStore(STORE_NAME);
      const request = store.get(id);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result || null);

      transaction.oncomplete = () => db.close();
    });
  } catch (error) {
    console.error('Failed to load paused recording from DB:', error);
    return null;
  }
}

async function deletePausedRecordingFromDB(id: string): Promise<void> {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, 'readwrite');
      const store = transaction.objectStore(STORE_NAME);
      const request = store.delete(id);

      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        localStorage.removeItem(PAUSED_STATE_KEY);
        resolve();
      };

      transaction.oncomplete = () => db.close();
    });
  } catch (error) {
    console.error('Failed to delete paused recording from DB:', error);
  }
}

function getPausedStateFromLocalStorage(): Omit<PausedRecordingData, 'blob'> | null {
  try {
    const data = localStorage.getItem(PAUSED_STATE_KEY);
    if (data) {
      return JSON.parse(data);
    }
  } catch (error) {
    console.error('Failed to parse paused state:', error);
  }
  return null;
}

// ============ Types ============

interface RecordingStartInfo {
  teamId: number;
  teamName: string;
  date: string;
}

type RecordingStatus = 'idle' | 'recording' | 'paused' | 'saving' | 'success' | 'error';

interface RecordingState {
  status: RecordingStatus;
  startedFrom: RecordingStartInfo | null;
  duration: number;
  saveError: string | null;
  // 일시정지 상태 정보
  pausedInfo: {
    id: string;
    duration: number;
    teamId: number;
    teamName: string;
    date: string;
    pausedAt: string;
  } | null;
}

// 마지막으로 저장된 녹음 정보 (TBMChecklist에서 감지용)
interface LastSavedRecording {
  teamId: number;
  date: string;
  recording: AudioRecordingData;
  savedAt: number;
}

interface RecordingContextValue {
  state: RecordingState;
  startRecording: (teamId: number, teamName: string, date: string) => Promise<boolean>;
  pauseRecording: () => Promise<void>;
  resumeRecording: () => Promise<boolean>;
  saveRecording: () => Promise<AudioRecordingData | null>;
  discardRecording: () => Promise<void>;
  setCurrentTbmInfo: (info: { teamId: number; teamName: string; date: string } | null) => void;
  currentTbmInfo: { teamId: number; teamName: string; date: string } | null;
  canStartRecording: boolean;
  lastSavedRecording: LastSavedRecording | null;
  clearLastSavedRecording: () => void;
  // Legacy compatibility
  stopRecording: () => Promise<AudioRecordingData | null>;
  cancelRecording: () => void;
  // 예기치 않은 종료 다이얼로그
  unexpectedStopDialog: { open: boolean; savedDuration: number; reason: string };
  dismissUnexpectedStopDialog: () => void;
  resumeAfterUnexpectedStop: () => Promise<boolean>;
  // 업로드 진행률 (null=업로드 안 함, 0-100)
  uploadProgress: number | null;
}

const RecordingContext = createContext<RecordingContextValue | null>(null);

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || isNaN(seconds) || seconds < 0) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function RecordingProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<RecordingState>({
    status: 'idle',
    startedFrom: null,
    duration: 0,
    saveError: null,
    pausedInfo: null,
  });

  // TBM 페이지에서 현재 선택된 팀 정보
  const [currentTbmInfo, setCurrentTbmInfo] = useState<{ teamId: number; teamName: string; date: string } | null>(null);

  // 예기치 않은 녹음 종료 다이얼로그 (다른 앱이 마이크 잡음·OS 리소스 회수 등)
  const [unexpectedStopDialog, setUnexpectedStopDialog] = useState<{
    open: boolean;
    savedDuration: number;
    reason: string;
  }>({ open: false, savedDuration: 0, reason: '' });

  // 라우트 변경 시 chunks flush (녹음 유지되지만 안전 위해 즉시 저장 확보)
  const [location] = useLocation();
  const prevLocationRef = useRef(location);
  useEffect(() => {
    if (prevLocationRef.current !== location) {
      prevLocationRef.current = location;
      // 녹음 중이면 chunks flush → 이후 어떤 상황(예: 실수 새로고침·페이지 재렌더)에도 최신 데이터 확보
      const mr = mediaRecorderRef.current;
      if (mr && mr.state === 'recording') {
        try {
          mr.requestData();
          console.log(`[Recording] 라우트 변경 chunks flush: ${location}`);
        } catch (e) {
          console.warn('[Recording] requestData 실패:', e);
        }
      }
    }
  }, [location]);

  // 서버 업로드 진행 상태 (0-100). saving 상태에서 사용자에게 프로그레스 표시용
  // null: 업로드 안 함, 0-99: 진행 중, 100: 서버 응답 대기 중
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);

  // duration을 별도 useState로 분리 — Timer 매초 리렌더가 sessionState(status/pausedInfo 등)와
  // 독립적으로 발생하도록. 모바일에서 큰 컴포넌트 트리 리렌더 defer로 timer가 멈춰 보이는 문제 방지.
  const [tickDuration, setTickDuration] = useState<number>(0);

  // 마지막으로 저장된 녹음 정보 (TBMChecklist에서 감지용)
  const [lastSavedRecording, setLastSavedRecording] = useState<LastSavedRecording | null>(null);

  const clearLastSavedRecording = useCallback(() => {
    setLastSavedRecording(null);
  }, []);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<NodeJS.Timeout | null>(null);
  const durationRef = useRef<number>(0);
  const mimeTypeRef = useRef<string>('audio/webm');
  const saveStatusTimerRef = useRef<NodeJS.Timeout | null>(null);
  const autoPausedRef = useRef<boolean>(false);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  // 의도적 정지(사용자 액션) 시 true로 설정 → track.onended 오탐 방지
  // 일부 Android 브라우저는 track.stop() 호출 시에도 'ended' 이벤트를 fire함
  const intentionalStopRef = useRef<boolean>(false);

  // 녹음 시작 가능 여부 체크
  const canStartRecording = state.status === 'idle' && currentTbmInfo !== null;

  // 앱 시작 시 일시정지된 녹음 확인
  useEffect(() => {
    const checkPausedRecording = async () => {
      const pausedState = getPausedStateFromLocalStorage();
      if (pausedState) {
        // IndexedDB에서 실제 blob 존재 확인
        const data = await loadPausedRecordingFromDB(pausedState.id);
        if (data) {
          setState({
            status: 'paused',
            startedFrom: {
              teamId: pausedState.teamId,
              teamName: pausedState.teamName,
              date: pausedState.date,
            },
            duration: pausedState.duration,
            saveError: null,
            pausedInfo: {
              id: pausedState.id,
              duration: pausedState.duration,
              teamId: pausedState.teamId,
              teamName: pausedState.teamName,
              date: pausedState.date,
              pausedAt: pausedState.pausedAt,
            },
          });
          durationRef.current = pausedState.duration;
          console.log('[Recording] 일시정지된 녹음 복원:', pausedState);
        } else {
          // DB에 없으면 localStorage도 정리
          localStorage.removeItem(PAUSED_STATE_KEY);
        }
      }
    };

    checkPausedRecording();
  }, []);

  // 페이지 이동/새로고침 시 경고
  // recording: 새로고침 시 메모리상의 녹음 데이터가 즉시 소실됨 (MediaRecorder는 브라우저 컨텍스트와 함께 사라짐)
  // saving: 서버 업로드 진행 중이라 끊으면 저장 실패
  // paused: IndexedDB에 백업은 있지만 사용자가 저장 안 한 상태
  // 참고: 현대 브라우저는 returnValue 메시지를 무시하고 자체 다이얼로그를 띄우지만,
  //       핸들러가 등록되어 있어야 다이얼로그 자체가 뜸. 메시지는 호환성 위해 유지.
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      // 녹음 중이면 chunks를 즉시 flush + IndexedDB에 best-effort 저장
      // (동기 API가 아니라 완료 보장 안 되지만 대부분 브라우저에서 수 백ms 여유 있음)
      if (state.status === 'recording') {
        try {
          const mr = mediaRecorderRef.current;
          if (mr && mr.state === 'recording') {
            // 아직 flush 안 된 chunks를 ondataavailable로 즉시 push
            mr.requestData();
          }
          // audioChunksRef의 지금까지 chunks를 blob으로 만들어 IndexedDB 저장 시도
          // (Promise가 완료 못할 수도 있지만 IndexedDB는 트랜잭션 시작만 하면 브라우저가 대부분 완료 보장)
          const startInfo = state.startedFrom;
          if (startInfo && audioChunksRef.current.length > 0) {
            const blob = new Blob(audioChunksRef.current, { type: mimeTypeRef.current });
            const pausedId = `paused_emergency_${Date.now()}`;
            savePausedRecordingToDB({
              id: pausedId,
              blob,
              duration: durationRef.current,
              teamId: startInfo.teamId,
              teamName: startInfo.teamName,
              date: startInfo.date,
              pausedAt: new Date().toISOString(),
              mimeType: mimeTypeRef.current,
            }).catch(() => {}); // 실패해도 무시 (unload 진행)
            console.log(`[Recording] beforeunload emergency save: ${audioChunksRef.current.length} chunks, ${durationRef.current}s`);
          }
        } catch { /* unload 흐름 방해 안 함 */ }
        e.preventDefault();
        e.returnValue = '⚠️ 녹음이 진행 중입니다. 지금까지 녹음된 내용을 자동 저장 시도하지만, 손실 위험이 있습니다.';
        return e.returnValue;
      }
      if (state.status === 'saving') {
        e.preventDefault();
        e.returnValue = '⚠️ 녹음을 서버에 저장 중입니다. 지금 나가면 업로드가 실패합니다.';
        return e.returnValue;
      }
      if (state.status === 'paused') {
        e.preventDefault();
        e.returnValue = '저장되지 않은 녹음(일시정지)이 있습니다. 저장 버튼을 눌러 서버에 저장하세요.';
        return e.returnValue;
      }
    };

    // pagehide/freeze — 태블릿 앱 백그라운드·프로세스 종료 등 beforeunload가 안 뜨는 케이스 커버
    // (특히 모바일 Safari/Chrome은 beforeunload를 신뢰할 수 없음, pagehide가 더 확실함)
    const handlePageHide = () => {
      if (state.status !== 'recording') return;
      try {
        const mr = mediaRecorderRef.current;
        if (mr && mr.state === 'recording') mr.requestData();
        const startInfo = state.startedFrom;
        if (startInfo && audioChunksRef.current.length > 0) {
          const blob = new Blob(audioChunksRef.current, { type: mimeTypeRef.current });
          const pausedId = `paused_emergency_${Date.now()}`;
          savePausedRecordingToDB({
            id: pausedId,
            blob,
            duration: durationRef.current,
            teamId: startInfo.teamId,
            teamName: startInfo.teamName,
            date: startInfo.date,
            pausedAt: new Date().toISOString(),
            mimeType: mimeTypeRef.current,
          }).catch(() => {});
          console.log(`[Recording] pagehide/freeze emergency save: ${audioChunksRef.current.length} chunks, ${durationRef.current}s`);
        }
      } catch { /* 종료 흐름 방해 안 함 */ }
    };

    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('freeze', handlePageHide as any); // Chrome Freeze API
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('freeze', handlePageHide as any);
    };
  }, [state.status, state.startedFrom]);

  // 녹음 중 화면 꺼짐 방지 (Wake Lock API)
  useEffect(() => {
    const requestWakeLock = async () => {
      if (!('wakeLock' in navigator)) return;
      try {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
      } catch (e) {
        console.log('[Recording] Wake Lock 요청 실패:', e);
      }
    };

    const releaseWakeLock = async () => {
      if (wakeLockRef.current) {
        try {
          await wakeLockRef.current.release();
        } catch (e) {
          // ignore
        }
        wakeLockRef.current = null;
      }
    };

    if (state.status === 'recording') {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }

    return () => { releaseWakeLock(); };
  }, [state.status]);

  // 컴포넌트 언마운트 시 정리
  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      if (saveStatusTimerRef.current) {
        clearTimeout(saveStatusTimerRef.current);
      }
      // 녹음 중이면 자동 일시정지 (blob 저장)
      if (mediaRecorderRef.current?.state === 'recording') {
        mediaRecorderRef.current.stop();
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach(track => track.stop());
      }
    };
  }, []);

  // 녹음 시작
  const startRecording = useCallback(async (teamId: number, teamName: string, date: string): Promise<boolean> => {
    try {
      // 이전 일시정지 녹음이 있으면 먼저 정리
      if (state.pausedInfo) {
        await deletePausedRecordingFromDB(state.pausedInfo.id);
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const mimeType = MediaRecorder.isTypeSupported('audio/webm')
        ? 'audio/webm'
        : MediaRecorder.isTypeSupported('audio/mp4')
        ? 'audio/mp4'
        : 'audio/ogg';

      mimeTypeRef.current = mimeType;

      const mediaRecorder = new MediaRecorder(stream, {
        mimeType,
        audioBitsPerSecond: 64000, // 64kbps (음성 녹음 충분, 30분 ≈ 14MB)
      });
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];
      durationRef.current = 0;
      setTickDuration(0); // 새 녹음 시작 시 tick 리셋

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      // ⚠️ 예기치 않은 stream/recorder 종료 감지
      // 다른 앱이 마이크 잡거나 OS 리소스 회수·백그라운드 정지 등으로 stream 종료됨
      // → 이때까지의 chunks를 즉시 IndexedDB 저장, state='paused' 전환, 다이얼로그 open
      // → 사용자는 "이어서 녹음" 버튼으로 재개하거나 나중에 저장 가능
      // intentionalStopRef=true면 사용자 액션(정지·저장·삭제)이라 skip
      intentionalStopRef.current = false;
      const unexpectedStopHandledRef = { current: false }; // 중복 실행 방지
      const handleUnexpectedStop = async (reason: string) => {
        if (intentionalStopRef.current) return;
        if (unexpectedStopHandledRef.current) return; // 이미 처리됨
        unexpectedStopHandledRef.current = true;

        console.error(`[Recording] 예기치 않은 종료: ${reason}`);
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }

        const finalDuration = durationRef.current;
        const mimeType = mimeTypeRef.current;
        const startInfo = state.startedFrom || currentTbmInfo;

        // 지금까지 chunks로 blob 생성 → IndexedDB에 안전 저장
        try {
          const blob = new Blob(audioChunksRef.current, { type: mimeType });
          console.log(`[Recording] 예기치 않은 종료 — chunks ${audioChunksRef.current.length}개, ${blob.size} bytes, ${finalDuration}초 저장 시도`);

          if (startInfo && blob.size > 0) {
            const pausedId = `paused_${Date.now()}`;
            await savePausedRecordingToDB({
              id: pausedId,
              blob,
              duration: finalDuration,
              teamId: startInfo.teamId,
              teamName: startInfo.teamName,
              date: startInfo.date,
              pausedAt: new Date().toISOString(),
              mimeType,
            });

            // stream 정리
            if (streamRef.current) {
              streamRef.current.getTracks().forEach(t => { try { t.stop(); } catch {} });
              streamRef.current = null;
            }

            setState({
              status: 'paused',
              startedFrom: startInfo,
              duration: finalDuration,
              saveError: null,
              pausedInfo: {
                id: pausedId,
                duration: finalDuration,
                teamId: startInfo.teamId,
                teamName: startInfo.teamName,
                date: startInfo.date,
                pausedAt: new Date().toISOString(),
              },
            });

            // 다이얼로그 open — 사용자에게 재개/저장 선택 유도
            setUnexpectedStopDialog({ open: true, savedDuration: finalDuration, reason });
            console.log(`[Recording] 자동 저장 완료 (${finalDuration}초) — 다이얼로그 표시`);
          } else {
            // chunks 없음 or startInfo 없음 → 저장 불가
            toast({
              title: '⚠️ 녹음이 중단되었습니다',
              description: '녹음된 데이터가 없어 저장할 수 없습니다. 다시 시작해주세요.',
              variant: 'destructive',
              duration: 10000,
            });
            setState(prev => ({ ...prev, status: 'idle' }));
          }
        } catch (e) {
          console.error('[Recording] 예기치 않은 종료 후 자동 저장 실패:', e);
          toast({
            title: '⚠️ 녹음이 중단되었습니다',
            description: '자동 저장 중 오류. 지금까지 녹음된 내용이 유실될 수 있습니다.',
            variant: 'destructive',
            duration: 15000,
          });
        }
      };
      stream.getAudioTracks().forEach(track => {
        track.addEventListener('ended', () => handleUnexpectedStop('MediaStreamTrack.ended'));
      });
      mediaRecorder.onerror = (event: Event) => {
        handleUnexpectedStop(`MediaRecorder.onerror: ${(event as any).error?.name || 'unknown'}`);
      };

      // 5초 간격으로 청크 수집 — 강제 종료 시에도 최대 5초 이내 오디오는 chunks에 보존됨
      // (이전 30초 → 5초 축소로 갤럭시 탭·iOS의 예기치 않은 종료 시 손실 최소화)
      mediaRecorder.start(5000);

      setState({
        status: 'recording',
        startedFrom: { teamId, teamName, date },
        duration: 0,
        saveError: null,
        pausedInfo: null,
      });

      // 타이머 시작 — setTimeout 재귀로 setInterval의 defer 이슈 회피
      // setTickDuration만 호출하여 sessionState(status/pausedInfo)와 독립적으로 리렌더
      const tick = () => {
        durationRef.current += 1;
        setTickDuration(durationRef.current);
        console.log(`[Recording Timer] tick: ${durationRef.current}s`);
        timerRef.current = setTimeout(tick, 1000);
      };
      timerRef.current = setTimeout(tick, 1000);

      return true;
    } catch (error) {
      console.error('녹음 시작 실패:', error);
      toast({ title: '마이크 접근 권한이 필요합니다.', variant: 'destructive' });
      return false;
    }
  }, [state.pausedInfo]);

  // 일시정지 (저장하지 않고 멈춤)
  const pauseRecording = useCallback(async (): Promise<void> => {
    return new Promise((resolve) => {
      const mr = mediaRecorderRef.current;
      const reactState = state.status;
      const mrState = mr?.state ?? 'null';
      const wasAuto = autoPausedRef.current;

      // 의도적 정지 플래그 — track.stop()이 'ended' 이벤트 fire해도 오탐 안 뜨도록
      intentionalStopRef.current = true;

      // 진단 로그 (개발자가 콘솔에서 확인)
      console.log('[Recording] pauseRecording 시도:', {
        reactState, mrState, hasMR: !!mr, autoPaused: wasAuto,
      });

      // [CODE: NO_RECORDER] MediaRecorder 인스턴스 자체가 없음
      // → 페이지 재마운트, Strict Mode 더블 마운트, 또는 비정상 종료
      if (!mr) {
        toast({
          title: '녹음기를 찾을 수 없음',
          description: '녹음을 다시 시작해주세요. (CODE: NO_RECORDER)',
          variant: 'destructive',
        });
        console.error('[Recording] NO_RECORDER — mediaRecorderRef.current is null');
        resolve();
        return;
      }

      // [CODE: INACTIVE] 이미 stop된 상태
      // → iOS/Android 백그라운드 자동 종료, OS 마이크 권한 회수, 메모리 압박
      // chunks에 데이터 있으면 IndexedDB에 저장 시도 → paused 상태로 전환 (재개·저장 가능)
      if (mr.state === 'inactive') {
        console.warn('[Recording] INACTIVE 상태에서 pause 시도 — chunks 확인');
        if (audioChunksRef.current.length > 0 && state.startedFrom) {
          console.log(`[Recording] INACTIVE 복구 — chunks ${audioChunksRef.current.length}개, ${durationRef.current}초 저장`);

          if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
          }

          try {
            const mimeType = mimeTypeRef.current;
            const blob = new Blob(audioChunksRef.current, { type: mimeType });
            const pausedId = `paused_${Date.now()}`;
            const startInfo = state.startedFrom;
            const finalDuration = durationRef.current;

            savePausedRecordingToDB({
              id: pausedId,
              blob,
              duration: finalDuration,
              teamId: startInfo.teamId,
              teamName: startInfo.teamName,
              date: startInfo.date,
              pausedAt: new Date().toISOString(),
              mimeType,
            }).then(() => {
              if (streamRef.current) {
                streamRef.current.getTracks().forEach(t => { try { t.stop(); } catch {} });
                streamRef.current = null;
              }
              setState({
                status: 'paused',
                startedFrom: startInfo,
                duration: finalDuration,
                saveError: null,
                pausedInfo: {
                  id: pausedId,
                  duration: finalDuration,
                  teamId: startInfo.teamId,
                  teamName: startInfo.teamName,
                  date: startInfo.date,
                  pausedAt: new Date().toISOString(),
                },
              });
              console.log('[Recording] INACTIVE 상태 chunks 안전 저장 완료');
              resolve();
            }).catch(err => {
              console.error('[Recording] INACTIVE chunks 저장 실패:', err);
              toast({
                title: '녹음 저장 실패',
                description: '녹음 데이터를 저장할 수 없습니다. (CODE: INACTIVE_SAVE_FAILED)',
                variant: 'destructive',
              });
              resolve();
            });
            return;
          } catch (e) {
            console.error('[Recording] INACTIVE chunks 처리 실패:', e);
          }
        }
        toast({
          title: '녹음이 이미 종료됨',
          description: '백그라운드에서 자동 종료되었을 수 있습니다. 다시 시작해주세요. (CODE: INACTIVE)',
          variant: 'destructive',
        });
        console.error('[Recording] INACTIVE — chunks 없음, 복구 불가');
        resolve();
        return;
      }

      // [CODE: ALREADY_PAUSED] 이미 일시정지 상태
      // → visibilitychange auto-pause 직후 사용자 클릭 (race condition)
      if (mr.state === 'paused' || reactState === 'paused') {
        if (wasAuto) {
          toast({
            title: '화면 이탈로 자동 일시정지됨',
            description: '화면을 다시 켜면 자동 재개됩니다. (CODE: AUTO_PAUSED)',
          });
        } else {
          toast({
            title: '이미 일시정지 상태',
            description: '저장 또는 재개 버튼을 눌러주세요. (CODE: ALREADY_PAUSED)',
          });
        }
        console.warn('[Recording] ALREADY_PAUSED — 이미 paused 상태 (auto:', wasAuto, ')');
        resolve();
        return;
      }

      // [CODE: STATE_*] 예상 못한 상태 (recording이 아님)
      if (mr.state !== 'recording') {
        toast({
          title: '일시정지할 수 없는 상태',
          description: `현재 상태: ${mr.state}. 잠시 후 다시 시도해주세요. (CODE: STATE_${mr.state.toUpperCase()})`,
          variant: 'destructive',
        });
        console.error('[Recording] 예상 못한 MediaRecorder state:', mr.state);
        resolve();
        return;
      }

      const startInfo = state.startedFrom;
      const finalDuration = durationRef.current;

      // 타이머 정지
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      // [CODE: STOP_TIMEOUT] stop() 호출 후 onstop이 안 옴 — 모바일 브라우저에서 종종 발생
      // 3초 timeout 후 chunks가 있으면 강제로 저장 → 사용자 경험 유지 (기존 5초 → 3초 단축)
      const stopTimeoutId = setTimeout(() => {
        console.error('[Recording] STOP_TIMEOUT — stop() 호출 후 onstop 3초 내 미발생. 강제 저장 시도');
        if (audioChunksRef.current.length > 0 && startInfo) {
          const blob = new Blob(audioChunksRef.current, { type: mimeTypeRef.current });
          const pausedId = `paused_${Date.now()}`;
          savePausedRecordingToDB({
            id: pausedId,
            blob,
            duration: finalDuration,
            teamId: startInfo.teamId,
            teamName: startInfo.teamName,
            date: startInfo.date,
            pausedAt: new Date().toISOString(),
            mimeType: mimeTypeRef.current,
          }).then(() => {
            if (streamRef.current) {
              streamRef.current.getTracks().forEach(t => { try { t.stop(); } catch {} });
              streamRef.current = null;
            }
            setState({
              status: 'paused',
              startedFrom: startInfo,
              duration: finalDuration,
              saveError: null,
              pausedInfo: {
                id: pausedId,
                duration: finalDuration,
                teamId: startInfo.teamId,
                teamName: startInfo.teamName,
                date: startInfo.date,
                pausedAt: new Date().toISOString(),
              },
            });
            toast({
              title: '녹음이 일시정지되었습니다',
              description: '이어서 녹음하거나 TBM에 저장하세요.',
            });
          }).catch(err => {
            console.error('[Recording] STOP_TIMEOUT 강제 저장 실패:', err);
            toast({
              title: '녹음 정지 응답 지연',
              description: '녹음이 저장되지 않았을 수 있습니다. 페이지를 새로고침 하지 마세요.',
              variant: 'destructive',
            });
          });
        } else {
          toast({
            title: '녹음 정지 응답 없음',
            description: '녹음된 데이터가 없거나 마이크 접근에 문제가 있습니다. 다시 시작해주세요. (CODE: STOP_TIMEOUT)',
            variant: 'destructive',
          });
        }
        resolve();
      }, 3000);

      mr.onstop = async () => {
        clearTimeout(stopTimeoutId);
        const mimeType = mimeTypeRef.current;
        console.log(`[Recording] 녹음 종료 — 청크 ${audioChunksRef.current.length}개, 총 ${audioChunksRef.current.reduce((a, b) => a + b.size, 0)} bytes`);
        const blob = new Blob(audioChunksRef.current, { type: mimeType });
        console.log(`[Recording] Blob 생성 완료 — ${(blob.size / 1024 / 1024).toFixed(1)} MB`);

        // 스트림 정리
        if (streamRef.current) {
          streamRef.current.getTracks().forEach(track => track.stop());
          streamRef.current = null;
        }

        // Blob이 비정상적으로 작으면 경고 (녹음 실패 가능성)
        if (blob.size < 1000 && finalDuration > 10) {
          console.error('[Recording] 비정상 Blob — 크기가 너무 작음:', blob.size);
          toast({
            title: '녹음 오류',
            description: '녹음 데이터가 비정상입니다. 다시 녹음해주세요.',
            variant: 'destructive',
          });
        }

        // IndexedDB에 저장 시도
        const pausedId = `paused_${Date.now()}`;
        if (startInfo) {
          try {
            await savePausedRecordingToDB({
              id: pausedId,
              blob,
              duration: finalDuration,
              teamId: startInfo.teamId,
              teamName: startInfo.teamName,
              date: startInfo.date,
              pausedAt: new Date().toISOString(),
              mimeType,
            });

            setState({
              status: 'paused',
              startedFrom: startInfo,
              duration: finalDuration,
              saveError: null,
              pausedInfo: {
                id: pausedId,
                duration: finalDuration,
                teamId: startInfo.teamId,
                teamName: startInfo.teamName,
                date: startInfo.date,
                pausedAt: new Date().toISOString(),
              },
            });

            console.log('[Recording] 녹음 일시정지됨:', { pausedId, duration: finalDuration });
          } catch (error) {
            console.error('녹음 일시정지 IndexedDB 저장 실패:', error);

            // IndexedDB 저장 실패 시에도 메모리에 blob 유지하고 paused 상태로 전환
            // audioChunksRef에 blob이 남아있으므로 저장 버튼으로 재시도 가능
            toast({
              title: '녹음 임시저장 실패',
              description: '브라우저 저장소에 문제가 있습니다. 저장 버튼을 눌러 서버에 저장하세요.',
              variant: 'destructive',
            });

            // 메모리 기반 임시 상태 저장 (IndexedDB 없이)
            setState({
              status: 'paused',
              startedFrom: startInfo,
              duration: finalDuration,
              saveError: 'IndexedDB 저장 실패 - 서버에 직접 저장하세요',
              pausedInfo: {
                id: pausedId,
                duration: finalDuration,
                teamId: startInfo.teamId,
                teamName: startInfo.teamName,
                date: startInfo.date,
                pausedAt: new Date().toISOString(),
              },
            });
          }
        }

        resolve();
      };

      mr.stop();
    });
  }, [state.startedFrom, state.status, toast]);

  // 재개 (새 녹음 세션 시작 후 기존 녹음과 병합)
  const resumeRecording = useCallback(async (): Promise<boolean> => {
    if (!state.pausedInfo || state.status !== 'paused') {
      return false;
    }

    try {
      // 기존 일시정지된 녹음 로드
      const pausedData = await loadPausedRecordingFromDB(state.pausedInfo.id);
      if (!pausedData) {
        console.error('일시정지된 녹음을 찾을 수 없습니다.');
        return false;
      }

      // 마이크 스트림 다시 얻기
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const mimeType = pausedData.mimeType || mimeTypeRef.current;
      mimeTypeRef.current = mimeType;

      const mediaRecorder = new MediaRecorder(stream, { mimeType });
      mediaRecorderRef.current = mediaRecorder;

      // 기존 chunks를 base로 시작
      audioChunksRef.current = [pausedData.blob];
      durationRef.current = pausedData.duration;

      mediaRecorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      // 재개 시에도 stream/recorder 예기치 않은 종료 감지 (startRecording과 동일 패턴)
      // chunks 자동 저장 → state=paused → 다이얼로그 open
      intentionalStopRef.current = false;
      const unexpectedStopResumeHandledRef = { current: false };
      const handleUnexpectedStopResume = async (reason: string) => {
        if (intentionalStopRef.current) return;
        if (unexpectedStopResumeHandledRef.current) return;
        unexpectedStopResumeHandledRef.current = true;

        console.error(`[Recording] 재개 후 예기치 않은 종료: ${reason}`);
        if (timerRef.current) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }

        const finalDuration = durationRef.current;
        const mimeType = mimeTypeRef.current;
        const startInfo = state.startedFrom || currentTbmInfo;

        try {
          const blob = new Blob(audioChunksRef.current, { type: mimeType });
          console.log(`[Recording] 재개 후 예기치 않은 종료 — chunks ${audioChunksRef.current.length}개, ${blob.size} bytes 저장 시도`);

          if (startInfo && blob.size > 0) {
            const pausedId = `paused_${Date.now()}`;
            await savePausedRecordingToDB({
              id: pausedId,
              blob,
              duration: finalDuration,
              teamId: startInfo.teamId,
              teamName: startInfo.teamName,
              date: startInfo.date,
              pausedAt: new Date().toISOString(),
              mimeType,
            });

            if (streamRef.current) {
              streamRef.current.getTracks().forEach(t => { try { t.stop(); } catch {} });
              streamRef.current = null;
            }

            setState({
              status: 'paused',
              startedFrom: startInfo,
              duration: finalDuration,
              saveError: null,
              pausedInfo: {
                id: pausedId,
                duration: finalDuration,
                teamId: startInfo.teamId,
                teamName: startInfo.teamName,
                date: startInfo.date,
                pausedAt: new Date().toISOString(),
              },
            });
            setUnexpectedStopDialog({ open: true, savedDuration: finalDuration, reason });
          } else {
            toast({
              title: '⚠️ 녹음이 중단되었습니다',
              description: '녹음된 데이터가 없어 저장할 수 없습니다.',
              variant: 'destructive',
              duration: 10000,
            });
            setState(prev => ({ ...prev, status: 'idle' }));
          }
        } catch (e) {
          console.error('[Recording] 재개 후 예기치 않은 종료 자동 저장 실패:', e);
          toast({
            title: '⚠️ 녹음이 중단되었습니다',
            description: '자동 저장 실패. 데이터 유실 가능.',
            variant: 'destructive',
            duration: 15000,
          });
        }
      };
      stream.getAudioTracks().forEach(track => {
        track.addEventListener('ended', () => handleUnexpectedStopResume('MediaStreamTrack.ended'));
      });
      mediaRecorder.onerror = (event: Event) => {
        handleUnexpectedStopResume(`MediaRecorder.onerror: ${(event as any).error?.name || 'unknown'}`);
      };

      // 5초 간격으로 청크 수집 (재개 시에도 동일)
      mediaRecorder.start(5000);

      setState(prev => ({
        ...prev,
        status: 'recording',
        duration: pausedData.duration,
      }));
      setTickDuration(pausedData.duration); // tick도 초기값 반영

      // 타이머 재시작 (이전 duration에서 계속) — setTimeout 재귀로 defer 회피
      const tick = () => {
        durationRef.current += 1;
        setTickDuration(durationRef.current);
        console.log(`[Recording Timer] resume tick: ${durationRef.current}s`);
        timerRef.current = setTimeout(tick, 1000);
      };
      timerRef.current = setTimeout(tick, 1000);

      // IndexedDB에서 삭제 (이제 메모리에 있음)
      await deletePausedRecordingFromDB(state.pausedInfo.id);

      console.log('[Recording] 녹음 재개됨, 이전 duration:', pausedData.duration);
      return true;
    } catch (error) {
      console.error('녹음 재개 실패:', error);
      toast({ title: '마이크 접근 권한이 필요합니다.', variant: 'destructive' });
      return false;
    }
  }, [state.pausedInfo, state.status]);

  // 화면 이탈 시 자동 일시정지 + 복귀 시 자동 재개 (백그라운드 무음 녹음 방지)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden && state.status === 'recording') {
        autoPausedRef.current = true;
        pauseRecording();
        toast({
          title: '녹음 일시정지',
          description: '화면 이탈로 녹음이 자동 일시정지되었습니다.',
        });
      } else if (!document.hidden && state.status === 'paused' && autoPausedRef.current) {
        autoPausedRef.current = false;
        resumeRecording().then((success) => {
          if (success) {
            toast({ title: '녹음 재개', description: '녹음이 자동으로 재개되었습니다.' });
          }
        });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [state.status, pauseRecording, resumeRecording]);

  // 저장 (일시정지 상태에서)
  const saveRecording = useCallback(async (): Promise<AudioRecordingData | null> => {
    // 녹음 중이면 먼저 일시정지
    if (state.status === 'recording') {
      await pauseRecording();
    }

    if (!state.pausedInfo) {
      console.error('저장할 녹음이 없습니다.');
      return null;
    }

    setState(prev => ({
      ...prev,
      status: 'saving',
      saveError: null,
    }));

    try {
      // IndexedDB에서 로드 시도, 실패 시 메모리에서 blob 사용
      let pausedData = await loadPausedRecordingFromDB(state.pausedInfo.id);

      // IndexedDB에서 못 찾으면 메모리에 있는 chunks로 blob 생성
      if (!pausedData && audioChunksRef.current.length > 0) {
        console.log('[Recording] IndexedDB에서 찾지 못함, 메모리에서 blob 생성');
        const mimeType = mimeTypeRef.current;
        const blob = new Blob(audioChunksRef.current, { type: mimeType });
        pausedData = {
          id: state.pausedInfo.id,
          blob,
          duration: state.pausedInfo.duration,
          teamId: state.pausedInfo.teamId,
          teamName: state.pausedInfo.teamName,
          date: state.pausedInfo.date,
          pausedAt: state.pausedInfo.pausedAt,
          mimeType,
        };
      }

      if (!pausedData) {
        throw new Error('녹음 데이터를 찾을 수 없습니다.');
      }

      // 파일 업로드 (XMLHttpRequest로 진행률 이벤트 사용 + 재시도 로직 포함)
      const fileName = `${pausedData.teamName}_녹음_${pausedData.date}.webm`;
      let uploadResult: { url: string } | null = null;
      let lastError: Error | null = null;

      setUploadProgress(0); // 업로드 시작

      // Promise 기반 XHR 업로드 (progress 이벤트 지원)
      const uploadWithProgress = (blob: Blob, name: string): Promise<{ url: string }> => {
        return new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          const formData = new FormData();
          formData.append('file', blob, name);

          xhr.upload.addEventListener('progress', (e) => {
            if (e.lengthComputable) {
              const percent = Math.round((e.loaded / e.total) * 100);
              setUploadProgress(Math.min(percent, 99)); // 100은 서버 응답 완료 시점
            }
          });

          xhr.addEventListener('load', () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              setUploadProgress(100);
              try {
                resolve(JSON.parse(xhr.responseText));
              } catch (e) {
                reject(new Error('응답 파싱 실패'));
              }
            } else {
              reject(new Error(`업로드 실패 (HTTP ${xhr.status})`));
            }
          });

          xhr.addEventListener('error', () => reject(new Error('네트워크 오류')));
          xhr.addEventListener('timeout', () => reject(new Error('업로드 타임아웃')));

          xhr.timeout = 300000; // 5분 타임아웃 (1시간 녹음 28MB 여유)
          xhr.open('POST', '/api/upload');
          xhr.withCredentials = true;
          xhr.send(formData);
        });
      };

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          setUploadProgress(0);
          uploadResult = await uploadWithProgress(pausedData.blob, fileName);
          break;
        } catch (fetchError) {
          lastError = fetchError instanceof Error ? fetchError : new Error('네트워크 오류');
          console.error(`[Recording] 업로드 시도 ${attempt + 1}/3 실패:`, fetchError);
        }

        // 마지막 시도가 아니면 1초 대기 후 재시도
        if (attempt < 2) {
          await new Promise(r => setTimeout(r, 1000));
        }
      }

      if (!uploadResult) {
        setUploadProgress(null);
        throw lastError || new Error('업로드 실패');
      }

      const result = uploadResult;

      const recordingData: AudioRecordingData = {
        url: result.url,
        name: fileName,
        duration: pausedData.duration,
        size: pausedData.blob.size,
        recordedAt: new Date().toISOString(),
      };

      // TBM에 저장
      await saveRecordingToTbm(pausedData.teamId, pausedData.date, recordingData);

      // IndexedDB 정리
      await deletePausedRecordingFromDB(state.pausedInfo.id);

      // 성공 상태
      setUploadProgress(null); // 업로드 진행 표시 초기화
      setState({
        status: 'success',
        startedFrom: null,
        duration: 0,
        saveError: null,
        pausedInfo: null,
      });

      // 5초 후 idle로 리셋
      if (saveStatusTimerRef.current) {
        clearTimeout(saveStatusTimerRef.current);
      }
      saveStatusTimerRef.current = setTimeout(() => {
        setState(prev => ({ ...prev, status: 'idle' }));
      }, 5000);

      console.log('[Recording] 녹음 저장 완료');
      return recordingData;
    } catch (error) {
      console.error('녹음 저장 실패:', error);
      const errorMessage = error instanceof Error ? error.message : '저장 중 오류가 발생했습니다.';

      setUploadProgress(null); // 업로드 진행 표시 초기화
      setState(prev => ({
        ...prev,
        status: 'error',
        saveError: errorMessage,
      }));

      return null;
    }
  }, [state.status, state.pausedInfo]);

  // 삭제 (일시정지된 녹음 버리기)
  const discardRecording = useCallback(async (): Promise<void> => {
    // 의도적 정지 플래그 (오탐 방지)
    intentionalStopRef.current = true;

    // 타이머 정지
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    // 녹음 중이면 중지
    if (mediaRecorderRef.current?.state === 'recording') {
      mediaRecorderRef.current.stop();
    }

    // 스트림 정리
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }

    // IndexedDB 정리
    if (state.pausedInfo) {
      await deletePausedRecordingFromDB(state.pausedInfo.id);
    }

    // 청크 초기화
    audioChunksRef.current = [];
    durationRef.current = 0;
    setTickDuration(0); // tick 리셋

    // 상태 초기화
    setState({
      status: 'idle',
      startedFrom: null,
      duration: 0,
      saveError: null,
      pausedInfo: null,
    });

    console.log('[Recording] 녹음 삭제됨');
  }, [state.pausedInfo]);

  // TBM에 녹음 저장하는 함수
  const saveRecordingToTbm = async (
    teamId: number,
    date: string,
    recordingData: AudioRecordingData
  ) => {
    const pendingKey = `${PENDING_RECORDING_KEY}_${teamId}_${date}`;
    const draftKey = `tbm_draft_${teamId}_${date}`;

    const updateDraftAudioRecording = (recording: AudioRecordingData) => {
      try {
        const draftData = localStorage.getItem(draftKey);
        if (draftData) {
          const parsed = JSON.parse(draftData);
          parsed.data.audioRecording = recording;
          parsed.timestamp = new Date().toISOString();
          localStorage.setItem(draftKey, JSON.stringify(parsed));
          console.log('[RecordingContext] tbm_draft 녹음 업데이트:', draftKey);
        }
      } catch (e) {
        console.error('Failed to update draft with new recording:', e);
      }
    };

    try {
      const checkResponse = await fetch(
        `/api/tbm/check-existing?teamId=${teamId}&date=${date}`,
        { credentials: 'include' }
      );
      const checkData = await checkResponse.json();

      if (checkData.exists && checkData.report) {
        const response = await fetch(`/api/tbm/${checkData.report.id}/audio`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
          },
          credentials: 'include',
          body: JSON.stringify({ audioRecording: recordingData }),
        });

        if (!response.ok) {
          throw new Error('녹음 저장 실패');
        }

        localStorage.removeItem(pendingKey);
        updateDraftAudioRecording(recordingData);

        setLastSavedRecording({
          teamId,
          date,
          recording: recordingData,
          savedAt: Date.now(),
        });
      } else {
        localStorage.setItem(pendingKey, JSON.stringify(recordingData));
        console.log('TBM이 없어 로컬에 임시 저장:', pendingKey);
        updateDraftAudioRecording(recordingData);

        setLastSavedRecording({
          teamId,
          date,
          recording: recordingData,
          savedAt: Date.now(),
        });
      }
    } catch (error) {
      console.error('TBM 녹음 저장 실패 (로컬 백업 시도):', error);
      try {
        localStorage.setItem(pendingKey, JSON.stringify(recordingData));
        updateDraftAudioRecording(recordingData);
        console.log('TBM 저장 실패했지만 로컬에 백업 완료:', pendingKey);
      } catch (localStorageError) {
        console.error('로컬 백업도 실패:', localStorageError);
        throw error;
      }
    }
  };

  // Legacy: stopRecording (pauseRecording + saveRecording)
  const stopRecording = useCallback(async (): Promise<AudioRecordingData | null> => {
    await pauseRecording();
    return saveRecording();
  }, [pauseRecording, saveRecording]);

  // Legacy: cancelRecording
  const cancelRecording = useCallback(() => {
    discardRecording();
  }, [discardRecording]);

  // 예기치 않은 종료 다이얼로그 — 닫기
  const dismissUnexpectedStopDialog = useCallback(() => {
    setUnexpectedStopDialog({ open: false, savedDuration: 0, reason: '' });
  }, []);

  // 예기치 않은 종료 후 사용자가 "이어서 녹음" 선택 → 기존 resumeRecording 재사용
  const resumeAfterUnexpectedStop = useCallback(async (): Promise<boolean> => {
    const success = await resumeRecording();
    if (success) {
      setUnexpectedStopDialog({ open: false, savedDuration: 0, reason: '' });
      toast({ title: '녹음 재개', description: '이어서 녹음합니다.' });
    } else {
      toast({
        title: '재개 실패',
        description: '녹음을 다시 시작해주세요. 지금까지 녹음된 내용은 정지 버튼으로 저장할 수 있습니다.',
        variant: 'destructive',
      });
    }
    return success;
  }, [resumeRecording, toast]);

  // Provider value는 useMemo로 안정화 — 매초 tickDuration이 바뀔 때 전체 하위 트리가
  // 리렌더되던 문제 방지. 녹음 중일 때만 duration이 매초 갱신됨.
  const effectiveDuration = state.status === 'recording' ? tickDuration : state.duration;
  const contextValue = React.useMemo(
    () => ({
      state: { ...state, duration: effectiveDuration },
      startRecording,
      pauseRecording,
      resumeRecording,
      saveRecording,
      discardRecording,
      setCurrentTbmInfo,
      currentTbmInfo,
      canStartRecording,
      lastSavedRecording,
      clearLastSavedRecording,
      // Legacy
      stopRecording,
      cancelRecording,
      // 예기치 않은 종료 다이얼로그
      unexpectedStopDialog,
      dismissUnexpectedStopDialog,
      resumeAfterUnexpectedStop,
      // 업로드 진행률
      uploadProgress,
    }),
    [
      state, effectiveDuration,
      startRecording, pauseRecording, resumeRecording, saveRecording, discardRecording,
      setCurrentTbmInfo, currentTbmInfo, canStartRecording, lastSavedRecording, clearLastSavedRecording,
      stopRecording, cancelRecording,
      unexpectedStopDialog, dismissUnexpectedStopDialog, resumeAfterUnexpectedStop,
      uploadProgress,
    ]
  );

  return (
    <RecordingContext.Provider value={contextValue}>
      {children}
    </RecordingContext.Provider>
  );
}

export function useRecording() {
  const context = useContext(RecordingContext);
  if (!context) {
    throw new Error('useRecording must be used within a RecordingProvider');
  }
  return context;
}

// 임시 저장된 녹음 확인 함수
export function getPendingRecording(teamId: number, date: string): AudioRecordingData | null {
  const pendingKey = `${PENDING_RECORDING_KEY}_${teamId}_${date}`;
  const data = localStorage.getItem(pendingKey);
  if (data) {
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }
  return null;
}

// 임시 저장된 녹음 삭제 함수
export function clearPendingRecording(teamId: number, date: string): void {
  const pendingKey = `${PENDING_RECORDING_KEY}_${teamId}_${date}`;
  localStorage.removeItem(pendingKey);
}

export { formatTime };
