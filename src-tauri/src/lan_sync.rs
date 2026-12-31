use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::State;
use tiny_http::{Header, Method, Response, Server};

const SERVICE_TYPE: &str = "_emotiontracker._tcp.local.";
const SYNC_PORT: u16 = 47831;

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct LanPeer {
    pub name: String,
    pub addr: String,
}

#[derive(Clone, Default)]
pub struct LanSyncState {
    pub peers: Arc<Mutex<HashMap<String, LanPeer>>>,
    pub latest_payload: Arc<Mutex<String>>,
    pub daemon: Arc<Mutex<Option<ServiceDaemon>>>,
    pub running: Arc<AtomicBool>,
    pub sync_token: Arc<Mutex<Option<String>>>,
}

#[tauri::command]
pub fn update_lan_payload(state: State<LanSyncState>, payload: String) {
    if let Ok(mut guard) = state.latest_payload.lock() {
        *guard = payload;
    }
}

#[tauri::command]
pub fn set_lan_token(state: State<LanSyncState>, token: Option<String>) {
    if let Ok(mut guard) = state.sync_token.lock() {
        *guard = token.filter(|t| !t.trim().is_empty());
    }
}

#[tauri::command]
pub fn list_lan_peers(state: State<LanSyncState>) -> Vec<LanPeer> {
    state
        .peers
        .lock()
        .map(|m| m.values().cloned().collect())
        .unwrap_or_default()
}

#[tauri::command]
pub fn stop_lan_sync(state: State<LanSyncState>) -> Result<String, String> {
    state.running.store(false, Ordering::SeqCst);

    if let Ok(mut d) = state.daemon.lock() {
        if let Some(mdns) = d.take() {
            let _ = mdns.shutdown();
        }
    }

    if let Ok(mut map) = state.peers.lock() {
        map.clear();
    }

    Ok("LAN sync stopped".into())
}

#[tauri::command]
pub fn start_lan_sync(state: State<LanSyncState>) -> Result<String, String> {
    if state.running.load(Ordering::SeqCst) {
        return Ok("LAN sync already running".into());
    }

    let hostname = hostname::get()
        .map(|h| h.to_string_lossy().to_string())
        .unwrap_or_else(|_| "emotion-tracker-device".into());
    let clean_host: String = hostname
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let instance_name = format!("et-{}", clean_host);

    let mdns = ServiceDaemon::new().map_err(|e| e.to_string())?;
    let service_info = ServiceInfo::new(
        SERVICE_TYPE,
        &instance_name,
        &format!("{}.local.", instance_name),
        "",
        SYNC_PORT,
        None,
    )
    .map_err(|e| e.to_string())?
    .enable_addr_auto();
    mdns.register(service_info).map_err(|e| e.to_string())?;

    state.running.store(true, Ordering::SeqCst);

    let receiver = mdns.browse(SERVICE_TYPE).map_err(|e| e.to_string())?;
    let peers_map = Arc::clone(&state.peers);
    let running_browse = Arc::clone(&state.running);
    let my_name = instance_name.clone();

    thread::spawn(move || {
        while running_browse.load(Ordering::SeqCst) {
            match receiver.recv_timeout(Duration::from_millis(500)) {
                Ok(ServiceEvent::ServiceResolved(info)) => {
                    let fullname = info.get_fullname().to_string();
                    if fullname.starts_with(&my_name) {
                        continue;
                    }
                    if let Some(ip) = info.get_addresses().iter().next() {
                        let addr = format!("http://{}:{}", ip, info.get_port());
                        let name = fullname
                            .split('.')
                            .next()
                            .unwrap_or("Peer")
                            .trim_start_matches("et-")
                            .to_string();
                        if let Ok(mut map) = peers_map.lock() {
                            map.insert(fullname, LanPeer { name, addr });
                        }
                    }
                }
                Ok(ServiceEvent::ServiceRemoved(_, fullname)) => {
                    if let Ok(mut map) = peers_map.lock() {
                        map.remove(&fullname);
                    }
                }
                Ok(_) => {}
                Err(_) => {}
            }
        }
    });

    if let Ok(mut d) = state.daemon.lock() {
        *d = Some(mdns);
    }

    let payload_arc = Arc::clone(&state.latest_payload);
    let token_arc = Arc::clone(&state.sync_token);
    let running_http = Arc::clone(&state.running);
    thread::spawn(move || {
        let Ok(server) = Server::http(format!("0.0.0.0:{}", SYNC_PORT)) else {
            running_http.store(false, Ordering::SeqCst);
            return;
        };
        while running_http.load(Ordering::SeqCst) {
            match server.recv_timeout(Duration::from_millis(500)) {
                Ok(Some(request)) => {
                    if request.method() == &Method::Get && request.url().starts_with("/sync") {
                        let required_token = token_arc.lock().ok().and_then(|t| t.clone());
                        if let Some(expected) = required_token {
                            let header_ok = request.headers().iter().any(|h| {
                                h.field.equiv("X-Sync-Token") && h.value.as_str() == expected
                            });
                            let query_ok = request
                                .url()
                                .split("token=")
                                .nth(1)
                                .map(|v| v.split('&').next().unwrap_or("") == expected)
                                .unwrap_or(false);
                            if !header_ok && !query_ok {
                                let _ = request.respond(
                                    Response::from_string("unauthorized").with_status_code(401),
                                );
                                continue;
                            }
                        }

                        let body = payload_arc
                            .lock()
                            .map(|s| s.clone())
                            .unwrap_or_else(|_| "{}".into());
                        let mut resp = Response::from_string(body);
                        if let Ok(h) = Header::from_bytes("Content-Type", "application/json") {
                            resp.add_header(h);
                        }
                        let _ = request.respond(resp);
                    } else {
                        let _ = request.respond(Response::from_string("ok").with_status_code(200));
                    }
                }
                Ok(None) => {}
                Err(_) => break,
            }
        }
    });

    Ok(format!("Listening on port {}", SYNC_PORT))
}
