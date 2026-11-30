import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { Button, notificationOpen } from "animal-island-ui";
import {
  MdDelete,
  MdStar,
  MdSelectAll,
  MdDeselect,
  MdZoomOutMap,
  MdZoomIn,
  MdCompare,
} from "react-icons/md";
import { isAppDialogOpen } from "../utils/isAppDialogOpen";
import { MAX_COMPARE, usePhotoContext, type SelectMode } from "./PhotoContext";
import { deletePhotos, starPhotos, PartialMoveError } from "./useMovePhoto";
import "./PhotoToolbar.css";

const tipMoveFailed = (err: unknown) => {
  notificationOpen({
    type: "error",
    message: "操作未全部完成",
    description: err instanceof Error ? err.message : String(err),
    duration: 4,
    key: "photo-move-failed",
  });
};

export default function PhotoToolbar() {
  const {
    groups,
    selectedPaths,
    focusPath,
    clearSelection,
    selectPaths,
    selectOnly,
    selectAllInGroup,
    activeGroup,
    setActiveGroupId,
    comparePaths,
    clearCompare,
    setComparePaths,
    updateComparePaths,
    keepPaths,
    clearKeep,
    toggleKeep,
    resetSyncViewport,
    zoomTo100Percent,
    canZoom100,
    zoomPercentLabel,
    refresh,
    navigatePhoto,
    navigateGroup,
    navigateSelect,
    navigateGroupSelect,
    pickSurvivor,
  } = usePhotoContext();

  const movingRef = useRef(false);
  /** 删除期间用户可能继续用方向键浏览，完成后要尊重新的焦点 */
  const focusPathRef = useRef(focusPath);
  useLayoutEffect(() => {
    focusPathRef.current = focusPath;
  }, [focusPath]);
  const selected = [...selectedPaths];
  const keepList = [...keepPaths];
  const multiSelect = selected.length > 1;
  const canKeep = keepList.length > 0 || selected.length === 1;
  const compareRejects = comparePaths.filter((p) => !keepPaths.has(p));
  const canDeleteCompareRejects =
    keepList.length > 0 && compareRejects.length > 0;

  // 选中项是否全部落在同一个连拍组内：是则提供「保留选中、删除组内其余」
  const selectionGroup = useMemo(() => {
    const first = selectedPaths.values().next().value;
    if (!first) return null;
    const group = groups.find((g) => g.photos.some((p) => p.path === first));
    if (!group) return null;
    const inGroup = new Set(group.photos.map((p) => p.path));
    for (const p of selectedPaths) {
      if (!inGroup.has(p)) return null;
    }
    return group;
  }, [groups, selectedPaths]);

  const groupOthers = useMemo(
    () =>
      selectionGroup
        ? selectionGroup.photos
            .filter((p) => !selectedPaths.has(p.path) && !keepPaths.has(p.path))
            .map((p) => p.path)
        : [],
    [selectionGroup, selectedPaths, keepPaths],
  );

  /** 同组内被对比区标记「保留」、因此跳过的张数 */
  const groupKeptOthers = useMemo(
    () =>
      selectionGroup
        ? selectionGroup.photos.filter(
            (p) => !selectedPaths.has(p.path) && keepPaths.has(p.path),
          ).length
        : 0,
    [selectionGroup, selectedPaths, keepPaths],
  );

  /** 本次会一并移出对比区（未勾选保留）的张数 */
  const groupOthersInCompare = useMemo(
    () => groupOthers.filter((p) => comparePaths.includes(p)).length,
    [groupOthers, comparePaths],
  );

  const groupOthersTitle = useMemo(() => {
    if (!groupOthers.length) return "";
    const othersTotal = groupOthers.length + groupKeptOthers;
    const parts = [
      `只保留左侧选中的 ${selected.length} 张；同组其余共 ${othersTotal} 张`,
    ];
    if (groupKeptOthers) {
      parts.push(
        `把未勾选保留的 ${groupOthers.length} 张移到 deleted，跳过对比区勾选保留的 ${groupKeptOthers} 张`,
      );
    } else {
      parts.push("全部移到 deleted");
    }
    if (groupOthersInCompare) {
      parts.push(`其中 ${groupOthersInCompare} 张会移出对比区`);
    }
    parts.push("可 ⌘Z 撤销");
    return `${parts.join("；")}。`;
  }, [
    groupOthers.length,
    groupKeptOthers,
    groupOthersInCompare,
    selected.length,
  ]);

  const onKeep = useCallback(async () => {
    // 对比区勾选优先；否则保留左边当前单张（移到 starred）
    const fromKeep = keepList.length > 0;
    const targets = fromKeep ? keepList : selected.length === 1 ? selected : [];
    if (!targets.length || movingRef.current) return;
    movingRef.current = true;
    try {
      await starPhotos(targets);
      const gone = new Set(targets);
      updateComparePaths((prev) => prev.filter((p) => !gone.has(p)));
      clearKeep();
      clearSelection();
    } catch (e) {
      tipMoveFailed(e);
      if (e instanceof PartialMoveError) {
        const failed = new Set(e.failed);
        updateComparePaths((prev) =>
          prev.filter((p) => !targets.includes(p) || failed.has(p)),
        );
        if (fromKeep) {
          clearKeep();
          for (const p of e.failed) toggleKeep(p);
        } else {
          selectPaths(e.failed);
        }
      }
    } finally {
      movingRef.current = false;
      refresh();
    }
  }, [
    keepList,
    selected,
    updateComparePaths,
    clearKeep,
    clearSelection,
    selectPaths,
    toggleKeep,
    refresh,
  ]);

  const onDelete = useCallback(async () => {
    if (!selected.length || movingRef.current) return;
    // 删除前先算好落点：删完选中项不会塌回第一张
    const survivor = pickSurvivor(selected);
    movingRef.current = true;
    try {
      await deletePhotos(selected);
      const gone = new Set(selected);
      updateComparePaths((prev) => prev.filter((p) => !gone.has(p)));
      const currentFocus = focusPathRef.current;
      if (currentFocus && !gone.has(currentFocus)) {
        // 删除期间已自行导航到存活照片：保留用户选择
        selectOnly(currentFocus);
      } else if (survivor) {
        selectOnly(survivor.path);
        setActiveGroupId(survivor.groupId);
      } else {
        clearSelection();
      }
    } catch (e) {
      tipMoveFailed(e);
      // 部分失败：只保留失败项；其它意外错误保留原选中便于重试
      if (e instanceof PartialMoveError) {
        const failed = new Set(e.failed);
        updateComparePaths((prev) =>
          prev.filter((p) => !selected.includes(p) || failed.has(p)),
        );
        selectPaths(e.failed);
      }
    } finally {
      movingRef.current = false;
      refresh();
    }
  }, [
    selected,
    pickSurvivor,
    updateComparePaths,
    selectOnly,
    setActiveGroupId,
    clearSelection,
    selectPaths,
    refresh,
  ]);

  /** 只保留左侧当前同组选中项，把同组其余照片移到 deleted */
  const onDeleteGroupOthers = useCallback(async () => {
    if (!groupOthers.length || movingRef.current) return;
    movingRef.current = true;
    try {
      await deletePhotos(groupOthers);
      const gone = new Set(groupOthers);
      updateComparePaths((prev) => prev.filter((p) => !gone.has(p)));
      // 保留原选中与焦点：预览停在留下的照片上
    } catch (e) {
      tipMoveFailed(e);
      // 部分失败时失败项仍在组内，按钮可再点重试；不打断当前选中
      if (e instanceof PartialMoveError) {
        const failed = new Set(e.failed);
        // 已成功搬走的照片要从对比区移除，失败项保留
        updateComparePaths((prev) =>
          prev.filter((p) => !groupOthers.includes(p) || failed.has(p)),
        );
      }
    } finally {
      movingRef.current = false;
      refresh();
    }
  }, [groupOthers, updateComparePaths, refresh]);

  /** 删除对比区未勾选的图；勾选的留在原位，不进 starred */
  const onDeleteCompareRejects = useCallback(async () => {
    if (!canDeleteCompareRejects || movingRef.current) return;
    const toDelete = comparePaths.filter((p) => !keepPaths.has(p));
    if (!toDelete.length) return;
    movingRef.current = true;
    try {
      await deletePhotos(toDelete);
      // 对比区只留下勾选要留的；保留 keep，便于立刻 Enter /「移到 starred」
      setComparePaths(keepList);
    } catch (e) {
      tipMoveFailed(e);
      if (e instanceof PartialMoveError) {
        const failed = new Set(e.failed);
        setComparePaths([
          ...keepList,
          ...toDelete.filter((p) => failed.has(p)),
        ]);
      }
    } finally {
      movingRef.current = false;
      refresh();
    }
  }, [
    canDeleteCompareRejects,
    comparePaths,
    keepPaths,
    keepList,
    setComparePaths,
    refresh,
  ]);

  useEffect(() => {
    const handler = async (e: KeyboardEvent) => {
      const isArrow =
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown";
      const withModifier = e.shiftKey || e.metaKey;
      // 带修饰键的方向键是连续扩选，允许按住重复；其余按键保持防抖
      if (e.repeat && !(isArrow && withModifier)) return;
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || el?.isContentEditable) {
        return;
      }
      // LazyThumb 也是 <button>：点选后焦点常在缩略图上，全局 ←→/Enter 仍须可用。
      // 其它 BUTTON（工具栏 / Header 等）：Enter/空格/方向键走原生，勿抢全局导航。
      if (tag === "BUTTON" && el) {
        const isThumb = !!el.closest(".photo-thumb");
        if (isThumb && e.key === " ") {
          e.preventDefault();
          return;
        }
        if (
          !isThumb &&
          (e.key === "Enter" ||
            e.key === " " ||
            e.key === "ArrowLeft" ||
            e.key === "ArrowRight" ||
            e.key === "ArrowUp" ||
            e.key === "ArrowDown")
        ) {
          return;
        }
      }
      if (isAppDialogOpen()) return;

      // ⇧ = 范围扩选；⌘ = 逐张/整组加选；无修饰 = 浏览并塌成单选
      const mod = e.metaKey;
      const selectMode: SelectMode = e.shiftKey ? "range" : "add";
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        if (e.shiftKey || mod) navigateSelect(-1, selectMode);
        else navigatePhoto(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        if (e.shiftKey || mod) navigateSelect(1, selectMode);
        else navigatePhoto(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (e.shiftKey || mod) navigateGroupSelect(-1, selectMode);
        else navigateGroup(-1);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (e.shiftKey || mod) navigateGroupSelect(1, selectMode);
        else navigateGroup(1);
      } else if (e.key === "Escape") {
        if (selectedPaths.size || comparePaths.length || keepPaths.size) {
          e.preventDefault();
          clearSelection();
          clearKeep();
          clearCompare();
        }
      } else if (
        e.key === "Enter" &&
        (keepPaths.size > 0 || selectedPaths.size === 1)
      ) {
        e.preventDefault();
        await onKeep();
      } else if (
        (e.key === "Delete" || e.key === "Backspace") &&
        selectedPaths.size
      ) {
        e.preventDefault();
        await onDelete();
      } else if (e.metaKey && e.key.toLowerCase() === "a" && activeGroup) {
        e.preventDefault();
        selectAllInGroup();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    selectedPaths,
    comparePaths.length,
    keepPaths,
    clearSelection,
    clearKeep,
    clearCompare,
    onKeep,
    onDelete,
    activeGroup,
    selectAllInGroup,
    navigatePhoto,
    navigateGroup,
    navigateSelect,
    navigateGroupSelect,
  ]);

  return (
    <div className="photo-toolbar">
      <div className="photo-toolbar-info">
        左侧选中 <strong>{selected.length}</strong>
        {multiSelect && (
          <span className="photo-toolbar-compare">（可批量删除）</span>
        )}
        <span className="photo-toolbar-compare">
          · 对比区勾选保留 <strong>{keepList.length}</strong>
        </span>
        <span className="photo-toolbar-compare">
          · 对比中 {comparePaths.length}/{MAX_COMPARE}
          {comparePaths.length >= MAX_COMPARE ? "（已满）" : ""}
        </span>
        <span
          className="photo-toolbar-zoom"
          title="相对屏幕物理像素的放大倍率（100% = 1:1）"
        >
          · 缩放 <strong>{zoomPercentLabel}</strong>
        </span>
      </div>
      <div className="photo-toolbar-actions">
        <Button size="small" onClick={selectAllInGroup} disabled={!activeGroup}>
          <MdSelectAll style={{ marginRight: 4 }} />
          全选组
        </Button>
        <Button
          size="small"
          onClick={() => {
            clearSelection();
            clearKeep();
          }}
          disabled={!selected.length && !keepList.length}
        >
          <MdDeselect style={{ marginRight: 4 }} />
          清除勾选
        </Button>
        <Button
          size="small"
          onClick={() => setComparePaths(selected)}
          disabled={!selected.length}
          title="用左侧选中重建对比区"
        >
          <MdCompare style={{ marginRight: 4 }} />
          左侧设为对比
        </Button>
        <Button
          size="small"
          onClick={clearCompare}
          disabled={!comparePaths.length}
        >
          清除对比
        </Button>
        <Button size="small" onClick={resetSyncViewport} title="恢复为适应窗口">
          <MdZoomOutMap style={{ marginRight: 4 }} />
          重置缩放
        </Button>
        <Button
          size="small"
          onClick={zoomTo100Percent}
          disabled={!canZoom100}
          title="实际像素 1:1（1 图像像素 = 1 屏幕物理像素）"
        >
          <MdZoomIn style={{ marginRight: 4 }} />
          100%
        </Button>
        <Button
          size="small"
          className="btn-danger"
          onClick={onDeleteCompareRejects}
          disabled={!canDeleteCompareRejects}
          title="删除对比区里未勾选的照片；已勾选的留在原文件夹，不会移到 starred"
        >
          <MdDelete style={{ marginRight: 4 }} />
          删除对比未选
          {canDeleteCompareRejects ? ` (${compareRejects.length})` : ""}
        </Button>
        {groupOthers.length > 0 && (
          <Button
            size="small"
            className="btn-danger"
            onClick={onDeleteGroupOthers}
            title={groupOthersTitle}
          >
            <MdDelete style={{ marginRight: 4 }} />
            删除组内其他 ({groupOthers.length})
          </Button>
        )}
        <Button
          type="primary"
          size="small"
          onClick={onKeep}
          disabled={!canKeep}
          title={
            keepList.length
              ? "把对比区勾选的照片移到 starred"
              : "把当前左侧单张移到 starred"
          }
        >
          <MdStar style={{ marginRight: 4 }} />
          {keepList.length > 0
            ? `移到 starred (${keepList.length})`
            : "移到 starred"}
        </Button>
        <Button
          size="small"
          className="btn-danger"
          onClick={onDelete}
          disabled={!selected.length}
          title="删除的是左侧列表里选中的照片，不是对比区勾选"
        >
          <MdDelete style={{ marginRight: 4 }} />
          删除左侧选中
        </Button>
      </div>
    </div>
  );
}
