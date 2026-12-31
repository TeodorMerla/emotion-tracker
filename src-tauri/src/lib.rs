mod lan_sync;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(lan_sync::LanSyncState::default())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            lan_sync::start_lan_sync,
            lan_sync::stop_lan_sync,
            lan_sync::set_lan_token,
            lan_sync::list_lan_peers,
            lan_sync::update_lan_payload
        ])
        .setup(|app| {
            #[cfg(desktop)]
            app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
