use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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
    pub tx_status: Arc<Mutex<String>>,
    pub rx_status: Arc<Mutex<String>>,
    pub tx_count: Arc<AtomicU64>,
    pub rx_count: Arc<AtomicU64>,
}

fn set_status(slot: &Arc<Mutex<String>>, msg: String) {
    if let Ok(mut g) = slot.lock() {
        *g = msg;
    }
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
pub fn get_lan_status(state: State<LanSyncState>) -> String {
    let tx = state.tx_status.lock().map(|s| s.clone()).unwrap_or_default();
    let rx = state.rx_status.lock().map(|s| s.clone()).unwrap_or_default();
    format!("TX: {} | RX: {}", tx, rx)
}


#[tauri::command]
pub fn get_local_sync_info(state: State<LanSyncState>) -> Result<String, String> {
    let probe = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
    probe.connect("8.8.8.8:80").map_err(|e| e.to_string())?;
    let local_ip = probe.local_addr().map_err(|e| e.to_string())?.ip();
    let token = state.sync_token.lock().ok().and_then(|t| t.clone());
    let url = match token {
        Some(t) => format!("http://{}:{}?token={}", local_ip, SYNC_PORT, t),
        None => format!("http://{}:{}", local_ip, SYNC_PORT),
    };
    Ok(url)
}

#[tauri::command]
pub fn add_manual_peer(state: State<LanSyncState>, name: String, addr: String) {
    let trimmed = addr.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return;
    }
    let normalized = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        trimmed.to_string()
    } else if trimmed.contains(':') {
        format!("http://{}", trimmed)
    } else {
        format!("http://{}:{}", trimmed, SYNC_PORT)
    };
    if let Ok(mut map) = state.peers.lock() {
        map.insert(
            format!("manual-{}", normalized),
            (
                LanPeer {
                    name: if name.trim().is_empty() { normalized.clone() } else { name.trim().to_string() },
                    addr: normalized,
                },
                Instant::now() + Duration::from_secs(86400),
            ),
        );
    }
}


#[tauri::command]
pub fn fetch_lan_peer(addr: String) -> Result<String, String> {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    let trimmed = addr.trim().trim_end_matches('/');
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);

    let (host_port, query) = match without_scheme.split_once('?') {
        Some((hp, q)) => (hp, format!("?{}", q)),
        None => (without_scheme, String::new()),
    };
    let host_port = host_port.split('/').next().unwrap_or(host_port);
    let connect_addr = if host_port.contains(':') {
        host_port.to_string()
    } else {
        format!("{}:{}", host_port, SYNC_PORT)
    };

    let mut stream = TcpStream::connect(&connect_addr)
        .map_err(|e| format!("Connect failed ({}): {}", connect_addr, e))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let req = format!(
        "GET /sync{} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
        query, host_port
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;

    let mut response = String::new();
    stream.read_to_string(&mut response).map_err(|e| e.to_string())?;

    let (headers, body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Invalid HTTP response from peer".to_string())?;
    let status_line = headers.lines().next().unwrap_or("");
    if !status_line.contains("200") {
        return Err(format!("Peer returned: {}", status_line));
    }
    Ok(body.to_string())
}


#[tauri::command]
pub fn push_lan_peer(addr: String, body: String) -> Result<String, String> {
    use std::io::{Read, Write};
    use std::net::TcpStream;

    let trimmed = addr.trim().trim_end_matches('/');
    let without_scheme = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed);

    let (host_port, query) = match without_scheme.split_once('?') {
        Some((hp, q)) => (hp, format!("?{}", q)),
        None => (without_scheme, String::new()),
    };
    let host_port = host_port.split('/').next().unwrap_or(host_port);
    let connect_addr = if host_port.contains(':') {
        host_port.to_string()
    } else {
        format!("{}:{}", host_port, SYNC_PORT)
    };

    let mut stream = TcpStream::connect(&connect_addr)
        .map_err(|e| format!("Connect failed ({}): {}", connect_addr, e))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

    let req = format!(
        "POST /sync{} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        query,
        host_port,
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;

    let mut response = String::new();
    stream.read_to_string(&mut response).map_err(|e| e.to_string())?;

    let (headers, resp_body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Invalid HTTP response from peer".to_string())?;
    let status_line = headers.lines().next().unwrap_or("");
    if !status_line.contains("200") && !status_line.contains("204") {
        return Err(format!("Peer returned: {}", status_line));
    }
    Ok(resp_body.to_string())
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
    set_status(&state.tx_status, "stopped".into());
    set_status(&state.rx_status, "stopped".into());
    Ok("LAN sync stopped".into())
}

#[tauri::command]
pub fn start_lan_sync(state: State<LanSyncState>) -> Result<String, String> {
    if state.running.load(Ordering::SeqCst) {
        return Ok(get_lan_status(state));
    }

    let hostname = if cfg!(target_os = "android") {
        "Nothing-Phone-3a-Pro".to_string()
    } else {
        hostname::get()
            .ok()
            .map(|h| h.to_string_lossy().to_string())
            .filter(|h| !h.eq_ignore_ascii_case("localhost"))
            .unwrap_or_else(|| "emotion-tracker-device".into())
    };
    let clean_name: String = hostname
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    let instance_id = format!("et-{}", clean_name);

    state.running.store(true, Ordering::SeqCst);
    state.tx_count.store(0, Ordering::SeqCst);
    state.rx_count.store(0, Ordering::SeqCst);
    set_status(&state.tx_status, "starting...".into());
    set_status(&state.rx_status, "starting...".into());

    let running_tx = Arc::clone(&state.running);
    let tx_id = instance_id.clone();
    let tx_name = clean_name.clone();
    let tx_status = Arc::clone(&state.tx_status);
    let tx_count = Arc::clone(&state.tx_count);
    thread::spawn(move || {
        let socket = match UdpSocket::bind("0.0.0.0:0") {
            Ok(s) => s,
            Err(e) => {
                set_status(&tx_status, format!("bind err: {}", e));
                return;
            }
        };
        if let Err(e) = socket.set_broadcast(true) {
            set_status(&tx_status, format!("set_broadcast err: {}", e));
        }
        let beacon = BeaconPacket {
            app: "emotion-tracker".into(),
            id: tx_id,
            name: tx_name,
            port: SYNC_PORT,
        };
        let Ok(bytes) = serde_json::to_vec(&beacon) else {
            set_status(&tx_status, "json err".into());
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
            let mut ok_n = 0u32;
            let mut last_err = String::new();
            for target in &targets {
                match socket.send_to(&bytes, target) {
                    Ok(_) => ok_n += 1,
                    Err(e) => last_err = format!("{} -> {}", target, e),
                }
            }
            let total = tx_count.fetch_add(ok_n as u64, Ordering::SeqCst) + ok_n as u64;
            if last_err.is_empty() {
                set_status(&tx_status, format!("ok ({} sent)", total));
            } else {
                set_status(&tx_status, format!("ok={} err: {}", total, last_err));
            }
            thread::sleep(Duration::from_secs(2));
        }
    });

    let running_rx = Arc::clone(&state.running);
    let peers_map = Arc::clone(&state.peers);
    let my_id = instance_id;
    let rx_status = Arc::clone(&state.rx_status);
    let rx_count = Arc::clone(&state.rx_count);
    thread::spawn(move || {
        let socket = match UdpSocket::bind(format!("0.0.0.0:{}", DISCOVERY_PORT)) {
            Ok(s) => s,
            Err(e) => {
                set_status(&rx_status, format!("bind err: {}", e));
                return;
            }
        };
        let _ = socket.set_broadcast(true);
        let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
        set_status(&rx_status, "listening".into());
        let mut buf = [0u8; 1024];

        while running_rx.load(Ordering::SeqCst) {
            match socket.recv_from(&mut buf) {
                Ok((len, src_addr)) => {
                    let n = rx_count.fetch_add(1, Ordering::SeqCst) + 1;
                    match serde_json::from_slice::<BeaconPacket>(&buf[..len]) {
                        Ok(packet) => {
                            if packet.app != "emotion-tracker" || packet.id == my_id {
                                set_status(&rx_status, format!("{} pkts (self/other {})", n, src_addr.ip()));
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
                            set_status(&rx_status, format!("{} pkts (peer {})", n, src_addr.ip()));
                        }
                        Err(e) => {
                            set_status(&rx_status, format!("{} pkts (parse err: {})", n, e));
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => {}
                Err(e) => {
                    set_status(&rx_status, format!("recv err: {}", e));
                }
            }
        }
    });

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
                Ok(Some(mut request)) => {
                    let cors_origin = Header::from_bytes("Access-Control-Allow-Origin", "*").ok();
                    let cors_headers = Header::from_bytes("Access-Control-Allow-Headers", "Content-Type, X-Sync-Token").ok();
                    let cors_methods = Header::from_bytes("Access-Control-Allow-Methods", "GET, POST, OPTIONS").ok();

                    if request.method() == &Method::Options {
                        let mut resp = Response::from_string("").with_status_code(204);
                        if let Some(h) = cors_origin { resp.add_header(h); }
                        if let Some(h) = cors_headers { resp.add_header(h); }
                        if let Some(h) = cors_methods { resp.add_header(h); }
                        let _ = request.respond(resp);
                        continue;
                    }

                    if request.method() == &Method::Post && request.url().starts_with("/sync") {
                        let mut incoming = String::new();
                        let _ = request.as_reader().read_to_string(&mut incoming);
                        if !incoming.is_empty() {
                            if let Ok(mut p) = payload_arc.lock() {
                                *p = incoming;
                            }
                        }
                        let mut resp = Response::from_string("{\"ok\":true}");
                        if let Ok(h) = Header::from_bytes("Content-Type", "application/json") {
                            resp.add_header(h);
                        }
                        if let Some(h) = cors_origin { resp.add_header(h); }
                        if let Some(h) = cors_headers { resp.add_header(h); }
                        if let Some(h) = cors_methods { resp.add_header(h); }
                        let _ = request.respond(resp);
                        continue;
                    }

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
                        if let Some(h) = cors_origin { resp.add_header(h); }
                        if let Some(h) = cors_headers { resp.add_header(h); }
                        if let Some(h) = cors_methods { resp.add_header(h); }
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
