import { Store } from "@tauri-apps/plugin-store";

export const store = await Store.load("store.bin");

/** 存储 Key 常量 */
/** 时长缓存 */
export const DURATION_CACHE_KEY = "duration_cache";

/** Raw 文件目录路径 */
export const RAW_DIR_KEY = "raw_dir";

/** Proxy 文件目录路径 */
export const PROXY_DIR_KEY = "proxy_dir";

/** 工作区模式：video | photo */
export const APP_MODE_KEY = "app_mode";

/** 照片 Raw 目录（可与视频目录分开记忆） */
export const PHOTO_DIR_KEY = "photo_dir";

/** 存储卡根路径列表 */
export const CARD_PATHS_KEY = "card_paths";

/** 导出目标路径列表 */
export const EXPORT_PATHS_KEY = "export_paths";

/** 本次导出勾选的存储卡（路径子集） */
export const CARD_SELECTED_KEY = "card_paths_selected";

/** 本次导出勾选的导出目标（路径子集） */
export const EXPORT_SELECTED_KEY = "export_paths_selected";

/** 允许管理的文件根目录列表（空则禁止选择 Raw/Proxy） */
export const ALLOWED_MANAGED_DIRS_KEY = "allowed_managed_dirs";

/** 最近一次选择的 3D LUT 文件路径 */
export const LUT_PATH_KEY = "lut_path";

/** LUT 预览强度（0–1） */
export const LUT_INTENSITY_KEY = "lut_intensity";

/** 是否显示 LUT 画面（而非原始视频） */
export const LUT_ENABLED_KEY = "lut_enabled";

/** 是否启用实验性的 AVPlayer 原生播放 */
export const NATIVE_VIDEO_PLAYER_KEY = "native_video_player_enabled";
