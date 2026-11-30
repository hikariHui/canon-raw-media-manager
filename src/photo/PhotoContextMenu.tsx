import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { notificationOpen } from "animal-island-ui";
import { MdOpenInNew } from "react-icons/md";
import "./PhotoContextMenu.css";

interface MenuState {
  x: number;
  y: number;
  paths: string[];
}

interface PhotoContextMenuValue {
  /** 在鼠标位置弹出照片右键菜单；paths 为要操作的文件 */
  openMenu: (e: React.MouseEvent, paths: string[]) => void;
}

const PhotoContextMenuContext = createContext<PhotoContextMenuValue | null>(
  null,
);

export function usePhotoContextMenu() {
  const ctx = useContext(PhotoContextMenuContext);
  if (!ctx)
    throw new Error(
      "usePhotoContextMenu must be used within PhotoContextMenuProvider",
    );
  return ctx;
}

const VIEWPORT_PAD = 8;

export function PhotoContextMenuProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = useCallback(() => setMenu(null), []);

  const openMenu = useCallback((e: React.MouseEvent, paths: string[]) => {
    e.preventDefault();
    e.stopPropagation();
    if (!paths.length) return;
    setPos(null);
    setMenu({ x: e.clientX, y: e.clientY, paths });
  }, []);

  // 菜单打开期间：点外面关闭；任意按键先关菜单（吞掉该次按键，避免误触删除等快捷键）
  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // 吞掉该次按键：stopPropagation 挡全局快捷键，preventDefault 挡焦点按钮的原生激活（Enter/空格）
      e.stopPropagation();
      e.preventDefault();
      close();
    };
    const onScroll = () => close();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [menu, close]);

  // 实测菜单尺寸后夹进视口，避免贴边溢出
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    const rect = el.getBoundingClientRect();
    const left = Math.max(
      VIEWPORT_PAD,
      Math.min(menu.x, window.innerWidth - rect.width - VIEWPORT_PAD),
    );
    const top = Math.max(
      VIEWPORT_PAD,
      Math.min(menu.y, window.innerHeight - rect.height - VIEWPORT_PAD),
    );
    setPos({ left, top });
  }, [menu]);

  const openInPhotoshop = useCallback(
    async (paths: string[]) => {
      close();
      try {
        await invoke("open_in_photoshop", { paths });
      } catch (e) {
        notificationOpen({
          type: "error",
          message: "打开 Photoshop 失败",
          description: e instanceof Error ? e.message : String(e),
          duration: 5,
          key: "photo-ps-open-failed",
        });
      }
    },
    [close],
  );

  const value = useMemo(() => ({ openMenu }), [openMenu]);

  return (
    <PhotoContextMenuContext.Provider value={value}>
      {children}
      {menu && (
        <div
          ref={menuRef}
          className="photo-context-menu"
          role="menu"
          style={{
            left: pos?.left ?? menu.x,
            top: pos?.top ?? menu.y,
            visibility: pos ? "visible" : "hidden",
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            className="photo-context-menu-item"
            onClick={() => void openInPhotoshop(menu.paths)}
          >
            <MdOpenInNew className="photo-context-menu-icon" />
            {menu.paths.length > 1
              ? `在 Photoshop 中打开（${menu.paths.length} 张）`
              : "在 Photoshop 中打开"}
          </button>
        </div>
      )}
    </PhotoContextMenuContext.Provider>
  );
}
