import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  MdClose,
  MdColorLens,
  MdFolderOpen,
  MdVideocamOff,
  MdVisibility,
  MdVisibilityOff,
} from "react-icons/md";
import { useAppContext } from "../context/AppContext";
import { isAppDialogOpen } from "../utils/isAppDialogOpen";
import {
  useNativeVideoPlayer,
  type VideoPlaybackHandoff,
} from "../hooks/useNativeVideoPlayer";
import type { CubeLut } from "../utils/lut";
import {
  cancelCubeLutParsing,
  parseCubeLutInWorker,
} from "../utils/lutWorkerClient";
import {
  LUT_ENABLED_KEY,
  LUT_INTENSITY_KEY,
  LUT_PATH_KEY,
  store,
} from "../utils/store";
import LutCanvas from "./LutCanvas";
import VideoControls from "./VideoControls";
import "./ProxyPreview.css";

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error);
}

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

export default function ProxyPreview() {
  const { curProxyFileUrl, curProxyFilePath, nativePlayerEnabled } =
    useAppContext();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const nativeStageRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<HTMLDivElement | null>(null);
  const lutRequestRef = useRef(0);
  const lutUserGenerationRef = useRef(0);
  const playbackIntentRef = useRef(false);
  const handoffInProgressRef = useRef(false);
  const volumeRef = useRef(1);
  const mutedRef = useRef(false);
  const restorePositionRef = useRef<VideoPlaybackHandoff | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [videoSize, setVideoSize] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [lut, setLut] = useState<CubeLut | null>(null);
  const [lutPath, setLutPath] = useState("");
  const [lutName, setLutName] = useState("");
  const [lutEnabled, setLutEnabled] = useState(true);
  const [lutLoading, setLutLoading] = useState(false);
  const [lutError, setLutError] = useState("");
  const [rendererError, setRendererError] = useState("");
  const [rendererErrorDismissed, setRendererErrorDismissed] = useState(false);
  const [intensity, setIntensity] = useState(1);
  const rendererErrorRef = useRef(rendererError);
  rendererErrorRef.current = rendererError;

  const webLutActive = Boolean(lut && lutEnabled && !rendererError);
  const videoKey = curProxyFileUrl;
  const proxyInstanceRef = useRef({ url: curProxyFileUrl, generation: 0 });
  if (proxyInstanceRef.current.url !== curProxyFileUrl) {
    proxyInstanceRef.current = {
      url: curProxyFileUrl,
      generation: proxyInstanceRef.current.generation + 1,
    };
  }
  const proxyGeneration = proxyInstanceRef.current.generation;
  const [webLutProxyGeneration, setWebLutProxyGeneration] = useState(-1);
  const [webLutRetryGeneration, setWebLutRetryGeneration] = useState(0);
  const nativePlayer = useNativeVideoPlayer({
    enabled: nativePlayerEnabled,
    stageRef: nativeStageRef,
    filePath: curProxyFilePath,
    fileUrl: curProxyFileUrl,
    lut,
    lutEnabled,
    intensity,
    playbackIntentRef,
    handoffRef: restorePositionRef,
  });
  const nativeAvailable = nativePlayer.status === "native";
  const lutActive =
    nativePlayer.status === "fallback"
      ? webLutActive
      : Boolean(lut && lutEnabled);
  const hasWebRendererError =
    nativePlayer.status === "fallback" && Boolean(rendererError);
  const shouldKeepWebLut = Boolean(
    lut &&
    nativePlayer.status === "fallback" &&
    webLutProxyGeneration === proxyGeneration,
  );

  useEffect(() => {
    if (nativePlayer.status !== "fallback") {
      // 原生模式不保留 WebGL 资源，切回时仍按当前显隐选择惰性创建。
      setWebLutProxyGeneration(-1);
      return;
    }
    if (lut && lutEnabled && curProxyFileUrl) {
      setWebLutProxyGeneration(proxyGeneration);
    }
  }, [nativePlayer.status, lut, lutEnabled, curProxyFileUrl, proxyGeneration]);

  const attachVideoRef = useCallback(
    (element: HTMLVideoElement | null) => {
      const previous = videoElementRef.current;
      if (previous && previous !== element) {
        handoffInProgressRef.current = true;
        restorePositionRef.current = {
          path: curProxyFilePath,
          url: curProxyFileUrl,
          time: previous.currentTime,
          volume: previous.volume,
          muted: previous.muted,
        };
        previous.pause();
        handoffInProgressRef.current = false;
      }
      videoElementRef.current = element;
      videoRef.current = element;
    },
    [curProxyFilePath, curProxyFileUrl],
  );

  useEffect(() => {
    if (nativeAvailable) {
      volumeRef.current = nativePlayer.volume;
      mutedRef.current = nativePlayer.muted;
    }
  }, [nativeAvailable, nativePlayer.volume, nativePlayer.muted]);

  const loadLut = useCallback(
    async (
      path: string,
      forgetSavedPathOnError = false,
      enabledAfterLoad = true,
      expectedUserGeneration?: number,
    ) => {
      const request = ++lutRequestRef.current;
      const isStale = () =>
        request !== lutRequestRef.current ||
        (expectedUserGeneration !== undefined &&
          expectedUserGeneration !== lutUserGenerationRef.current);
      setLutLoading(true);
      setLutError("");
      try {
        const source = await invoke<string>("read_lut_file", {
          filePath: path,
        });
        if (isStale()) return;
        const parsed = await parseCubeLutInWorker(source);
        if (isStale()) return;
        setLut(parsed);
        setLutPath(path);
        setLutName(fileName(path));
        setLutEnabled(enabledAfterLoad);
        if (rendererErrorRef.current) {
          setWebLutRetryGeneration((generation) => generation + 1);
        }
        setRendererError("");
        setRendererErrorDismissed(false);
        void store.set(LUT_PATH_KEY, path).catch((error) => {
          console.error("保存 LUT 路径失败:", error);
        });
        void store
          .set(LUT_ENABLED_KEY, enabledAfterLoad)
          .catch((error) => console.error("保存 LUT 显隐状态失败:", error));
      } catch (error) {
        if (isStale()) return;
        if (forgetSavedPathOnError) {
          void store.delete(LUT_PATH_KEY).catch((deleteError) => {
            console.error("清除失效 LUT 路径失败:", deleteError);
          });
        }
        setLutError(`无法加载 LUT：${errorMessage(error)}`);
      } finally {
        if (request === lutRequestRef.current) setLutLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const userGeneration = lutUserGenerationRef.current;
    const restoreLut = async () => {
      try {
        const [savedPath, savedIntensity, savedEnabled] = await Promise.all([
          store.get<string>(LUT_PATH_KEY),
          store.get<number>(LUT_INTENSITY_KEY),
          store.get<boolean>(LUT_ENABLED_KEY),
        ]);
        if (cancelled || userGeneration !== lutUserGenerationRef.current)
          return;
        if (
          typeof savedIntensity === "number" &&
          savedIntensity >= 0 &&
          savedIntensity <= 1
        ) {
          setIntensity(savedIntensity);
        }
        const enabled = typeof savedEnabled === "boolean" ? savedEnabled : true;
        setLutEnabled(enabled);
        if (savedPath) await loadLut(savedPath, true, enabled, userGeneration);
      } catch (error) {
        console.error("恢复 LUT 设置失败:", error);
      }
    };
    void restoreLut();
    return () => {
      cancelled = true;
      lutRequestRef.current += 1;
      cancelCubeLutParsing();
    };
  }, [loadLut]);

  const chooseLut = async () => {
    try {
      const selected = await open({
        multiple: false,
        directory: false,
        filters: [{ name: "3D LUT", extensions: ["cube"] }],
      });
      if (typeof selected === "string") {
        const userGeneration = ++lutUserGenerationRef.current;
        await loadLut(selected, false, true, userGeneration);
      }
    } catch (error) {
      setLutError(`无法打开 LUT 文件：${errorMessage(error)}`);
    }
  };

  const clearLut = () => {
    lutUserGenerationRef.current += 1;
    lutRequestRef.current += 1;
    cancelCubeLutParsing();
    setLut(null);
    setLutPath("");
    setLutName("");
    setLutError("");
    setRendererError("");
    setRendererErrorDismissed(false);
    setLutLoading(false);
    setWebLutProxyGeneration(-1);
    void store.delete(LUT_PATH_KEY).catch((error) => {
      console.error("清除 LUT 路径失败:", error);
    });
  };

  const toggleLut = () => {
    lutUserGenerationRef.current += 1;
    if (hasWebRendererError) {
      setWebLutRetryGeneration((generation) => generation + 1);
      setRendererError("");
      setRendererErrorDismissed(false);
      setLutEnabled(true);
      void store.set(LUT_ENABLED_KEY, true).catch(() => {});
      return;
    }
    const enabled = !lutEnabled;
    setLutEnabled(enabled);
    void store.set(LUT_ENABLED_KEY, enabled).catch((error) => {
      console.error("保存 LUT 显隐状态失败:", error);
    });
  };

  const updateIntensity = (value: number) => {
    lutUserGenerationRef.current += 1;
    setIntensity(value);
    void store.set(LUT_INTENSITY_KEY, value).catch((error) => {
      console.error("保存 LUT 强度失败:", error);
    });
  };

  const handleRendererError = useCallback((message: string) => {
    setRendererError(message);
    setRendererErrorDismissed(false);
  }, []);

  const startPlayback = useCallback((video: HTMLVideoElement) => {
    playbackIntentRef.current = true;
    video.play().catch((error) => {
      // 旧视频延迟完成的 play() 不得覆盖新素材的续播意图。
      if (videoRef.current !== video) return;
      playbackIntentRef.current = false;
      setIsPlaying(false);
      console.error("播放视频失败:", error);
    });
  }, []);

  const togglePlayback = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      startPlayback(video);
    } else {
      playbackIntentRef.current = false;
      video.pause();
    }
  }, [startPlayback]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.repeat || isAppDialogOpen()) return;
      const target = event.target as HTMLElement;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        target?.isContentEditable
      ) {
        return;
      }
      // 按钮上的空格留给按钮自身，方向键仍可用于调整播放位置。
      if (tag === "BUTTON" && event.key === " ") return;
      if (event.key === " ") {
        event.preventDefault();
        if (nativeAvailable) nativePlayer.togglePlayback();
        else togglePlayback();
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        if (nativeAvailable) nativePlayer.seekBy(5);
        else if (videoRef.current) videoRef.current.currentTime += 5;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        if (nativeAvailable) nativePlayer.seekBy(-5);
        else if (videoRef.current) videoRef.current.currentTime -= 5;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    nativeAvailable,
    nativePlayer.seekBy,
    nativePlayer.togglePlayback,
    togglePlayback,
  ]);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setVideoSize(null);
    setRendererError("");
    setRendererErrorDismissed(false);
  }, [curProxyFileUrl]);

  const seek = (time: number) => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = time;
    setCurrentTime(time);
  };

  const displayedIsPlaying = nativeAvailable
    ? nativePlayer.isPlaying
    : isPlaying;
  const displayedCurrentTime = nativeAvailable
    ? nativePlayer.currentTime
    : currentTime;
  const displayedDuration = nativeAvailable ? nativePlayer.duration : duration;
  const displayedVideoSize = nativeAvailable
    ? nativePlayer.videoSize
    : videoSize;

  const dismissPreviewError = () => {
    if (nativePlayer.error) nativePlayer.clearError();
    else if (lutError) setLutError("");
    else setRendererErrorDismissed(true);
  };

  const visibleRendererError =
    hasWebRendererError && !rendererErrorDismissed ? rendererError : "";
  const previewError = nativePlayer.error || lutError || visibleRendererError;

  return (
    <div className="preview-shell">
      <div className="lut-toolbar">
        <div className="lut-file-controls">
          <span className="lut-toolbar-title">
            <MdColorLens /> LUT 预览
          </span>
          <button
            type="button"
            className="lut-button lut-file-button"
            onClick={chooseLut}
            disabled={lutLoading}
            title={lutPath || "选择本地 .cube 3D LUT 文件"}
          >
            <MdFolderOpen />
            <span>{lutLoading ? "正在读取 LUT…" : lutName || "选择 LUT"}</span>
          </button>
          {lut && (
            <button
              type="button"
              className={`lut-button lut-toggle ${lutActive ? "is-active" : ""}`}
              onClick={toggleLut}
              role="switch"
              aria-checked={lutActive}
              title={
                hasWebRendererError
                  ? "重试 LUT 渲染"
                  : lutEnabled
                    ? "关闭 LUT，查看原始画面"
                    : "开启 LUT"
              }
            >
              {lutActive ? <MdVisibility /> : <MdVisibilityOff />}
              {hasWebRendererError ? "重试" : lutEnabled ? "已开启" : "原画面"}
            </button>
          )}
        </div>

        {lut ? (
          <div className="lut-adjustments">
            <label className="lut-intensity">
              <span>强度</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={intensity}
                disabled={!lutActive}
                onChange={(event) =>
                  updateIntensity(Number(event.target.value))
                }
              />
              <output>{Math.round(intensity * 100)}%</output>
            </label>
            <button
              type="button"
              className="lut-icon-button"
              onClick={clearLut}
              aria-label="移除 LUT"
              title="移除 LUT"
            >
              <MdClose />
            </button>
          </div>
        ) : (
          <span className="lut-hint">支持 .cube · 仅预览，不修改视频</span>
        )}
      </div>

      {previewError && (
        <div className="lut-error" role="alert">
          <span>{previewError}</span>
          <button
            type="button"
            onClick={dismissPreviewError}
            aria-label="关闭错误提示"
          >
            <MdClose />
          </button>
        </div>
      )}

      {!curProxyFileUrl && !curProxyFilePath ? (
        <div className="preview-empty">
          <MdVideocamOff className="preview-empty-icon" />
          <span>暂无预览文件</span>
        </div>
      ) : (
        <div
          ref={playerRef}
          className={`preview-container ${nativePlayer.status === "fallback" && lutActive ? "is-lut-active" : ""}`}
        >
          {nativePlayer.status === "fallback" ? (
            <div
              className={`video-stage ${lutActive ? "is-lut-active" : ""}`}
              style={
                lutActive && videoSize
                  ? { aspectRatio: `${videoSize.width} / ${videoSize.height}` }
                  : undefined
              }
            >
              <video
                key={`video:${videoKey}`}
                ref={attachVideoRef}
                src={curProxyFileUrl}
                controls={!lutActive}
                crossOrigin="anonymous"
                playsInline
                className={`video-player ${lutActive ? "is-lut-source" : ""}`}
                onPlay={(event) => {
                  if (handoffInProgressRef.current) return;
                  if (videoRef.current !== event.currentTarget) return;
                  playbackIntentRef.current = true;
                  setIsPlaying(true);
                }}
                onPause={(event) => {
                  if (handoffInProgressRef.current) return;
                  if (videoRef.current !== event.currentTarget) return;
                  playbackIntentRef.current = false;
                  setIsPlaying(false);
                }}
                onTimeUpdate={(event) =>
                  setCurrentTime(event.currentTarget.currentTime)
                }
                onLoadedMetadata={(event) => {
                  const video = event.currentTarget;
                  if (videoRef.current !== video) return;
                  const pendingPosition = restorePositionRef.current;
                  restorePositionRef.current = null;
                  const shouldRestore =
                    pendingPosition?.url === curProxyFileUrl;
                  video.volume = shouldRestore
                    ? pendingPosition.volume
                    : volumeRef.current;
                  video.muted = shouldRestore
                    ? pendingPosition.muted
                    : mutedRef.current;
                  if (shouldRestore && pendingPosition.time > 0) {
                    const end = Number.isFinite(video.duration)
                      ? video.duration
                      : pendingPosition.time;
                    video.currentTime = Math.min(pendingPosition.time, end);
                  }
                  setDuration(video.duration);
                  setCurrentTime(video.currentTime);
                  setVideoSize({
                    width: video.videoWidth,
                    height: video.videoHeight,
                  });
                  if (playbackIntentRef.current) startPlayback(video);
                }}
                onDurationChange={(event) =>
                  setDuration(event.currentTarget.duration)
                }
                onVolumeChange={(event) => {
                  if (videoRef.current !== event.currentTarget) return;
                  volumeRef.current = event.currentTarget.volume;
                  mutedRef.current = event.currentTarget.muted;
                }}
                onSeeked={(event) =>
                  setCurrentTime(event.currentTarget.currentTime)
                }
              />
              {shouldKeepWebLut && lut && (
                <LutCanvas
                  key={`canvas:${videoKey}:${webLutRetryGeneration}`}
                  videoRef={videoRef}
                  lut={lut}
                  intensity={intensity}
                  enabled={lutActive}
                  onError={handleRendererError}
                />
              )}
            </div>
          ) : (
            <div
              ref={nativeStageRef}
              className="video-stage is-native-active"
              style={
                displayedVideoSize && displayedVideoSize.width > 0
                  ? {
                      aspectRatio: `${displayedVideoSize.width} / ${displayedVideoSize.height}`,
                    }
                  : undefined
              }
            >
              {nativePlayer.status === "checking" && (
                <span className="native-video-loading">
                  正在启动原生 AVPlayer…
                </span>
              )}
            </div>
          )}

          {(nativeAvailable ||
            (nativePlayer.status === "fallback" && lutActive)) && (
            <VideoControls
              key={nativeAvailable ? "controls:native" : `controls:${videoKey}`}
              videoRef={videoRef}
              playerRef={playerRef}
              isPlaying={displayedIsPlaying}
              currentTime={displayedCurrentTime}
              duration={displayedDuration}
              onTogglePlay={
                nativeAvailable ? nativePlayer.togglePlayback : togglePlayback
              }
              onSeek={nativeAvailable ? nativePlayer.seek : seek}
              volumeControl={
                nativeAvailable
                  ? {
                      volume: nativePlayer.volume,
                      muted: nativePlayer.muted,
                      onVolumeChange: nativePlayer.setVolume,
                      onToggleMute: nativePlayer.toggleMute,
                    }
                  : undefined
              }
            />
          )}
        </div>
      )}
    </div>
  );
}
