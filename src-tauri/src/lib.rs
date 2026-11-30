mod cr3;
mod export;
mod ffmpeg;
mod find_proxy;
mod fs;
mod menu;
mod native_video;
mod sync;

// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(fs::WatcherManager::new())
        .manage(find_proxy::FindProxyManager::new())
        .manage(export::ExportManager::new())
        .manage(sync::SyncManager::new())
        .setup(|app| {
            menu::setup(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            fs::read_directory_files,
            fs::is_file_exists,
            fs::read_lut_file,
            fs::watch_directory,
            fs::unwatch_directory,
            fs::list_watching_directories,
            fs::move_file,
            fs::open_in_photoshop,
            find_proxy::find_proxy_directory,
            find_proxy::cancel_find_proxy_directory,
            ffmpeg::convert_proxy_to_4ch,
            ffmpeg::get_video_info,
            native_video::native_video_attach,
            native_video::native_video_detach,
            native_video::native_video_set_frame,
            native_video::native_video_load,
            native_video::native_video_play,
            native_video::native_video_pause,
            native_video::native_video_seek,
            native_video::native_video_set_volume,
            native_video::native_video_set_muted,
            native_video::native_video_unload,
            native_video::native_video_get_state,
            native_video::native_video_set_lut,
            native_video::native_video_set_lut_intensity,
            native_video::native_video_recover_from_lut_error,
            native_video::native_video_clear_lut,
            export::scan_card_media,
            export::check_export_space,
            export::check_export_space_uniform,
            export::detect_export_conflicts,
            export::start_export,
            export::cancel_export,
            export::get_today_date_folder,
            sync::plan_folder_sync,
            sync::start_folder_sync,
            sync::cancel_folder_sync,
            cr3::scan_cr3_directory,
            cr3::list_cr3_directory,
            cr3::enrich_cr3_directory,
            cr3::cancel_cr3_enrich,
            cr3::get_cr3_preview,
            cr3::get_cr3_raw_preview,
            cr3::cleanup_photo_preview_cache,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
