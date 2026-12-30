use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::thread;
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
    pub running: Arc<Mutex<bool>>,
}

#[tauri::command]
pub fn update_lan_payload(state: State<LanSyncState>, payload: String) {
    if let Ok(mut guard) = state.latest_payload.lock() {
        *guard = payload;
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
pub fn start_lan_sync(state: State<LanSyncState>) -> Result<String, String> {
    {
        let running = state.running.lock().map_err(|e| e.to_string())?;
        if *running {
            return Ok("LAN sync already running".into());
        }
    }

    let hostname = hostname::get()
        .map(|h| h.to_string_lossy().to_string())
        .unwrap_or_else(|_| "emotion-tracker-device".into());
    let clean_host: String = hostname
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let instance_name = format!("et-{}", clean_host);

    // Start mDNS broadcast & listener automatically in background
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

    {
        let mut running = state.running.lock().map_err(|e| e.to_string())?;
        *running = true;
    }

    let receiver = mdns.browse(SERVICE_TYPE).map_err(|e| e.to_string())?;
    let peers_map = Arc::clone(&state.peers);
    let my_name = instance_name.clone();

    thread::spawn(move || {
        while let Ok(event) = receiver.recv() {
            match event {
                ServiceEvent::ServiceResolved(info) => {
                    let fullname = info.get_fullname().to_string();
                    if fullname.starts_with(&my_name) {
                        continue; // Ignore self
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
                ServiceEvent::ServiceRemoved(_, fullname) => {
                    if let Ok(mut map) = peers_map.lock() {
                        map.remove(&fullname);
                    }
                }
                _ => {}
            }
        }
    });

    if let Ok(mut d) = state.daemon.lock() {
        *d = Some(mdns);
    }

    // Start lightweight HTTP endpoint so peers can pull our JSON snapshot
    let payload_arc = Arc::clone(&state.latest_payload);
    thread::spawn(move || {
        let Ok(server) = Server::http(format!("0.0.0.0:{}", SYNC_PORT)) else {
            return;
        };
        for request in server.incoming_requests() {
            if request.method() == &Method::Get && request.url() == "/sync" {
                let body = payload_arc
                    .lock()
                    .map(|s| s.clone())
                    .unwrap_or_else(|_| "{}".into());
                let mut resp = Response::from_string(body);
                if let Ok(h) = Header::from_bytes("Content-Type", "application/json") {
                    resp.add_header(h);
                }
                if let Ok(h) = Header::from_bytes("Access-Control-Allow-Origin", "*") {
                    resp.add_header(h);
                }
                let _ = request.respond(resp);
            } else {
                let _ = request.respond(Response::from_string("ok").with_status_code(200));
            }
        }
    });

    Ok(format!("Listening on port {}", SYNC_PORT))
}
