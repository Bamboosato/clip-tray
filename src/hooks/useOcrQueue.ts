import { useCallback, useEffect, useRef, useState } from 'react';
import { db, resetStuckOcrStatuses, updateClipOcr } from '../db/database';
import { ocrEngine } from '../utils/ocrEngine';
import type { OcrLanguage } from '../types';

export interface ActiveOcrJob {
  clipId: string;
  progress: number;
  statusLabel: string;
}

interface QueuedOcrTask {
  clipId: string;
  silent: boolean;
  sourceBlob?: Blob;
  version: number;
}

interface UseOcrQueueOptions {
  language: OcrLanguage;
  onNotify: (message: string, type?: 'success' | 'info' | 'error') => void;
}

export function useOcrQueue({ language, onNotify }: UseOcrQueueOptions) {
  const queueRef = useRef<QueuedOcrTask[]>([]);
  const versionByClipRef = useRef<Map<string, number>>(new Map());
  const isProcessingRef = useRef(false);
  const activeClipIdRef = useRef<string | null>(null);
  const languageRef = useRef(language);
  const onNotifyRef = useRef(onNotify);
  const isMountedRef = useRef(true);

  const [activeJob, setActiveJob] = useState<ActiveOcrJob | null>(null);
  const [queuedCount, setQueuedCount] = useState(0);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    onNotifyRef.current = onNotify;
  }, [onNotify]);

  useEffect(() => {
    isMountedRef.current = true;
    void resetStuckOcrStatuses();

    return () => {
      isMountedRef.current = false;
      queueRef.current = [];
      versionByClipRef.current.clear();
      void ocrEngine.dispose();
    };
  }, []);

  const syncCounts = useCallback(() => {
    if (!isMountedRef.current) return;
    setQueuedCount(queueRef.current.length);
  }, []);

  const cleanupVersionIfIdle = useCallback((clipId: string) => {
    const stillQueued = queueRef.current.some((t) => t.clipId === clipId);
    if (!stillQueued && activeClipIdRef.current !== clipId) {
      versionByClipRef.current.delete(clipId);
    }
  }, []);

  const processNext = useCallback(async () => {
    if (isProcessingRef.current) return;
    isProcessingRef.current = true;

    try {
      while (isMountedRef.current && queueRef.current.length > 0) {
        const nextTask = queueRef.current.shift();
        syncCounts();
        if (!nextTask) continue;

        const { clipId, silent, version } = nextTask;
        const inputBlobSource = nextTask.sourceBlob;
        // 大きな元画像参照を即座に解放する
        nextTask.sourceBlob = undefined;

        const clip = await db.clips.get(clipId);
        if (!clip || (versionByClipRef.current.get(clipId) ?? 0) !== version) {
          cleanupVersionIfIdle(clipId);
          continue;
        }

        const inputBlob = inputBlobSource ?? clip.imageBlob;

        activeClipIdRef.current = clipId;
        if (isMountedRef.current) {
          setActiveJob({
            clipId,
            progress: 0,
            statusLabel: '文字抽出準備中',
          });
        }

        await updateClipOcr(clipId, {
          ocrStatus: 'processing',
          ocrError: undefined,
        });

        try {
          const result = await ocrEngine.recognize(
            inputBlob,
            languageRef.current,
            (prog) => {
              if (!isMountedRef.current) return;
              if ((versionByClipRef.current.get(clipId) ?? 0) !== version) return;
              setActiveJob({
                clipId,
                progress: prog.progress,
                statusLabel: prog.label,
              });
            }
          );

          const isCurrentVersion = (versionByClipRef.current.get(clipId) ?? 0) === version;
          // 処理完了時点で対象クリップが最新バージョンかつ未削除か確認
          if (isCurrentVersion) {
            const stillExists = await db.clips.get(clipId);
            if (stillExists && (versionByClipRef.current.get(clipId) ?? 0) === version) {
              await updateClipOcr(clipId, {
                ocrText: result.text,
                ocrStatus: 'done',
                ocrError: undefined,
              });
            }

            if (!silent && isMountedRef.current && stillExists) {
              if (result.text) {
                onNotifyRef.current('画像から文字を抽出しました', 'success');
              } else {
                onNotifyRef.current('画像から文字は検出されませんでした', 'info');
              }
            }
          }
        } catch (err) {
          const isCurrentVersion = (versionByClipRef.current.get(clipId) ?? 0) === version;
          if (isCurrentVersion) {
            const message =
              err instanceof Error ? err.message : 'OCR処理中にエラーが発生しました';
            const stillExists = await db.clips.get(clipId);
            if (stillExists && (versionByClipRef.current.get(clipId) ?? 0) === version) {
              await updateClipOcr(clipId, {
                ocrStatus: 'error',
                ocrError: message,
              });
            }
            if (!silent && isMountedRef.current && stillExists) {
              onNotifyRef.current(`文字抽出に失敗しました: ${message}`, 'error');
            }
          }
        } finally {
          activeClipIdRef.current = null;
          cleanupVersionIfIdle(clipId);
          if (isMountedRef.current) {
            setActiveJob(null);
          }
        }
      }
    } finally {
      isProcessingRef.current = false;
      activeClipIdRef.current = null;
      if (isMountedRef.current) {
        setActiveJob(null);
        syncCounts();
      }
    }
  }, [cleanupVersionIfIdle, syncCounts]);

  const enqueueClip = useCallback(
    (
      clipId: string,
      options: { priority?: 'high' | 'normal'; silent?: boolean; sourceBlob?: Blob } = {}
    ) => {
      const { priority = 'normal', silent = false, sourceBlob } = options;

      // 実行中の同一クリップは、新画像 sourceBlob が渡された場合（上書き編集など）のみ再投入を許可
      if (activeClipIdRef.current === clipId && !sourceBlob) {
        return;
      }

      const existingIdx = queueRef.current.findIndex((t) => t.clipId === clipId);
      if (existingIdx !== -1) {
        const task = queueRef.current[existingIdx];
        task.sourceBlob = sourceBlob ?? task.sourceBlob;
        if (priority === 'high' && existingIdx > 0) {
          queueRef.current.splice(existingIdx, 1);
          task.silent = silent;
          queueRef.current.unshift(task);
        } else if (sourceBlob) {
          task.silent = silent;
          task.version = versionByClipRef.current.get(clipId) ?? task.version;
        }
        return;
      }

      const version = versionByClipRef.current.get(clipId) ?? 0;
      const task: QueuedOcrTask = { clipId, silent, sourceBlob, version };
      if (priority === 'high') {
        queueRef.current.unshift(task);
      } else {
        queueRef.current.push(task);
      }
      syncCounts();

      void updateClipOcr(clipId, {
        ocrStatus: 'pending',
        ocrError: undefined,
      }).then(() => {
        void processNext();
      });
    },
    [processNext, syncCounts]
  );

  const cancelClips = useCallback(
    (clipIds: string[]) => {
      if (clipIds.length === 0) return;
      const targetSet = new Set(clipIds);
      for (const clipId of targetSet) {
        const nextVersion = (versionByClipRef.current.get(clipId) ?? 0) + 1;
        versionByClipRef.current.set(clipId, nextVersion);
      }
      queueRef.current = queueRef.current.filter((t) => !targetSet.has(t.clipId));
      syncCounts();
    },
    [syncCounts]
  );

  return {
    activeJob,
    pendingCount: queuedCount + (activeJob ? 1 : 0),
    enqueueClip,
    cancelClips,
  };
}
