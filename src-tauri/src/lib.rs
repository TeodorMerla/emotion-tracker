
#[tauri::command]
fn fetch_latest_release() -> Result<String, String> {
    let url = "https://github.com/TeodorMerla/emotion-tracker/releases/latest/download/latest.json";
    let resp = ureq::get(url)
        .call()
        .map_err(|e| format!("Network error: {}", e))?;
    resp.into_body().read_to_string()
        .map_err(|e| format!("Read error: {}", e))
}

mod lan_sync;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(lan_sync::LanSyncState::default())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            fetch_latest_release,
            lan_sync::start_lan_sync,
            lan_sync::stop_lan_sync,
            lan_sync::set_lan_token,
            lan_sync::list_lan_peers,
            lan_sync::fetch_lan_peer,
            lan_sync::push_lan_peer,
            lan_sync::add_manual_peer,
            lan_sync::get_local_sync_info,
            lan_sync::get_lan_status,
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
