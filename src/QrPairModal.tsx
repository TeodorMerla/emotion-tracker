import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { QRCodeSVG } from "qrcode.react";
import { Html5Qrcode } from "html5-qrcode";

export function QrPairModal({ onClose, onPaired }: { onClose: () => void; onPaired: () => void }) {
  const [myUrl, setMyUrl] = useState<string>("");
  const [manualAddr, setManualAddr] = useState("");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const qrRef = useRef<Html5Qrcode | null>(null);

  useEffect(() => {
    invoke<string>("get_local_sync_info")
      .then(setMyUrl)
      .catch((e) => setError(`Could not get local IP: ${e}`));
  }, []);

  const stopScanner = async () => {
    const inst = qrRef.current;
    qrRef.current = null;
    if (inst) {
      try {
        if (inst.isScanning) {
          await inst.stop();
        }
        inst.clear();
      } catch {
        // Ignore teardown errors when closing quickly
      }
    }
  };

  useEffect(() => {
    if (!scanning) return;
    let cancelled = false;

    const start = async () => {
      try {
        const inst = new Html5Qrcode("qr-reader");
        qrRef.current = inst;
        await inst.start(
          { facingMode: "environment" },
          { fps: 8, qrbox: { width: 220, height: 220 } },
          async (decodedText) => {
            if (cancelled) return;
            cancelled = true;
            await stopScanner();
            try {
              await invoke("add_manual_peer", { name: "QR Peer", addr: decodedText });
              setScanning(false);
              onPaired();
              onClose();
            } catch (e) {
              setError(String(e));
            }
          },
          () => {}
        );
      } catch (e) {
        if (!cancelled) {
          setError(`Camera failed to start: ${e}`);
          setScanning(false);
        }
      }
    };

    start();
    return () => {
      cancelled = true;
      void stopScanner();
    };
  }, [scanning, onClose, onPaired]);

  const handleManualAdd = async () => {
    if (!manualAddr.trim()) return;
    await invoke("add_manual_peer", { name: manualAddr.trim(), addr: manualAddr.trim() });
    setManualAddr("");
    onPaired();
    onClose();
  };

  return (
    <div style={{ padding: "1rem", background: "#111520", border: "1px solid #2e3345", borderRadius: 12, display: "flex", flexDirection: "column", gap: "0.75rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong style={{ fontSize: "0.9rem" }}>Pair via QR or IP</strong>
        <button onClick={onClose} style={{ fontSize: "0.75rem" }}>Close</button>
      </div>

      {myUrl && (
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "0.4rem", padding: "0.75rem", background: "#fff", borderRadius: 8 }}>
          <QRCodeSVG value={myUrl} size={180} />
          <span style={{ fontSize: "0.68rem", color: "#111", wordBreak: "break-all" }}>{myUrl}</span>
        </div>
      )}

      {error && <div style={{ fontSize: "0.75rem", color: "#f87171" }}>{error}</div>}

      <button onClick={() => { setError(null); setScanning((s) => !s); }} style={{ padding: "0.45rem 0.75rem", borderRadius: 8 }}>
        {scanning ? "Stop Camera Scanner" : "Scan Peer QR Code"}
      </button>

      {scanning && <div id="qr-reader" style={{ width: "100%", borderRadius: 8, overflow: "hidden" }} />}

      <div style={{ display: "flex", gap: "0.4rem" }}>
        <input
          value={manualAddr}
          onChange={(e) => setManualAddr(e.target.value)}
          placeholder="192.168.1.191:47831"
          style={{ flex: 1, padding: "0.4rem 0.6rem", borderRadius: 6, background: "#0b0d12", color: "#fff", border: "1px solid #2e3345" }}
        />
        <button onClick={handleManualAdd} style={{ padding: "0.4rem 0.75rem", borderRadius: 6 }}>Add</button>
      </div>
    </div>
  );
}
