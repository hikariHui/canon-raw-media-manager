import { useEffect, useState, type RefObject } from "react";
import {
  MdFullscreen,
  MdFullscreenExit,
  MdPause,
  MdPlayArrow,
  MdVolumeOff,
  MdVolumeUp,
} from "react-icons/md";

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const wholeSeconds = Math.floor(seconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor((wholeSeconds % 3600) / 60);
  const remainder = wholeSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
  }
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

interface VideoControlsProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  playerRef: RefObject<HTMLDivElement | null>;
  isPlaying: boolean;
  currentTime: number;
  duration: number;
  onTogglePlay: () => void;
  onSeek: (time: number) => void;
  volumeControl?: {
    volume: number;
    muted: boolean;
    onVolumeChange: (volume: number) => void;
    onToggleMute: () => void;
  };
}

export default function VideoControls({
  videoRef,
  playerRef,
  isPlaying,
  currentTime,
  duration,
  onTogglePlay,
  onSeek,
  volumeControl,
}: VideoControlsProps) {
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const displayedVolume = volumeControl?.volume ?? volume;
  const displayedMuted = volumeControl?.muted ?? muted;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const syncVolume = () => {
      setVolume(video.volume);
      setMuted(video.muted);
    };
    syncVolume();
    video.addEventListener("volumechange", syncVolume);
    return () => video.removeEventListener("volumechange", syncVolume);
  }, [videoRef]);

  useEffect(() => {
    const syncFullscreen = () => {
      setIsFullscreen(document.fullscreenElement === playerRef.current);
    };
    syncFullscreen();
    document.addEventListener("fullscreenchange", syncFullscreen);
    return () =>
      document.removeEventListener("fullscreenchange", syncFullscreen);
  }, [playerRef]);

  const toggleMute = () => {
    if (volumeControl) {
      volumeControl.onToggleMute();
      return;
    }
    const video = videoRef.current;
    if (!video) return;
    if (video.muted || video.volume === 0) {
      video.muted = false;
      if (video.volume === 0) video.volume = 0.6;
    } else {
      video.muted = true;
    }
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await playerRef.current?.requestFullscreen();
    } catch (error) {
      console.error("切换全屏失败:", error);
    }
  };

  return (
    <div className="lut-playback-controls">
      <button
        type="button"
        className="playback-icon-button"
        onClick={onTogglePlay}
        aria-label={isPlaying ? "暂停" : "播放"}
        title={isPlaying ? "暂停（空格）" : "播放（空格）"}
      >
        {isPlaying ? <MdPause /> : <MdPlayArrow />}
      </button>

      <span className="playback-time">
        {formatTime(currentTime)} / {formatTime(duration)}
      </span>
      <input
        className="playback-seek"
        type="range"
        min={0}
        max={duration || 0}
        step={0.01}
        value={Math.min(currentTime, duration || 0)}
        disabled={!duration}
        onChange={(event) => onSeek(Number(event.target.value))}
        aria-label="播放进度"
      />

      <div className="playback-volume">
        <button
          type="button"
          className="playback-icon-button"
          onClick={toggleMute}
          aria-label={
            displayedMuted || displayedVolume === 0 ? "取消静音" : "静音"
          }
          title={displayedMuted || displayedVolume === 0 ? "取消静音" : "静音"}
        >
          {displayedMuted || displayedVolume === 0 ? (
            <MdVolumeOff />
          ) : (
            <MdVolumeUp />
          )}
        </button>
        <input
          type="range"
          min={0}
          max={1}
          step={0.05}
          value={displayedMuted ? 0 : displayedVolume}
          onChange={(event) => {
            const nextVolume = Number(event.target.value);
            if (volumeControl) {
              volumeControl.onVolumeChange(nextVolume);
              return;
            }
            const video = videoRef.current;
            if (!video) return;
            video.volume = nextVolume;
            video.muted = nextVolume === 0;
          }}
          aria-label="音量"
        />
      </div>

      <button
        type="button"
        className="playback-icon-button"
        onClick={toggleFullscreen}
        aria-label={isFullscreen ? "退出全屏" : "全屏"}
        title={isFullscreen ? "退出全屏" : "全屏"}
      >
        {isFullscreen ? <MdFullscreenExit /> : <MdFullscreen />}
      </button>
    </div>
  );
}
