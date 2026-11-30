import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import type { CubeLut } from "../utils/lut";

interface NativeVideoInfo {
  duration: number;
  width: number;
  height: number;
}

interface NativeVideoState extends NativeVideoInfo {
  currentTime: number;
  isPlaying: boolean;
  volume: number;
  muted: boolean;
  ended: boolean;
  errorMessage: string | null;
  errorIsLut: boolean;
}

export interface VideoPlaybackHandoff {
  path: string;
  url: string;
  time: number;
  volume: number;
  muted: boolean;
}

interface NativeVideoOptions {
  enabled: boolean;
  stageRef: RefObject<HTMLDivElement | null>;
  filePath: string;
  fileUrl: string;
  lut: CubeLut | null;
  lutEnabled: boolean;
  intensity: number;
  playbackIntentRef: MutableRefObject<boolean>;
  handoffRef: MutableRefObject<VideoPlaybackHandoff | null>;
}

type NativeStatus = "checking" | "native" | "fallback";

// 原生异步命令可能乱序到达；该序列跨组件 mount 单调，页面重载后由时间戳续接。
let nativeRequestSequence = 0;
function nextNativeRequestSequence() {
  nativeRequestSequence = Math.max(
    nativeRequestSequence + 1,
    Date.now() * 1000,
  );
  return nativeRequestSequence;
}

const HTML_OVERLAY_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [role="tooltip"], [role="listbox"]';

function hasVisibleHtmlOverlay() {
  return Array.from(document.querySelectorAll(HTML_OVERLAY_SELECTOR)).some(
    (element) => {
      const htmlElement = element as HTMLElement;
      return (
        !htmlElement.hidden &&
        htmlElement.getAttribute("aria-hidden") !== "true" &&
        htmlElement.getClientRects().length > 0
      );
    },
  );
}

export function useNativeVideoPlayer({
  enabled,
  stageRef,
  filePath,
  fileUrl,
  lut,
  lutEnabled,
  intensity,
  playbackIntentRef,
  handoffRef,
}: NativeVideoOptions) {
  const [status, setStatus] = useState<NativeStatus>(
    enabled ? "checking" : "fallback",
  );
  const [error, setError] = useState("");
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolumeState] = useState(1);
  const [muted, setMutedState] = useState(false);
  const [videoSize, setVideoSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const loadGenerationRef = useRef(0);
  const currentTimeRef = useRef(0);
  const playingRef = useRef(false);
  const volumeRef = useRef(1);
  const mutedRef = useRef(false);
  const filePathRef = useRef(filePath);
  const fileUrlRef = useRef(fileUrl);
  const loadedPathRef = useRef("");
  const handledNativeErrorRef = useRef("");
  const nativeUploadedLutRef = useRef<{
    path: string;
    lut: CubeLut;
  } | null>(null);
  filePathRef.current = filePath;
  fileUrlRef.current = fileUrl;
  const lutBytesCacheRef = useRef<{
    lut: CubeLut;
    data: number[];
  } | null>(null);
  const frameInFlightRef = useRef(false);
  const framePendingRef = useRef(false);
  const failedFileRef = useRef("");
  const recoveryGenerationRef = useRef(0);
  const lastFrameRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
    clipX: number;
    clipY: number;
    clipWidth: number;
    clipHeight: number;
  } | null>(null);

  const updateTime = useCallback((time: number) => {
    currentTimeRef.current = time;
    setCurrentTime(time);
  }, []);

  const clearError = useCallback(() => setError(""), []);

  useEffect(() => {
    setError("");
  }, [filePath]);

  const updatePlaying = useCallback((playing: boolean) => {
    playingRef.current = playing;
    setIsPlaying(playing);
  }, []);

  const updateVolume = useCallback((nextVolume: number, nextMuted: boolean) => {
    volumeRef.current = nextVolume;
    mutedRef.current = nextMuted;
    setVolumeState(nextVolume);
    setMutedState(nextMuted);
  }, []);

  const saveHandoff = useCallback(() => {
    const path = filePathRef.current;
    if (!path || loadedPathRef.current !== path) return;
    handoffRef.current = {
      path,
      url: fileUrlRef.current,
      time: currentTimeRef.current,
      volume: volumeRef.current,
      muted: mutedRef.current,
    };
  }, [handoffRef]);

  const fallBack = useCallback(
    (message: string) => {
      console.error(message);
      saveHandoff();
      loadGenerationRef.current = nextNativeRequestSequence();
      recoveryGenerationRef.current = nextNativeRequestSequence();
      setError(message);
      setStatus("fallback");
      void invoke("native_video_detach").catch(() => {});
      loadedPathRef.current = "";
    },
    [saveHandoff],
  );

  useEffect(() => {
    let cancelled = false;
    if (!enabled) {
      saveHandoff();
      loadGenerationRef.current = nextNativeRequestSequence();
      recoveryGenerationRef.current = nextNativeRequestSequence();
      loadedPathRef.current = "";
      setStatus("fallback");
      setError("");
      void invoke("native_video_detach").catch(() => {});
      return;
    }

    invoke<boolean>("native_video_attach")
      .then((attached) => {
        if (cancelled) return;
        if (attached) {
          lastFrameRef.current = null;
          setStatus("native");
        } else setStatus("fallback");
      })
      .catch((attachError) => {
        if (!cancelled) {
          fallBack(
            `原生 AVPlayer 初始化失败，已回退 WebView：${String(attachError)}`,
          );
        }
      });
    return () => {
      cancelled = true;
      saveHandoff();
      loadGenerationRef.current = nextNativeRequestSequence();
      recoveryGenerationRef.current = nextNativeRequestSequence();
      loadedPathRef.current = "";
      void invoke("native_video_detach").catch(() => {});
    };
  }, [enabled, fallBack, saveHandoff]);

  const retryNative = useCallback(async () => {
    if (!enabled) return;
    const generation = nextNativeRequestSequence();
    recoveryGenerationRef.current = generation;
    setStatus("checking");
    try {
      const attached = await invoke<boolean>("native_video_attach");
      if (generation !== recoveryGenerationRef.current) return;
      if (attached) {
        lastFrameRef.current = null;
        setStatus("native");
      } else {
        setStatus("fallback");
      }
    } catch (recoveryError) {
      if (generation === recoveryGenerationRef.current) {
        fallBack(`原生 AVPlayer 重试失败：${String(recoveryError)}`);
      }
    }
  }, [enabled, fallBack]);

  // 原生加载失败只回退当前文件；选择下一个 Proxy 时重新尝试原生播放。
  useEffect(() => {
    if (
      !enabled ||
      status !== "fallback" ||
      !filePath ||
      !failedFileRef.current ||
      failedFileRef.current === filePath
    ) {
      return;
    }
    failedFileRef.current = "";
    void retryNative();
  }, [enabled, filePath, status, retryNative]);

  const updateFrame = useCallback(() => {
    if (frameInFlightRef.current) {
      framePendingRef.current = true;
      return;
    }
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const stageFrame = {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height,
    };
    let clip = { ...stageFrame };
    const previewContainer = stage.closest(".preview-container");
    const isFullscreen = document.fullscreenElement === previewContainer;

    if (hasVisibleHtmlOverlay()) {
      clip.width = 0;
      clip.height = 0;
    } else if (!isFullscreen) {
      const containers = [
        stage.closest(".content"),
        stage.closest(".preview-shell"),
        previewContainer,
      ].filter(
        (element, index, list): element is Element =>
          Boolean(element) && list.indexOf(element) === index,
      );
      for (const container of containers) {
        const bounds = container.getBoundingClientRect();
        const left = Math.max(clip.x, bounds.left);
        const top = Math.max(clip.y, bounds.top);
        const right = Math.min(clip.x + clip.width, bounds.right);
        const bottom = Math.min(clip.y + clip.height, bounds.bottom);
        clip = {
          x: left,
          y: top,
          width: Math.max(0, right - left),
          height: Math.max(0, bottom - top),
        };
      }
    }

    const nextFrame = {
      ...stageFrame,
      clipX: clip.x,
      clipY: clip.y,
      clipWidth: clip.width,
      clipHeight: clip.height,
    };
    const previousFrame = lastFrameRef.current;
    if (
      previousFrame &&
      previousFrame.x === nextFrame.x &&
      previousFrame.y === nextFrame.y &&
      previousFrame.width === nextFrame.width &&
      previousFrame.height === nextFrame.height &&
      previousFrame.clipX === nextFrame.clipX &&
      previousFrame.clipY === nextFrame.clipY &&
      previousFrame.clipWidth === nextFrame.clipWidth &&
      previousFrame.clipHeight === nextFrame.clipHeight
    ) {
      return;
    }

    lastFrameRef.current = nextFrame;
    frameInFlightRef.current = true;
    void invoke("native_video_set_frame", nextFrame)
      .catch((frameError) => {
        lastFrameRef.current = null;
        console.error("更新原生视频区域失败:", frameError);
      })
      .finally(() => {
        frameInFlightRef.current = false;
        if (framePendingRef.current) {
          framePendingRef.current = false;
          updateFrameRef.current();
        }
      });
  }, [stageRef]);
  const updateFrameRef = useRef(updateFrame);
  updateFrameRef.current = updateFrame;

  useEffect(() => {
    if (status !== "native" || !filePath) return;
    let animationFrame = 0;
    const synchronizeFrame = () => {
      updateFrame();
      animationFrame = requestAnimationFrame(synchronizeFrame);
    };
    // 原生层无法收到 DOM 滚动；每帧比较坐标，未移动时不发 IPC。
    synchronizeFrame();
    return () => {
      cancelAnimationFrame(animationFrame);
    };
  }, [status, filePath, updateFrame]);

  const applyLut = useCallback(async () => {
    if (status !== "native") return;
    try {
      if (!lut || !lutEnabled || intensity <= 0) {
        await invoke("native_video_clear_lut");
        nativeUploadedLutRef.current = null;
        handledNativeErrorRef.current = "";
        setError("");
        return;
      }
      const uploaded = nativeUploadedLutRef.current;
      if (uploaded?.path === filePath && uploaded.lut === lut) {
        await invoke("native_video_set_lut_intensity", { intensity });
      } else {
        if (lutBytesCacheRef.current?.lut !== lut) {
          lutBytesCacheRef.current = { lut, data: Array.from(lut.data) };
        }
        await invoke("native_video_set_lut", {
          size: lut.size,
          data: lutBytesCacheRef.current.data,
          intensity,
          domainMin: lut.domainMin,
          domainMax: lut.domainMax,
        });
        nativeUploadedLutRef.current = { path: filePath, lut };
      }
      handledNativeErrorRef.current = "";
      setError("");
    } catch (lutError) {
      setError(`原生 LUT 渲染失败：${String(lutError)}`);
    }
  }, [status, filePath, lut, lutEnabled, intensity]);

  const applyLutRef = useRef(applyLut);
  applyLutRef.current = applyLut;

  useEffect(() => {
    if (status !== "native") return;
    const timer = window.setTimeout(() => {
      void applyLut();
    }, 60);
    return () => window.clearTimeout(timer);
  }, [status, applyLut]);

  useEffect(() => {
    if (status !== "native") return;
    const generation = nextNativeRequestSequence();
    loadGenerationRef.current = generation;
    const isStale = () =>
      generation !== loadGenerationRef.current ||
      filePathRef.current !== filePath;
    setError("");
    handledNativeErrorRef.current = "";
    if (!filePath) {
      loadedPathRef.current = "";
      updatePlaying(false);
      updateTime(0);
      setDuration(0);
      setVideoSize(null);
      void invoke("native_video_unload").catch(() => {});
      return;
    }

    loadedPathRef.current = "";
    invoke<NativeVideoInfo>("native_video_load", {
      filePath,
      requestGeneration: generation,
    })
      .then(async (info) => {
        if (isStale()) return;
        failedFileRef.current = "";
        const pending = handoffRef.current;
        const restore = pending?.path === filePath ? pending : null;
        const initialTime = restore
          ? Math.min(restore.time, info.duration || restore.time)
          : 0;
        const initialVolume = restore?.volume ?? volumeRef.current;
        const initialMuted = restore?.muted ?? mutedRef.current;
        setDuration(info.duration);
        setVideoSize({ width: info.width, height: info.height });
        updateTime(initialTime);
        updateVolume(initialVolume, initialMuted);
        if (initialTime > 0) {
          try {
            await invoke("native_video_seek", { seconds: initialTime });
          } catch (seekError) {
            if (!/interrupted before completion/i.test(String(seekError))) {
              throw seekError;
            }
          }
          if (isStale()) return;
        }
        await invoke("native_video_set_volume", { volume: initialVolume });
        if (isStale()) return;
        await invoke("native_video_set_muted", { muted: initialMuted });
        if (isStale()) return;
        await applyLutRef.current();
        if (isStale()) return;
        // 恢复完成前保留原 handoff，避免立即失败时用原生 0 秒覆盖它。
        loadedPathRef.current = filePath;
        if (playbackIntentRef.current) {
          await invoke("native_video_play");
          if (isStale()) return;
          updatePlaying(true);
        } else {
          await invoke("native_video_pause");
          if (isStale()) return;
          updatePlaying(false);
        }
        handoffRef.current = null;
        updateFrame();
      })
      .catch((loadError) => {
        if (isStale()) return;
        const message = String(loadError);
        if (/superseded|cancelled by unload/i.test(message)) return;
        failedFileRef.current = filePath;
        fallBack(`原生 AVPlayer 加载失败，已回退 WebView：${message}`);
      });
  }, [
    status,
    filePath,
    fallBack,
    playbackIntentRef,
    handoffRef,
    updateFrame,
    updatePlaying,
    updateTime,
    updateVolume,
  ]);

  useEffect(() => {
    if (status !== "native") return;
    let cancelled = false;
    let inFlight = false;
    const poll = async () => {
      if (cancelled || inFlight) return;
      const requestPath = filePathRef.current;
      const requestLoadGeneration = loadGenerationRef.current;
      const requestRecoveryGeneration = recoveryGenerationRef.current;
      inFlight = true;
      try {
        const state = await invoke<NativeVideoState>("native_video_get_state");
        if (
          cancelled ||
          requestPath !== filePathRef.current ||
          requestLoadGeneration !== loadGenerationRef.current ||
          requestRecoveryGeneration !== recoveryGenerationRef.current
        ) {
          return;
        }
        updateTime(state.currentTime);
        setDuration(state.duration);
        if (state.width > 0 && state.height > 0) {
          setVideoSize({ width: state.width, height: state.height });
        }
        updateVolume(state.volume, state.muted);
        updatePlaying(state.isPlaying);
        if (state.ended) playbackIntentRef.current = false;

        if (
          state.errorMessage &&
          handledNativeErrorRef.current !== state.errorMessage
        ) {
          const message = state.errorMessage;
          handledNativeErrorRef.current = message;
          if (state.errorIsLut) {
            const resumePlayback = playbackIntentRef.current;
            nativeUploadedLutRef.current = null;
            void invoke("native_video_recover_from_lut_error")
              .then(() => {
                if (
                  requestPath !== filePathRef.current ||
                  requestLoadGeneration !== loadGenerationRef.current
                ) {
                  return;
                }
                playbackIntentRef.current = resumePlayback;
                updatePlaying(resumePlayback);
              })
              .catch(() => {
                if (requestPath === filePathRef.current) {
                  playbackIntentRef.current = false;
                  updatePlaying(false);
                }
              });
            setError(`原生 LUT 渲染失败，已显示原画面：${message}`);
          } else {
            failedFileRef.current = filePathRef.current;
            fallBack(`原生 AVPlayer 播放失败，已回退 WebView：${message}`);
          }
        }
      } catch {
        // 切换素材时的瞬时状态错误由下一次轮询重试。
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = window.setInterval(poll, 200);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [
    status,
    fallBack,
    playbackIntentRef,
    updatePlaying,
    updateTime,
    updateVolume,
  ]);

  const play = useCallback(async () => {
    playbackIntentRef.current = true;
    try {
      await invoke("native_video_play");
      updatePlaying(true);
    } catch (playError) {
      playbackIntentRef.current = false;
      updatePlaying(false);
      setError(`原生播放失败：${String(playError)}`);
    }
  }, [playbackIntentRef, updatePlaying]);

  const pause = useCallback(async () => {
    playbackIntentRef.current = false;
    try {
      await invoke("native_video_pause");
    } finally {
      updatePlaying(false);
    }
  }, [playbackIntentRef, updatePlaying]);

  const togglePlayback = useCallback(() => {
    if (playbackIntentRef.current) void pause();
    else void play();
  }, [pause, play, playbackIntentRef]);

  const seek = useCallback(
    (time: number) => {
      const nextTime = Math.max(0, time);
      updateTime(nextTime);
      void invoke("native_video_seek", { seconds: nextTime }).catch(
        (seekError) => {
          if (/interrupted before completion/i.test(String(seekError))) return;
          setError(`原生 Seek 失败：${String(seekError)}`);
        },
      );
    },
    [updateTime],
  );

  const seekBy = useCallback(
    (offset: number) => seek(currentTimeRef.current + offset),
    [seek],
  );

  const setVolume = useCallback(
    (nextVolume: number) => {
      const clamped = Math.min(1, Math.max(0, nextVolume));
      const nextMuted = clamped === 0;
      updateVolume(clamped, nextMuted);
      void invoke("native_video_set_volume", { volume: clamped }).catch(
        () => {},
      );
      void invoke("native_video_set_muted", { muted: nextMuted }).catch(
        () => {},
      );
    },
    [updateVolume],
  );

  const toggleMute = useCallback(() => {
    const nextMuted = !(mutedRef.current || volumeRef.current === 0);
    if (!nextMuted && volumeRef.current === 0) {
      setVolume(0.6);
      return;
    }
    updateVolume(volumeRef.current, nextMuted);
    void invoke("native_video_set_muted", { muted: nextMuted }).catch(() => {});
  }, [setVolume, updateVolume]);

  return {
    status,
    error,
    clearError,
    isPlaying,
    currentTime,
    duration,
    videoSize,
    volume,
    muted,
    togglePlayback,
    seek,
    seekBy,
    setVolume,
    toggleMute,
  };
}
