// 文件系统相关操作
use notify::{Config, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::Path;
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

#[tauri::command]
pub fn read_directory_files(dir_path: String) -> Result<Vec<String>, String> {
    // 检查路径是否为空
    if dir_path.is_empty() {
        return Err("路径不能为空".to_string());
    }

    // 检查路径是否存在
    let path = std::path::Path::new(&dir_path);
    if !path.exists() {
        return Err(format!("路径不存在: {}", dir_path));
    }

    // 只列文件，排除 deleted/starred 等子目录路径（与 scan_cr3 的 is_file 过滤一致）
    let files: Vec<String> = std::fs::read_dir(&dir_path)
        .map_err(|e| format!("读取目录失败: {}", e))?
        .filter_map(|entry| {
            let entry = entry.ok()?;
            let p = entry.path();
            if p.is_file() {
                Some(p.display().to_string())
            } else {
                None
            }
        })
        .collect();

    Ok(files)
}

#[tauri::command]
pub fn is_file_exists(file_path: String) -> Result<bool, String> {
    let path = Path::new(&file_path);
    Ok(path.exists())
}

/// 读取用户选择的 .cube 文件；限制格式和大小，避免把任意大文件读进 WebView。
#[tauri::command]
pub async fn read_lut_file(file_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        const MAX_LUT_BYTES: u64 = 64 * 1024 * 1024;

        let path = Path::new(&file_path);
        let is_cube = path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("cube"));
        if !is_cube {
            return Err("仅支持 .cube 格式的 3D LUT".to_string());
        }

        let file = std::fs::File::open(path).map_err(|e| format!("打开 LUT 文件失败: {}", e))?;
        let metadata = file
            .metadata()
            .map_err(|e| format!("无法读取 LUT 文件信息: {}", e))?;
        if !metadata.is_file() {
            return Err("LUT 路径不是文件".to_string());
        }
        if metadata.len() > MAX_LUT_BYTES {
            return Err("LUT 文件过大（最大支持 64 MB）".to_string());
        }

        // 在同一文件对象上限制实际读取量，避免 metadata 后文件继续增长而绕过上限。
        let mut bytes = Vec::with_capacity(metadata.len().min(MAX_LUT_BYTES) as usize);
        file.take(MAX_LUT_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读取 LUT 文件失败: {}", e))?;
        if bytes.len() as u64 > MAX_LUT_BYTES {
            return Err("LUT 文件过大（最大支持 64 MB）".to_string());
        }
        String::from_utf8(bytes).map_err(|e| format!("LUT 文件不是有效的 UTF-8: {}", e))
    })
    .await
    .map_err(|e| format!("LUT 读取任务失败: {}", e))?
}

#[derive(Clone, Serialize)]
struct FileChangeEvent {
    /// 事件类型
    kind: String,
    /// 目录路径
    dir_path: String,
    /// 文件路径
    paths: Vec<String>,
}

// 用于管理所有活动的监听器
pub struct WatcherManager {
    // key: 目录路径, value: 停止信号发送器
    watchers: Arc<Mutex<HashMap<String, Sender<()>>>>,
}
impl WatcherManager {
    pub fn new() -> Self {
        Self {
            watchers: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

#[tauri::command]
pub fn watch_directory(
    app_handle: AppHandle,
    watcher_manager: State<WatcherManager>,
    dir_path: String,
) -> Result<String, String> {
    let path = Path::new(&dir_path);

    if !path.exists() {
        return Err("目录不存在".to_string());
    }

    // 检查是否已经在监听这个目录。
    // 搁置：StrictMode 双挂载 / 快速切目录时，旧 unwatch 尚未摘掉会误报「已在监听」，
    // 前端降级 5s 轮询。完整修法需幂等 watch 或 watch-disconnected 重连，暂不改语义。
    {
        let watchers = watcher_manager.watchers.lock().unwrap();
        if watchers.contains_key(&dir_path) {
            return Err("该目录已经在监听中".to_string());
        }
    }

    // 创建文件系统事件通道
    let (event_tx, event_rx) = channel();
    // 创建停止信号通道
    let (stop_tx, stop_rx) = channel::<()>();

    // 创建监听器
    let mut watcher =
        RecommendedWatcher::new(event_tx, Config::default()).map_err(|e| e.to_string())?;

    // 特性：NonRecursive。与 read_directory_files / scan_cr3_directory 一致只处理顶层，
    // 勿改回 Recursive（否则子目录变更会触发重扫，但列表仍扫不到）。
    watcher
        .watch(path, RecursiveMode::NonRecursive)
        .map_err(|e| e.to_string())?;

    // 保存停止信号发送器
    {
        let mut watchers = watcher_manager.watchers.lock().unwrap();
        watchers.insert(dir_path.clone(), stop_tx);
    }

    let dir_path_clone = dir_path.clone();
    let watchers_clone = watcher_manager.watchers.clone();

    // 在后台线程中处理文件系统事件
    std::thread::spawn(move || {
        let _watcher = watcher; // 保持 watcher 存活

        loop {
            // 使用 recv_timeout 来定期检查停止信号
            match event_rx.recv_timeout(std::time::Duration::from_millis(100)) {
                Ok(res) => match res {
                    Ok(event) => {
                        let file_event = FileChangeEvent {
                            kind: format!("{:?}", event.kind),
                            dir_path: dir_path_clone.clone(),
                            paths: event
                                .paths
                                .iter()
                                .map(|p| p.display().to_string())
                                .collect(),
                        };
                        println!(
                            "文件事件: kind={}, paths={:?}",
                            file_event.kind, file_event.paths
                        );
                        let _ = app_handle.emit("file-change", file_event);
                    }
                    Err(e) => {
                        eprintln!("监听错误: {:?}", e);
                    }
                },
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    // 超时，检查是否收到停止信号
                    if stop_rx.try_recv().is_ok() {
                        println!("停止监听目录: {}", dir_path_clone);
                        // 清理 watcher 记录
                        let mut watchers = watchers_clone.lock().unwrap();
                        watchers.remove(&dir_path_clone);
                        break;
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    // 搁置：运行中断开时前端无感知、不会自动重连（仅首次 invoke 失败才轮询）。
                    println!("事件通道断开，停止监听: {}", dir_path_clone);
                    let mut watchers = watchers_clone.lock().unwrap();
                    watchers.remove(&dir_path_clone);
                    break;
                }
            }
        }
    });

    Ok(format!("开始监听目录: {}", dir_path))
}

#[tauri::command]
pub fn unwatch_directory(
    watcher_manager: State<WatcherManager>,
    dir_path: String,
) -> Result<String, String> {
    let mut watchers = watcher_manager.watchers.lock().unwrap();

    if let Some(stop_tx) = watchers.remove(&dir_path) {
        // 发送停止信号
        stop_tx.send(()).map_err(|e| e.to_string())?;
        Ok(format!("已停止监听目录: {}", dir_path))
    } else {
        Err("该目录没有在监听中".to_string())
    }
}

#[tauri::command]
pub fn list_watching_directories(watcher_manager: State<WatcherManager>) -> Vec<String> {
    let watchers = watcher_manager.watchers.lock().unwrap();
    watchers.keys().cloned().collect()
}

/// 用 Adobe Photoshop 打开指定文件。
/// macOS 走 `open -b com.adobe.Photoshop`，按 bundle id 定位，不依赖具体年份版本名。
#[tauri::command]
pub fn open_in_photoshop(paths: Vec<String>) -> Result<(), String> {
    if paths.is_empty() {
        return Err("没有要打开的文件".to_string());
    }
    for p in &paths {
        if !Path::new(p).is_file() {
            return Err(format!("文件不存在: {}", p));
        }
    }

    #[cfg(target_os = "macos")]
    {
        // open 本身立即返回，output() 只为拿到「未安装 PS」等启动错误
        let output = std::process::Command::new("open")
            .arg("-b")
            .arg("com.adobe.Photoshop")
            .arg("--")
            .args(&paths)
            .output()
            .map_err(|e| format!("启动 Photoshop 失败: {}", e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            if stderr.contains("Unable to find application") {
                return Err("未找到 Adobe Photoshop，请先安装".to_string());
            }
            return Err(format!("打开 Photoshop 失败: {}", stderr.trim()));
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        Err("用 Photoshop 打开目前仅支持 macOS".to_string())
    }
}

/// 移动文件到目标位置
#[tauri::command]
pub fn move_file(
    source_path: String,
    destination_path: String,
    overwrite: bool,
) -> Result<String, String> {
    let source = Path::new(&source_path);
    let destination = Path::new(&destination_path);

    // 检查源文件是否存在
    if !source.exists() {
        return Err(format!("源文件不存在: {}", source_path));
    }

    // 检查源路径是否是文件（不是目录）
    if !source.is_file() {
        return Err(format!("源路径不是文件: {}", source_path));
    }

    // 如果目标文件已存在且不允许覆盖
    if destination.exists() && !overwrite {
        return Err(format!("目标文件已存在: {}", destination_path));
    }

    // 确保目标目录存在
    if let Some(parent) = destination.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {}", e))?;
        }
    }

    // 尝试使用 rename（快速，但可能跨文件系统失败）
    match std::fs::rename(&source, &destination) {
        Ok(_) => Ok(format!(
            "文件移动成功: {} -> {}",
            source_path, destination_path
        )),
        Err(e) => {
            // 如果 rename 失败（通常是跨文件系统），使用 copy + remove
            if e.raw_os_error() == Some(18) || e.kind() == std::io::ErrorKind::CrossesDevices {
                std::fs::copy(&source, &destination).map_err(|e| format!("复制文件失败: {}", e))?;
                std::fs::remove_file(&source).map_err(|e| format!("删除源文件失败: {}", e))?;
                Ok(format!(
                    "文件移动成功（跨文件系统）: {} -> {}",
                    source_path, destination_path
                ))
            } else {
                Err(format!("移动文件失败: {}", e))
            }
        }
    }
}
