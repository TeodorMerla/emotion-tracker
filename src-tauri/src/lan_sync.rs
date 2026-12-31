use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::State;
use tiny_http::{Header, Method, Response, Server};

const SYNC_PORT: u16 = 47831;
const DISCOVERY_PORT: u16 = 47832;
const PEER_TTL_SECS: u64 = 10;

#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct LanPeer {
    pub name: String,
    pub addr: String,
}

#[derive(Serialize, Deserialize)]
struct BeaconPacket {
    app: String,
    id: String,
    name: String,
    port: u16,
}

#[derive(Clone, Default)]
pub struct LanSyncState {
    pub peers: Arc<Mutex<HashMap<String, (LanPeer, Instant)>>>,
    pub latest_payload: Arc<Mutex<String>>,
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
    if let Ok(mut map) = state.peers.lock() {
        let now = Instant::now();
        map.retain(|_, (_, last_seen)| now.duration_since(*last_seen).as_secs() < PEER_TTL_SECS);
        return map.values().map(|(peer, _)| peer.clone()).collect();
    }
    Vec::new()
}

#[tauri::command]
pub fn stop_lan_sync(state: State<LanSyncState>) -> Result<String, String> {
    state.running.store(false, Ordering::SeqCst);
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
    let clean_name: String = hostname
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let instance_id = format!("et-{}", clean_name);

    state.running.store(true, Ordering::SeqCst);

    // 1. UDP Broadcast Sender (announces this device every 2 seconds)
    let running_tx = Arc::clone(&state.running);
    let tx_id = instance_id.clone();
    let tx_name = clean_name.clone();
    thread::spawn(move || {
        let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
            return;
        };
        let _ = socket.set_broadcast(true);
        let beacon = BeaconPacket {
            app: "emotion-tracker".into(),
            id: tx_id,
            name: tx_name,
            port: SYNC_PORT,
        };
        let Ok(bytes) = serde_json::to_vec(&beacon) else {
            return;
        };
        let mut targets = vec![format!("255.255.255.255:{}", DISCOVERY_PORT)];
        if let Ok(probe) = UdpSocket::bind("0.0.0.0:0") {
            if probe.connect("8.8.8.8:80").is_ok() {
                if let Ok(local_addr) = probe.local_addr() {
                    if let std::net::IpAddr::V4(v4) = local_addr.ip() {
                        let o = v4.octets();
                        let subnet_bcast = format!("{}.{}.{}.255:{}", o[0], o[1], o[2], DISCOVERY_PORT);
                        if !targets.contains(&subnet_bcast) {
                            targets.push(subnet_bcast);
                        }
                    }
                }
            }
        }

        while running_tx.load(Ordering::SeqCst) {
            for target in &targets {
                let _ = socket.send_to(&bytes, target);
            }
            thread::sleep(Duration::from_secs(2));
        }
    });

    // 2. UDP Broadcast Listener (discovers peers automatically)
    let running_rx = Arc::clone(&state.running);
    let peers_map = Arc::clone(&state.peers);
    let my_id = instance_id;
    thread::spawn(move || {
        let Ok(socket) = UdpSocket::bind(format!("0.0.0.0:{}", DISCOVERY_PORT)) else {
            return;
        };
        let _ = socket.set_broadcast(true);
        let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
        let mut buf = [0u8; 1024];

        while running_rx.load(Ordering::SeqCst) {
            if let Ok((len, src_addr)) = socket.recv_from(&mut buf) {
                if let Ok(packet) = serde_json::from_slice::<BeaconPacket>(&buf[..len]) {
                    if packet.app != "emotion-tracker" || packet.id == my_id {
                        continue;
                    }
                    let peer_addr = format!("http://{}:{}", src_addr.ip(), packet.port);
                    if let Ok(mut map) = peers_map.lock() {
                        map.insert(
                            packet.id,
                            (
                                LanPeer {
                                    name: packet.name,
                                    addr: peer_addr,
                                },
                                Instant::now(),
                            ),
                        );
                    }
                }
            }
        }
    });

    // 3. Lightweight HTTP server on SYNC_PORT (47831)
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
