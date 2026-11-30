import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { notificationOpen } from "animal-island-ui";
import { useAppMode } from "../context/ModeContext";
import { ensureAllowedManagedDir } from "../utils/allowedDirs";
import { onUndoComplete } from "../utils/oprationHistory";
import { PHOTO_DIR_KEY, store } from "../utils/store";
import { groupBursts, type BurstGroup, type PhotoMeta } from "./groupBursts";
import { pruneThumbHeavyPaths } from "./LazyThumb";
import { invalidateCr3Preview, pruneCr3PreviewCache } from "./useCr3Preview";

export const MAX_COMPARE = 16;

const tipCompareLimit = (extra?: string) => {
  notificationOpen({
    type: "warning",
    message: `对比最多 ${MAX_COMPARE} 张`,
    description: extra ?? "请先取消部分对比，再添加新的照片。",
    duration: 3,
    key: "compare-limit",
  });
};

export interface SyncViewport {
  scale: number;
  x: number;
  y: number;
}

/** 方向键多选模式：range=⇧ 从锚点连续扩选；add=⌘ 逐张加选 */
export type SelectMode = "range" | "add";

interface FlatPhoto {
  path: string;
  groupId: string;
}

interface PhotoContextValue {
  photoDir: string;
  setPhotoDir: (dir: string) => Promise<boolean>;
  photos: PhotoMeta[];
  groups: BurstGroup[];
  loading: boolean;
  /** 列表已出、元数据仍在渐进解析 */
  enriching: boolean;
  activeGroupId: string | null;
  setActiveGroupId: (id: string | null) => void;
  activeGroup: BurstGroup | null;
  selectedPaths: Set<string>;
  /** 多选锚点（最近一次非 ⇧ 点选），⇧ 范围扩选的固定起点 */
  selectionAnchor: string | null;
  /** 当前焦点照片（预览/滚动跟随）；多选时为最新交互的那一张 */
  focusPath: string | null;
  toggleSelect: (path: string) => void;
  selectOnly: (path: string) => void;
  /** 从锚点到目标做范围多选（含两端，可跨连拍组） */
  selectRangeTo: (toPath: string) => void;
  clearSelection: () => void;
  /** 保留指定路径为选中（用于部分失败后重试） */
  selectPaths: (paths: string[]) => void;
  selectAllInGroup: () => void;
  /** 在全部照片中按顺序切换；正数下一张，负数上一张 */
  navigatePhoto: (delta: number) => void;
  /** 切换连拍组；正数下一组，负数上一组 */
  navigateGroup: (delta: number) => void;
  /** ⇧/⌘ + ←→：按张扩选；range 从锚点连线，add 逐张加选 */
  navigateSelect: (delta: number, mode: SelectMode) => void;
  /** ⇧/⌘ + ↑↓：按组扩选；range 扩到目标组边界，add 整组加选 */
  navigateGroupSelect: (delta: number, mode: SelectMode) => void;
  /**
   * 删除前算回退目标：按最近浏览方向预测删除后该看的一张
   * （往后翻取删除区之后，往前翻取之前）。删除完成后用它恢复选中。
   */
  pickSurvivor: (removed: string[]) => { path: string; groupId: string } | null;
  comparePaths: string[];
  toggleCompare: (path: string) => void;
  setComparePaths: (paths: string[]) => void;
  /** 基于最新 prev 更新对比列表（异步操作后乐观裁剪用） */
  updateComparePaths: (fn: (prev: string[]) => string[]) => void;
  clearCompare: () => void;
  /** 对比区内勾选要保留的照片 */
  keepPaths: Set<string>;
  toggleKeep: (path: string) => void;
  clearKeep: () => void;
  syncViewport: SyncViewport;
  setSyncViewport: React.Dispatch<React.SetStateAction<SyncViewport>>;
  resetSyncViewport: () => void;
  /**
   * 适应窗口对应的物理像素倍率（1 = 100%）。
   * syncViewport.scale 同语义：1 = 1 图像像素 / 1 物理像素；≤0 表示待测完后自动适应。
   */
  fitNativeZoom: number | null;
  setFitNativeZoom: (z: number | null) => void;
  zoomTo100Percent: () => void;
  canZoom100: boolean;
  /** 当前相对物理像素的放大百分比文案 */
  zoomPercentLabel: string;
  refresh: () => void;
}

const PhotoContext = createContext<PhotoContextValue | null>(null);

/** scale≤0：等待测到 fitNativeZoom 后写入适应倍率 */
const DEFAULT_VIEWPORT: SyncViewport = { scale: 0, x: 0, y: 0 };

export function PhotoProvider({ children }: { children: React.ReactNode }) {
  const [photoDir, setPhotoDirState] = useState("");
  const [photos, setPhotos] = useState<PhotoMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const [comparePaths, setComparePathsState] = useState<string[]>([]);
  const [keepPaths, setKeepPaths] = useState<Set<string>>(() => new Set());
  const [syncViewport, setSyncViewport] =
    useState<SyncViewport>(DEFAULT_VIEWPORT);
  const [fitNativeZoom, setFitNativeZoom] = useState<number | null>(null);

  const { mode } = useAppMode();
  const photoDirRef = useRef(photoDir);
  const scanTimer = useRef<number | null>(null);
  const scanGen = useRef(0);
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  /** 当前组在列表中的序号：组整体被删后据此回到原位，而不是跳回第一组 */
  const activeGroupIndexRef = useRef(0);
  /**
   * 浏览方向：1 往后翻（列表末尾），-1 往前翻（列表开头）。
   * 删除后用预测下一张看哪张：往后翻取删除区之后，往前翻取删除区之前。
   */
  const browseDirectionRef = useRef<1 | -1>(1);

  useEffect(() => {
    photoDirRef.current = photoDir;
  }, [photoDir]);

  useEffect(() => {
    store.get<string>(PHOTO_DIR_KEY).then((dir) => {
      if (dir) setPhotoDirState(dir);
    });
    invoke("cleanup_photo_preview_cache").catch(() => {});
  }, []);

  const scanDirectory = useCallback((dir: string) => {
    if (scanTimer.current) clearTimeout(scanTimer.current);
    scanTimer.current = window.setTimeout(async () => {
      const gen = ++scanGen.current;
      if (!dir) {
        if (gen === scanGen.current) {
          setPhotos([]);
          setEnriching(false);
        }
        void invoke("cancel_cr3_enrich", { gen }).catch(() => {});
        return;
      }
      setLoading(true);
      setEnriching(false);
      try {
        const list = await invoke<PhotoMeta[]>("list_cr3_directory", { dir });
        if (gen !== scanGen.current) return;
        setPhotos(list);
        setLoading(false);
        setEnriching(list.length > 0);
        // 即使 0 文件也调 enrich：推进 ENRICH_GEN，作废旧目录后台扫描
        void invoke("enrich_cr3_directory", { dir, gen }).catch((e) => {
          if (gen !== scanGen.current) return;
          console.error("渐进解析 CR3 失败:", e);
          setEnriching(false);
          if (list.length) {
            notificationOpen({
              type: "warning",
              message: "照片元数据解析未完成",
              description: e instanceof Error ? e.message : String(e),
              duration: 4,
              key: "photo-enrich-failed",
            });
          }
        });
      } catch (e) {
        if (gen !== scanGen.current) return;
        console.error("列出 CR3 目录失败:", e);
        setPhotos([]);
        setEnriching(false);
        notificationOpen({
          type: "error",
          message: "扫描照片目录失败",
          description: e instanceof Error ? e.message : String(e),
          duration: 5,
          key: "photo-scan-failed",
        });
        setLoading(false);
      }
    }, 200);
  }, []);

  useEffect(() => {
    if (mode !== "photo") return;
    const unMeta = listen<{ gen: number; photos: PhotoMeta[] }>(
      "photo-scan-meta",
      (event) => {
        if (event.payload.gen !== scanGen.current) return;
        const updates = new Map(
          event.payload.photos.map((p) => [p.path, p] as const),
        );
        setPhotos((prev) =>
          prev.map((p) => {
            const u = updates.get(p.path);
            return u ? { ...p, ...u } : p;
          }),
        );
      },
    );
    const unDone = listen<{ gen: number }>("photo-scan-done", (event) => {
      if (event.payload.gen !== scanGen.current) return;
      setEnriching(false);
    });
    return () => {
      unMeta.then((fn) => fn());
      unDone.then((fn) => fn());
    };
  }, [mode]);

  const setPhotoDir = useCallback(async (newDir: string) => {
    if (newDir && !(await ensureAllowedManagedDir(newDir, "Raw"))) {
      return false;
    }
    // 立即作废旧 enrich / meta，避免 debounce 窗口内写入旧目录
    const gen = ++scanGen.current;
    void invoke("cancel_cr3_enrich", { gen }).catch(() => {});
    setPhotoDirState(newDir);
    await store.set(PHOTO_DIR_KEY, newDir);
    setPhotos([]);
    setActiveGroupId(null);
    activeGroupIndexRef.current = 0;
    browseDirectionRef.current = 1;
    setSelectedPaths(new Set());
    setSelectionAnchor(null);
    setFocusPath(null);
    setComparePathsState([]);
    setKeepPaths(new Set());
    setSyncViewport(DEFAULT_VIEWPORT);
    setFitNativeZoom(null);
    setEnriching(false);
    return true;
  }, []);

  // 仅照片模式监听/扫描，避免视频模式后台占用
  useEffect(() => {
    if (mode !== "photo" || !photoDir) {
      if (mode !== "photo") {
        if (scanTimer.current) {
          clearTimeout(scanTimer.current);
          scanTimer.current = null;
        }
        const gen = ++scanGen.current;
        setPhotos([]);
        setLoading(false);
        setEnriching(false);
        void invoke("cancel_cr3_enrich", { gen }).catch(() => {});
        return;
      }
      setPhotos([]);
      setEnriching(false);
      return;
    }
    scanDirectory(photoDir);

    let unwatchCalled = false;
    let pollTimer: number | null = null;
    let cancelled = false;

    invoke("watch_directory", { dirPath: photoDir }).catch((e) => {
      console.error("监听照片目录失败，改为定时刷新:", e);
      if (cancelled) return;
      notificationOpen({
        type: "warning",
        message: "目录监听失败",
        description: "已改为定时刷新列表，外部增删文件可能稍有延迟。",
        duration: 4,
        key: "photo-watch-fallback",
      });
      pollTimer = window.setInterval(() => {
        if (photoDirRef.current) scanDirectory(photoDirRef.current);
      }, 5000);
    });

    return () => {
      cancelled = true;
      if (pollTimer != null) clearInterval(pollTimer);
      if (!unwatchCalled) {
        unwatchCalled = true;
        invoke("unwatch_directory", { dirPath: photoDir }).catch(console.error);
      }
    };
  }, [mode, photoDir, scanDirectory]);

  useEffect(() => {
    if (mode !== "photo") return;
    const unlisten = listen(
      "file-change",
      (event: {
        payload: { kind: string; dir_path: string; paths: string[] };
      }) => {
        if (event.payload.dir_path !== photoDirRef.current) return;
        // 同路径原地覆盖时列表可能不变，必须主动丢掉前端预览缓存
        for (const p of event.payload.paths) {
          if (/\.cr3$/i.test(p)) invalidateCr3Preview(p);
        }
        scanDirectory(photoDirRef.current);
      },
    );
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [mode, scanDirectory]);

  // 全局撤销栈跨模式共用：不论当前 mode，有 photoDir 就刷新，避免切回才看到变化
  useEffect(() => {
    return onUndoComplete(() => {
      if (photoDirRef.current) scanDirectory(photoDirRef.current);
    });
  }, [scanDirectory]);

  // 仅 path 集合变化时 prune，避免 meta 渐进更新反复跑
  const photosPathsKey = useMemo(
    () => photos.map((p) => p.path).join("\0"),
    [photos],
  );
  useEffect(() => {
    const alive = photosPathsKey
      ? new Set(photosPathsKey.split("\0"))
      : new Set<string>();
    pruneCr3PreviewCache(alive);
    pruneThumbHeavyPaths(alive);
  }, [photosPathsKey]);

  const groups = useMemo(
    () => groupBursts(photos, { deferBurstMerge: enriching }),
    [photos, enriching],
  );

  useEffect(() => {
    if (!groups.length) {
      setActiveGroupId(null);
      return;
    }
    const currentIdx = groups.findIndex((g) => g.id === activeGroupId);
    if (currentIdx >= 0) {
      activeGroupIndexRef.current = currentIdx;
      return;
    }
    // 组 id 可能因首张 path 变化而变：优先落到仍含焦点/锚点/选中/对比项的组；
    // 都不存在时回到原序号附近，避免整组被删后跳回第一组
    const findByPath = (path: string | null | undefined) =>
      path
        ? groups.find((g) => g.photos.some((p) => p.path === path))
        : undefined;
    const next =
      findByPath(focusPath) ??
      findByPath(selectionAnchor) ??
      findByPath([...selectedPaths][0]) ??
      findByPath(comparePaths[0]) ??
      groups[Math.min(activeGroupIndexRef.current, groups.length - 1)];
    setActiveGroupId(next.id);
  }, [
    groups,
    activeGroupId,
    focusPath,
    selectionAnchor,
    selectedPaths,
    comparePaths,
  ]);

  const activeGroup = useMemo(
    () => groups.find((g) => g.id === activeGroupId) ?? null,
    [groups, activeGroupId],
  );

  /** 全部照片按列表顺序拍平，方向键多选/回退定位共用 */
  const flatPhotos = useMemo<FlatPhoto[]>(
    () =>
      groups.flatMap((g) =>
        g.photos.map((p) => ({ path: p.path, groupId: g.id })),
      ),
    [groups],
  );

  /** 鼠标点选也参与浏览方向判断：由旧焦点到新目标的位移推断 */
  const noteDirectionTo = useCallback(
    (path: string) => {
      if (!flatPhotos.length) return;
      const to = flatPhotos.findIndex((p) => p.path === path);
      if (to < 0) return;
      const from = focusPath
        ? flatPhotos.findIndex((p) => p.path === focusPath)
        : -1;
      if (from >= 0 && from !== to) {
        browseDirectionRef.current = to > from ? 1 : -1;
      }
    },
    [flatPhotos, focusPath],
  );

  // Drop selection/compare/anchor for removed files
  useEffect(() => {
    const alive = new Set(photos.map((p) => p.path));
    setSelectedPaths((prev) => {
      const next = new Set([...prev].filter((p) => alive.has(p)));
      return next.size === prev.size ? prev : next;
    });
    setSelectionAnchor((a) => (a && alive.has(a) ? a : null));
    setFocusPath((f) => (f && alive.has(f) ? f : null));
    setComparePathsState((prev) => {
      const next = prev.filter((p) => alive.has(p));
      return next.length === prev.length ? prev : next;
    });
    setKeepPaths((prev) => {
      const next = new Set([...prev].filter((p) => alive.has(p)));
      return next.size === prev.size ? prev : next;
    });
  }, [photos]);

  // 正式对比才保留 keep；对比清空或项被移除时同步裁剪（预览回退不算对比）
  useEffect(() => {
    const inCompare = new Set(comparePaths);
    setKeepPaths((prev) => {
      if (!prev.size) return prev;
      if (!inCompare.size) {
        return prev.size ? new Set() : prev;
      }
      const next = new Set([...prev].filter((p) => inCompare.has(p)));
      return next.size === prev.size ? prev : next;
    });
  }, [comparePaths]);

  const toggleSelect = useCallback(
    (path: string) => {
      noteDirectionTo(path);
      setFocusPath(path);
      // 函数式更新避免快点多选丢状态；锚点在 updater 外设置（StrictMode 双跑 updater 时勿嵌套 setState）
      let nextSnap: Set<string> = new Set();
      let added = false;
      setSelectedPaths((prev) => {
        const next = new Set(prev);
        if (next.has(path)) next.delete(path);
        else {
          next.add(path);
          added = true;
        }
        nextSnap = next;
        return next;
      });
      if (added) {
        setSelectionAnchor(path);
      } else {
        setSelectionAnchor((a) => {
          if (a && nextSnap.has(a)) return a;
          const it = nextSnap.values().next();
          return it.done ? null : it.value;
        });
      }
    },
    [noteDirectionTo],
  );

  const selectOnly = useCallback(
    (path: string) => {
      noteDirectionTo(path);
      setFocusPath(path);
      setSelectionAnchor(path);
      setSelectedPaths(new Set([path]));
    },
    [noteDirectionTo],
  );

  const selectRangeTo = useCallback(
    (toPath: string) => {
      setFocusPath(toPath);
      const flat = flatPhotos.map((p) => p.path);
      const toIdx = flat.indexOf(toPath);
      if (toIdx < 0) {
        selectOnly(toPath);
        return;
      }
      // 锚点须仍在选中集内才作为 Shift 起点
      let fromIdx =
        selectionAnchor && selectedPaths.has(selectionAnchor)
          ? flat.indexOf(selectionAnchor)
          : -1;
      if (fromIdx < 0) {
        fromIdx = flat.findIndex((p) => selectedPaths.has(p));
      }
      if (fromIdx < 0) {
        setSelectionAnchor(toPath);
        setSelectedPaths(new Set([toPath]));
        return;
      }
      const [a, b] = fromIdx <= toIdx ? [fromIdx, toIdx] : [toIdx, fromIdx];
      // ⇧ 范围点选也是浏览方向：删除后沿同一方向预测下一张
      browseDirectionRef.current = toIdx < fromIdx ? -1 : 1;
      // Shift 多选保持原锚点，便于连续扩展；预览跟随新端点（focusPath）
      setSelectedPaths(new Set(flat.slice(a, b + 1)));
    },
    [flatPhotos, selectOnly, selectedPaths, selectionAnchor],
  );

  const clearSelection = useCallback(() => {
    setSelectionAnchor(null);
    setFocusPath(null);
    setSelectedPaths(new Set());
  }, []);

  const selectPaths = useCallback((paths: string[]) => {
    setSelectionAnchor(paths[0] ?? null);
    setFocusPath(paths[0] ?? null);
    setSelectedPaths(new Set(paths));
  }, []);

  const selectAllInGroup = useCallback(() => {
    if (!activeGroup) return;
    const paths = activeGroup.photos.map((p) => p.path);
    setSelectionAnchor(paths[0] ?? null);
    setFocusPath(paths[0] ?? null);
    setSelectedPaths(new Set(paths));
  }, [activeGroup]);

  const focusPhoto = useCallback(
    (path: string, groupId?: string | null) => {
      setFocusPath(path);
      setSelectionAnchor(path);
      setSelectedPaths(new Set([path]));
      // 不清空对比列表，避免方向键浏览时打断对比
      setSyncViewport(DEFAULT_VIEWPORT);
      if (groupId) setActiveGroupId(groupId);
      else {
        const g = groups.find((gr) => gr.photos.some((p) => p.path === path));
        if (g) setActiveGroupId(g.id);
      }
    },
    [groups],
  );

  /** 解析当前导航起点：焦点 → 锚点 → 任一选中 → 对比首张 → 当前组；找不到返回 -1 */
  const resolveFocusIndex = useCallback(
    (flat: FlatPhoto[]) => {
      if (!flat.length) return -1;
      const find = (path: string | null) =>
        path ? flat.findIndex((p) => p.path === path) : -1;
      let idx = find(focusPath);
      if (idx < 0) idx = find(selectionAnchor);
      if (idx < 0 && selectedPaths.size) {
        idx = flat.findIndex((p) => selectedPaths.has(p.path));
      }
      if (idx < 0 && comparePaths.length) idx = find(comparePaths[0]);
      if (idx < 0 && activeGroupId) {
        idx = flat.findIndex((p) => p.groupId === activeGroupId);
      }
      return idx;
    },
    [focusPath, selectionAnchor, selectedPaths, comparePaths, activeGroupId],
  );

  // 特性：←/→ 是「浏览定位」，focusPhoto 会塌成单选；多选靠 ⇧/⌘ + 方向键或点选。
  // 特性：正式对比时对比区仍由 comparePaths 驱动，方向键只改左侧选中/预览，不换对比集。
  const navigatePhoto = useCallback(
    (delta: number) => {
      if (!flatPhotos.length) return;
      browseDirectionRef.current = delta < 0 ? -1 : 1;
      const cur = resolveFocusIndex(flatPhotos);
      // 无起点时落在列表头，不额外位移（与原行为一致）
      const idx =
        cur < 0 ? 0 : Math.max(0, Math.min(flatPhotos.length - 1, cur + delta));
      const next = flatPhotos[idx];
      if (next) focusPhoto(next.path, next.groupId);
    },
    [flatPhotos, resolveFocusIndex, focusPhoto],
  );

  const navigateGroup = useCallback(
    (delta: number) => {
      if (!groups.length) return;
      browseDirectionRef.current = delta < 0 ? -1 : 1;
      let idx = groups.findIndex((g) => g.id === activeGroupId);
      if (idx < 0) idx = 0;
      else idx = Math.max(0, Math.min(groups.length - 1, idx + delta));
      const g = groups[idx];
      if (!g?.photos.length) return;
      setActiveGroupId(g.id);
      focusPhoto(g.photos[0].path, g.id);
    },
    [groups, activeGroupId, focusPhoto],
  );

  /**
   * ⇧/⌘ + ←→：在拍平列表里按一张步进。
   * range：选中集 = 锚点到新焦点（连续，可收缩）；add：只加不减。
   */
  const navigateSelect = useCallback(
    (delta: number, mode: SelectMode) => {
      if (!flatPhotos.length) return;
      browseDirectionRef.current = delta < 0 ? -1 : 1;
      const cur = resolveFocusIndex(flatPhotos);
      const idx =
        cur < 0 ? 0 : Math.max(0, Math.min(flatPhotos.length - 1, cur + delta));
      const target = flatPhotos[idx];
      if (!target) return;
      const moved = target.path !== focusPath;
      setFocusPath(target.path);
      setActiveGroupId(target.groupId);
      // 预览没变（目标仍在选中集内）时保留用户手动缩放
      if (moved) setSyncViewport(DEFAULT_VIEWPORT);

      if (mode === "add") {
        setSelectedPaths((prev) => {
          if (prev.has(target.path)) return prev;
          const next = new Set(prev);
          next.add(target.path);
          return next;
        });
        // 无有效锚点时以新焦点为起点，后续 ⇧ 扩选才有基准
        setSelectionAnchor((a) =>
          a && selectedPaths.has(a) ? a : target.path,
        );
        return;
      }

      const anchorIdx =
        selectionAnchor && selectedPaths.has(selectionAnchor)
          ? flatPhotos.findIndex((p) => p.path === selectionAnchor)
          : -1;
      if (anchorIdx < 0) {
        setSelectionAnchor(target.path);
        setSelectedPaths(new Set([target.path]));
        return;
      }
      const [a, b] = anchorIdx <= idx ? [anchorIdx, idx] : [idx, anchorIdx];
      setSelectedPaths(new Set(flatPhotos.slice(a, b + 1).map((p) => p.path)));
    },
    [
      flatPhotos,
      resolveFocusIndex,
      focusPath,
      selectionAnchor,
      selectedPaths,
      setSyncViewport,
    ],
  );

  /**
   * ⇧/⌘ + ↑↓：按连拍组扩选。
   * range：选中集 = 起点到目标组边界（向下取组末、向上取组首），焦点与边界对齐；
   * add：整组加选，焦点落到该组首张。
   */
  const navigateGroupSelect = useCallback(
    (delta: number, mode: SelectMode) => {
      if (!groups.length || !flatPhotos.length) return;
      browseDirectionRef.current = delta < 0 ? -1 : 1;
      let curGroupIdx = focusPath
        ? groups.findIndex((g) => g.photos.some((p) => p.path === focusPath))
        : -1;
      if (curGroupIdx < 0) {
        curGroupIdx = groups.findIndex((g) => g.id === activeGroupId);
      }
      if (curGroupIdx < 0) curGroupIdx = 0;
      const targetGroupIdx = Math.max(
        0,
        Math.min(groups.length - 1, curGroupIdx + delta),
      );
      const targetGroup = groups[targetGroupIdx];
      if (!targetGroup?.photos.length) return;
      const firstPath = targetGroup.photos[0].path;
      const boundaryPath =
        delta > 0
          ? targetGroup.photos[targetGroup.photos.length - 1].path
          : firstPath;
      setActiveGroupId(targetGroup.id);

      if (mode === "add") {
        if (focusPath !== firstPath) setSyncViewport(DEFAULT_VIEWPORT);
        setFocusPath(firstPath);
        setSelectedPaths((prev) => {
          let next: Set<string> | null = null;
          for (const p of targetGroup.photos) {
            if (prev.has(p.path)) continue;
            next ??= new Set(prev);
            next.add(p.path);
          }
          return next ?? prev;
        });
        setSelectionAnchor((a) => (a && selectedPaths.has(a) ? a : firstPath));
        return;
      }

      // 起点：有效锚点；没有锚点时从当前焦点（或当前组首张）开始连线
      const anchorPath =
        selectionAnchor && selectedPaths.has(selectionAnchor)
          ? selectionAnchor
          : (focusPath ?? groups[curGroupIdx].photos[0]?.path ?? firstPath);
      const anchorIdx = flatPhotos.findIndex((p) => p.path === anchorPath);
      const boundaryIdx = flatPhotos.findIndex((p) => p.path === boundaryPath);
      if (anchorIdx < 0 || boundaryIdx < 0) return;
      if (selectionAnchor !== anchorPath) setSelectionAnchor(anchorPath);
      if (focusPath !== boundaryPath) setSyncViewport(DEFAULT_VIEWPORT);
      setFocusPath(boundaryPath);
      const [a, b] =
        anchorIdx <= boundaryIdx
          ? [anchorIdx, boundaryIdx]
          : [boundaryIdx, anchorIdx];
      setSelectedPaths(new Set(flatPhotos.slice(a, b + 1).map((p) => p.path)));
    },
    [
      groups,
      flatPhotos,
      focusPath,
      activeGroupId,
      selectionAnchor,
      selectedPaths,
      setSyncViewport,
    ],
  );

  /**
   * 删除前调用：以当前焦点为起点，沿最近一次浏览方向预测「下一张看哪张」。
   * 往后翻取焦点之后第一张存活照片，往前翻取之前第一张；
   * 该方向到头时反向兜底。调用方删除完成后选中它，避免跳回第一张。
   */
  const pickSurvivor = useCallback(
    (removed: string[]) => {
      if (!removed.length || !flatPhotos.length) return null;
      const gone = new Set(removed);
      const found = resolveFocusIndex(flatPhotos);
      const cur = found < 0 ? 0 : found;
      // 焦点照片不在删除范围内：原地不动即可
      if (!gone.has(flatPhotos[cur].path)) return flatPhotos[cur];

      const forward = browseDirectionRef.current === 1;
      const scanForward = (from: number) => {
        for (let i = from; i < flatPhotos.length; i++) {
          if (!gone.has(flatPhotos[i].path)) return flatPhotos[i];
        }
        return null;
      };
      const scanBackward = (from: number) => {
        for (let i = from; i >= 0; i--) {
          if (!gone.has(flatPhotos[i].path)) return flatPhotos[i];
        }
        return null;
      };

      if (forward) {
        return scanForward(cur) ?? scanBackward(cur);
      }
      return scanBackward(cur) ?? scanForward(cur);
    },
    [flatPhotos, resolveFocusIndex],
  );

  const toggleCompare = useCallback((path: string) => {
    setComparePathsState((prev) => {
      if (prev.includes(path)) return prev.filter((p) => p !== path);
      if (prev.length >= MAX_COMPARE) {
        tipCompareLimit();
        return prev;
      }
      return [...prev, path];
    });
    setSyncViewport(DEFAULT_VIEWPORT);
  }, []);

  /** 用给定列表重建对比（整表替换，非追加）；工具栏「左侧设为对比」用此接口 */
  const replaceComparePaths = useCallback(
    (paths: string[]) => {
      // 按当前列表顺序截断，避免 Set 迭代顺序导致「取前 9 张」不稳定
      const flatOrder = new Map(
        groups
          .flatMap((g) => g.photos.map((p) => p.path))
          .map((p, i) => [p, i] as const),
      );
      const sorted = [...paths].sort(
        (a, b) => (flatOrder.get(a) ?? 0) - (flatOrder.get(b) ?? 0),
      );
      if (sorted.length > MAX_COMPARE) {
        tipCompareLimit(
          `已选 ${sorted.length} 张，仅取前 ${MAX_COMPARE} 张进行对比。`,
        );
      }
      setComparePathsState(sorted.slice(0, MAX_COMPARE));
      setSyncViewport(DEFAULT_VIEWPORT);
    },
    [groups],
  );

  const updateComparePaths = useCallback((fn: (prev: string[]) => string[]) => {
    setComparePathsState(fn);
  }, []);

  const clearCompare = useCallback(() => {
    // 特性：清除对比即结束对比会话，keep 只服务正式对比，一并清空
    setComparePathsState([]);
    setKeepPaths(new Set());
    setSyncViewport(DEFAULT_VIEWPORT);
  }, []);

  const toggleKeep = useCallback((path: string) => {
    setKeepPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const clearKeep = useCallback(() => {
    setKeepPaths(new Set());
  }, []);

  const resetSyncViewport = useCallback(() => {
    if (fitNativeZoom && fitNativeZoom > 0) {
      setSyncViewport({ scale: fitNativeZoom, x: 0, y: 0 });
    } else {
      setSyncViewport(DEFAULT_VIEWPORT);
    }
  }, [fitNativeZoom]);

  const zoomTo100Percent = useCallback(() => {
    setSyncViewport({ scale: 1, x: 0, y: 0 });
  }, []);

  const effectiveNativeZoom =
    syncViewport.scale > 0 ? syncViewport.scale : (fitNativeZoom ?? 0);
  const zoomPercentLabel =
    effectiveNativeZoom > 0 ? `${Math.round(effectiveNativeZoom * 100)}%` : "—";

  const refresh = useCallback(() => {
    if (photoDirRef.current) scanDirectory(photoDirRef.current);
  }, [scanDirectory]);

  return (
    <PhotoContext.Provider
      value={{
        photoDir,
        setPhotoDir,
        photos,
        groups,
        loading,
        enriching,
        activeGroupId,
        setActiveGroupId,
        activeGroup,
        selectedPaths,
        selectionAnchor,
        focusPath,
        toggleSelect,
        selectOnly,
        selectRangeTo,
        clearSelection,
        selectPaths,
        selectAllInGroup,
        navigatePhoto,
        navigateGroup,
        navigateSelect,
        navigateGroupSelect,
        pickSurvivor,
        comparePaths,
        toggleCompare,
        setComparePaths: replaceComparePaths,
        updateComparePaths,
        clearCompare,
        keepPaths,
        toggleKeep,
        clearKeep,
        syncViewport,
        setSyncViewport,
        resetSyncViewport,
        fitNativeZoom,
        setFitNativeZoom,
        zoomTo100Percent,
        canZoom100: true,
        zoomPercentLabel,
        refresh,
      }}
    >
      {children}
    </PhotoContext.Provider>
  );
}

export function usePhotoContext() {
  const ctx = useContext(PhotoContext);
  if (!ctx)
    throw new Error("usePhotoContext must be used within PhotoProvider");
  return ctx;
}
