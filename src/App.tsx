import { invoke } from "@tauri-apps/api/core";
import { QrPairModal } from "./QrPairModal";
import { shouldShowChangelog, markChangelogSeen } from "./syncUtils";
import { getVersion } from '@tauri-apps/api/app';
import React, { useState, useRef, useEffect, useCallback } from 'react';

const AXES = [
  { key: 'angry', label: 'Angry', color: '#ef4444', icon: '🔥' },
  { key: 'sad', label: 'Sad', color: '#3b82f6', icon: '💧' },
  { key: 'anxious', label: 'Anxious', color: '#f59e0b', icon: '⚡' },
  { key: 'calm', label: 'Calm', color: '#14b8a6', icon: '🍃' },
  { key: 'excited', label: 'Excited', color: '#ec4899', icon: '✨' },
  { key: 'happy', label: 'Happy', color: '#10b981', icon: '☀️' },
] as const;

const ACCENT_PRESETS = [
  { name: 'Indigo', primary: '#6366f1', secondary: '#3b82f6' },
  { name: 'Teal', primary: '#14b8a6', secondary: '#06b6d4' },
  { name: 'Rose', primary: '#f43f5e', secondary: '#ec4899' },
  { name: 'Amber', primary: '#f59e0b', secondary: '#f97316' },
  { name: 'Emerald', primary: '#10b981', secondary: '#14b8a6' },
] as const;

type AxisKey = (typeof AXES)[number]['key'];
type Tab = 'checkin' | 'goals' | 'timeline' | 'book';
type AiMode = 'local' | 'tag_along' | 'remote';

interface AiConfig {
  mode: AiMode;
  macUrl: string;
  remoteUrl: string;
  model: string;
  autoMergeTags: boolean;
  autoCheckUpdates: boolean;
  lanSyncEnabled: boolean;
  accentName: string;
}

interface ReflectingJob {
  date: string;
  startedAt: number;
}

interface Card {
  id: string;
  title: string;
  tags: string[];
  body: string;
  linkedGoalIds?: string[];
}

interface GoalStep {
  id: string;
  label: string;
  done: boolean;
}

interface Goal {
  id: string;
  title: string;
  description: string;
  steps: GoalStep[];
  aiProgress: number;
  aiNote: string;
}

interface TagMerge {
  from: string;
  into: string;
  reason: string;
}

interface MoodPalette {
  primary: string;
  secondary: string;
  blend_name: string;
}

interface GoalUpdate {
  goal_id: string;
  progress_percent: number;
  note: string;
}

interface Reflection {
  highlights: string[];
  insight: string;
  patterns_noticed: string;
  follow_up_questions: string[];
  tag_merge_suggestions: TagMerge[];
  mood_palette: MoodPalette;
  goal_updates?: GoalUpdate[];
}

interface SavedEntry {
  date: string;
  mood_web: Record<AxisKey, number>;
  cards: Card[];
  ai_reflection?: Reflection;
  ai_status?: 'pending' | 'done';
  ai_requested_at?: string;
}

const HISTORY_KEY = 'reflection_history_v1';
const GOALS_KEY = 'reflection_goals_v1';
const DRAFT_KEY = 'reflection_draft_v1';
const AI_CONFIG_KEY = 'reflection_ai_config_v1';
const TAG_COLORS_KEY = 'reflection_tag_colors_v1';
const REFLECT_JOB_KEY = 'reflection_active_job_v1';

const DEFAULT_AI_CONFIG: AiConfig = {
  mode: 'local',
  macUrl: 'http://100.x.y.z:11434',
  remoteUrl: 'http://100.x.y.z:11434',
  model: 'qwen3.5:9b',
  autoMergeTags: false,
  autoCheckUpdates: true,
  lanSyncEnabled: false,
  accentName: 'Indigo',
};

const TAG_SWATCHES = ['#6366f1', '#ec4899', '#14b8a6', '#f59e0b', '#10b981', '#8b5cf6', '#3b82f6', '#f43f5e', '#06b6d4', '#84cc16'];

function hashTagColor(tag: string): string {
  let h = 0;
  for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) >>> 0;
  return TAG_SWATCHES[h % TAG_SWATCHES.length];
}

const makeDefaultCards = (): Card[] => [
  { id: `c1_${Date.now()}`, title: 'Social & Friends', tags: ['social'], body: '', linkedGoalIds: [] },
  { id: `c2_${Date.now() + 1}`, title: 'Work & Goals', tags: ['work'], body: '', linkedGoalIds: [] },
];

const DEFAULT_MOOD: Record<AxisKey, number> = {
  angry: 0.15,
  sad: 0.15,
  anxious: 0.3,
  calm: 0.65,
  excited: 0.45,
  happy: 0.55,
};

const SYSTEM_PROMPT = `You are a grounded, warm, and objective reflection partner. Offer brief, comforting perspective alongside clear insight without sounding clinical, preachy, or overly flattering.
- Acknowledge what the user is carrying calmly (no generic slogans).
- Surface 1 to 3 highlights connecting today's mood web, tags, cards, and recent history if provided.
- Share 1 short, objective insight or gentle reframe.
- Ask 1 to 2 grounded follow-up questions.
- Suggest merging any tags that clearly mean the same thing as existing tags.
- Pick two hex colors and a 2-word blend_name matching the emotional tone of the day.
- If goals are provided, read each goal's description, completed steps, and today's linked cards to estimate progress_percent (0-100) plus a short 1-sentence note.
Return strictly JSON with keys: highlights (string[]), insight (string), patterns_noticed (string), follow_up_questions (string[]), tag_merge_suggestions ({from: string, into: string, reason: string}[]), mood_palette ({primary: string, secondary: string, blend_name: string}), goal_updates ({goal_id: string, progress_percent: number, note: string}[]).`;

const GOAL_DRAFT_PROMPT = `You are a practical, grounded planning assistant. Given a goal title, optional current description, and existing steps, write a concise 2-sentence description clarifying what the goal is about and what progress looks like, plus 3 concrete, small next-step labels.
Return strictly JSON with keys: description (string), suggested_steps (string[]).`;

function GearIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function WaffleIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="5" cy="5" r="2" /><circle cx="12" cy="5" r="2" /><circle cx="19" cy="5" r="2" />
      <circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" />
      <circle cx="5" cy="19" r="2" /><circle cx="12" cy="19" r="2" /><circle cx="19" cy="19" r="2" />
    </svg>
  );
}

function QueueIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="8" y1="6" x2="21" y2="6" /><line x1="8" y1="12" x2="21" y2="12" /><line x1="8" y1="18" x2="21" y2="18" />
      <circle cx="4" cy="6" r="1" /><circle cx="4" cy="12" r="1" /><circle cx="4" cy="18" r="1" />
    </svg>
  );
}

function MinusButton({
  onClick,
  title = 'Remove',
  confirming = false,
}: {
  onClick: () => void;
  title?: string;
  confirming?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      title={confirming ? 'Click again to confirm delete' : title}
      aria-label={confirming ? 'Confirm delete' : title}
      style={{
        height: 24,
        minWidth: confirming ? 'auto' : 24,
        padding: confirming ? '0 0.55rem' : 0,
        borderRadius: 999,
        border: confirming ? '1px solid #ef4444' : '1px solid #7f1d1d',
        background: confirming ? '#7f1d1d' : '#2c1517',
        color: confirming ? '#fff' : '#fca5a5',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: confirming ? '0.7rem' : '1rem',
        lineHeight: 1,
        fontWeight: 700,
        cursor: 'pointer',
        flexShrink: 0,
        transition: 'all 0.15s ease',
      }}
    >
      {confirming ? 'Sure?' : '−'}
    </button>
  );
}

function MoodSvg({
  mood,
  palette,
  size = 340,
  interactive = false,
  onDragAxis,
  svgRef,
  dragging,
  setDragging,
}: {
  mood: Record<AxisKey, number>;
  palette: MoodPalette;
  size?: number;
  interactive?: boolean;
  onDragAxis?: (clientX: number, clientY: number, axis: AxisKey) => void;
  svgRef?: React.RefObject<SVGSVGElement | null>;
  dragging?: AxisKey | null;
  setDragging?: (a: AxisKey | null) => void;
}) {
  const [hovered, setHovered] = useState<AxisKey | null>(null);
  const [freeDrag, setFreeDrag] = useState<{ axis: AxisKey; x: number; y: number } | null>(null);

  const center = size / 2;
  const maxRadius = size * 0.34;
  const innerRadius = size > 250 ? 18 : 11; // Prevents orbs overlapping at 0%
  const angleFor = (index: number) => (Math.PI * 2 * index) / AXES.length - Math.PI / 2;
  const radiusFor = (value: number) => innerRadius + (maxRadius - innerRadius) * value;
  const pointFor = (index: number, value: number) => {
    const a = angleFor(index);
    const r = radiusFor(value);
    return { x: center + Math.cos(a) * r, y: center + Math.sin(a) * r };
  };
  const outerPointFor = (index: number, scale: number) => {
    const a = angleFor(index);
    const r = maxRadius * scale;
    return { x: center + Math.cos(a) * r, y: center + Math.sin(a) * r };
  };

  const gradId = `grad_${size}_${palette.primary.replace("#", "")}`;
  const strokeId = `stroke_${size}_${palette.secondary.replace("#", "")}`;
  const orbGradId = `orb_${size}_${palette.primary.replace("#", "")}_${palette.secondary.replace("#", "")}`;
  const glowId = `glow_${size}`;

  const displayPoints = AXES.map((axis, i) => {
    if (freeDrag && freeDrag.axis === axis.key) {
      return { x: freeDrag.x, y: freeDrag.y };
    }
    return pointFor(i, mood[axis.key]);
  });

  const polygonPoints = displayPoints.map((p) => `${p.x},${p.y}`).join(" ");

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!interactive || !dragging || !svgRef?.current) return;
    const rect = svgRef.current.getBoundingClientRect();
    const rawX = ((e.clientX - rect.left) / rect.width) * size;
    const rawY = ((e.clientY - rect.top) / rect.height) * size;
    // Allow subtle elastic pull outside the polygon
    const dx = rawX - center;
    const dy = rawY - center;
    const dist = Math.hypot(dx, dy);
    const maxPull = maxRadius * 1.18;
    const clampedDist = Math.min(dist, maxPull);
    const pullX = dist > 0 ? center + (dx / dist) * clampedDist : center;
    const pullY = dist > 0 ? center + (dy / dist) * clampedDist : center;
    setFreeDrag({ axis: dragging, x: pullX, y: pullY });
    onDragAxis?.(e.clientX, e.clientY, dragging);
  };

  const endDrag = () => {
    if (!interactive) return;
    setFreeDrag(null);
    setDragging?.(null);
  };

  return (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${size} ${size}`}
      style={{ width: "100%", maxWidth: size, touchAction: "none", userSelect: "none", overflow: "visible" }}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerLeave={endDrag}
      onPointerCancel={endDrag}
    >
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette.primary} stopOpacity="0.42" />
          <stop offset="100%" stopColor={palette.secondary} stopOpacity="0.36" />
        </linearGradient>
        <linearGradient id={strokeId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor={palette.primary} />
          <stop offset="100%" stopColor={palette.secondary} />
        </linearGradient>
        <radialGradient id={orbGradId} cx="35%" cy="35%" r="70%">
          <stop offset="0%" stopColor={palette.secondary} />
          <stop offset="100%" stopColor={palette.primary} />
        </radialGradient>
        <filter id={glowId} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="3" result="blur" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
      </defs>

      {[0, 0.25, 0.5, 0.75, 1].map((level) => (
        <polygon
          key={level}
          points={AXES.map((_, i) => {
            const p = pointFor(i, level);
            return `${p.x},${p.y}`;
          }).join(" ")}
          fill={level === 0 ? "#0b0d12" : "none"}
          stroke={level === 0 ? "#1f2433" : "#262936"}
          strokeWidth={level === 1 ? "1.25" : "1"}
          strokeDasharray={level === 0.25 || level === 0.75 ? "3 4" : undefined}
        />
      ))}

      {AXES.map((axis, i) => {
        const start = pointFor(i, 0);
        const end = pointFor(i, 1);
        const labelPos = outerPointFor(i, 1.24);
        const isActive = dragging === axis.key || hovered === axis.key;
        return (
          <g key={axis.key}>
            <line
              x1={start.x}
              y1={start.y}
              x2={end.x}
              y2={end.y}
              stroke={isActive ? axis.color : "#262936"}
              strokeWidth={isActive ? "1.6" : "1"}
              style={{ transition: "stroke 260ms ease, stroke-width 200ms ease" }}
            />
            <text
              x={labelPos.x}
              y={labelPos.y}
              fill={isActive ? axis.color : "#a1a1aa"}
              fontSize={size > 250 ? 11 : 9}
              fontWeight={isActive ? "700" : "500"}
              textAnchor="middle"
              dominantBaseline="middle"
              style={{ transition: "fill 260ms ease" }}
            >
              {size > 250 ? `${axis.icon} ${axis.label} (${Math.round(mood[axis.key] * 100)}%)` : `${axis.icon} ${Math.round(mood[axis.key] * 100)}%`}
            </text>
          </g>
        );
      })}

      <polygon
        points={polygonPoints}
        fill={`url(#${gradId})`}
        stroke={`url(#${strokeId})`}
        strokeWidth="2.4"
        strokeLinejoin="round"
        style={{ transition: freeDrag ? "none" : "all 220ms cubic-bezier(0.22, 1, 0.36, 1)" }}
      />

      {AXES.map((axis, i) => {
        const p = displayPoints[i];
        const isActive = dragging === axis.key || hovered === axis.key;
        const r = interactive ? (isActive ? 11 : 9) : 5;
        return (
          <circle
            key={axis.key}
            cx={p.x}
            cy={p.y}
            r={r}
            fill={isActive ? axis.color : `url(#${orbGradId})`}
            stroke={isActive ? "#ffffff" : "#0b0d12"}
            strokeWidth={isActive ? "2.5" : "2"}
            filter={isActive ? `url(#${glowId})` : undefined}
            style={{
              cursor: interactive ? (dragging === axis.key ? "grabbing" : "grab") : "default",
              transition: freeDrag?.axis === axis.key
                ? "fill 220ms ease, stroke 220ms ease, r 160ms ease"
                : "cx 220ms cubic-bezier(0.22, 1, 0.36, 1), cy 220ms cubic-bezier(0.22, 1, 0.36, 1), fill 380ms ease, stroke 260ms ease, r 160ms ease",
            }}
            onPointerEnter={() => interactive && setHovered(axis.key)}
            onPointerLeave={() => interactive && setHovered(null)}
            onPointerDown={(e) => {
              if (!interactive || !setDragging) return;
              (e.target as Element).setPointerCapture(e.pointerId);
              setDragging(axis.key);
            }}
          />
        );
      })}
    </svg>
  );
}

const cardStyle: React.CSSProperties = {
  background: '#13161f',
  border: '1px solid #232735',
  borderRadius: 14,
  padding: '1.1rem',
};

const inputStyle: React.CSSProperties = {
  background: '#0b0d12',
  color: '#f4f4f5',
  border: '1px solid #2e3345',
  borderRadius: 8,
  padding: '0.5rem 0.7rem',
  fontSize: '0.88rem',
  outline: 'none',
};

export default function App() {
  const [tab, setTab] = useState<Tab>('checkin');
  const [isNarrow, setIsNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 560 : false));
  const [waffleOpen, setWaffleOpen] = useState(false);

  const [history, setHistory] = useState<SavedEntry[]>(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });
  const [goals, setGoals] = useState<Goal[]>(() => {
    try {
      const raw = localStorage.getItem(GOALS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return parsed.map((g: Partial<Goal>) => ({
        id: g.id || `g_${Date.now()}`,
        title: g.title || 'Untitled Goal',
        description: g.description || '',
        steps: g.steps || [],
        aiProgress: g.aiProgress || 0,
        aiNote: g.aiNote || '',
      }));
    } catch {
      return [];
    }
  });
  const [tagColors, setTagColors] = useState<Record<string, string>>(() => {
    try {
      const raw = localStorage.getItem(TAG_COLORS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });

  const [aiConfig, setAiConfig] = useState<AiConfig>(() => {
    try {
      const raw = localStorage.getItem(AI_CONFIG_KEY);
      return raw ? { ...DEFAULT_AI_CONFIG, ...JSON.parse(raw) } : DEFAULT_AI_CONFIG;
    } catch {
      return DEFAULT_AI_CONFIG;
    }
  });
  const [showSettings, setShowSettings] = useState(false);
  const [availableModels, setAvailableModels] = useState<string[]>(['qwen3.5:9b']);
  const [connStatus, setConnStatus] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<string | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [appVersion, setAppVersion] = useState<string>('');
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => {});
  }, []);

  const [showChangelog, setShowChangelog] = useState(false);
  const [changelogNotes, setChangelogNotes] = useState<string>("");
  useEffect(() => {
    if (!appVersion || !shouldShowChangelog(appVersion)) return;
    setShowChangelog(true);
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string>("fetch_latest_release"))
      .then((raw) => {
        const data = JSON.parse(raw);
        if (data?.notes) setChangelogNotes(String(data.notes));
      })
      .catch(() => {});
  }, [appVersion]);

  const checkForUpdates = async (silent = false) => {
    if (!silent) setUpdateStatus("Checking for updates...");
    setCheckingUpdate(true);
    try {
      if (/android/i.test(navigator.userAgent)) {
        const { invoke } = await import("@tauri-apps/api/core");
        const raw = await invoke<string>("fetch_latest_release");
        const data = JSON.parse(raw);
        const latest = String(data.version || "").replace(/^v/, "");
        const current = (appVersion || (await getVersion())).replace(/^v/, "");
        const parse = (v: string) => v.split(".").map((n) => parseInt(n, 10) || 0);
        const [l, c] = [parse(latest), parse(current)];
        const isNewer =
          l[0] > c[0] ||
          (l[0] === c[0] && l[1] > c[1]) ||
          (l[0] === c[0] && l[1] === c[1] && l[2] > c[2]);
        if (isNewer) {
          setUpdateStatus(`Update v${latest} available. Opening download...`);
          window.open("https://github.com/TeodorMerla/emotion-tracker/releases/latest", "_blank");
        } else if (!silent) {
          setUpdateStatus("You are up to date.");
        }
        return;
      }
      const { check } = await import("@tauri-apps/plugin-updater");
      const { relaunch } = await import("@tauri-apps/plugin-process");
      const update = await check();
      if (update) {
        setUpdateStatus(`Found v${update.version}. Downloading...`);
        await update.downloadAndInstall();
        setUpdateStatus(`Installed v${update.version}. Restarting...`);
        await relaunch();
      } else if (!silent) {
        setUpdateStatus("You are up to date.");
      }
    } catch (err) {
      if (!silent) {
        setUpdateStatus(err instanceof Error ? `Update check failed: ${err.message}` : "Update check failed.");
      }
    } finally {
      setCheckingUpdate(false);
    }
  };

  useEffect(() => {
    if (aiConfig.autoCheckUpdates) {
      checkForUpdates(true);
    }
  }, []);
  const [lanPeers, setLanPeers] = useState<{ name: string; addr: string }[]>([]);
  const [lanStatus, setLanStatus] = useState<string | null>(null);
  const [showQrPair, setShowQrPair] = useState(false);
  const [dataSaverRestricted, setDataSaverRestricted] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [, forceSyncRender] = useState(0);
  useEffect(() => {
    if (lastSyncAt === null) return;
    const id = window.setInterval(() => forceSyncRender((n) => n + 1), 5000);
    return () => window.clearInterval(id);
  }, [lastSyncAt]);

  const [syncCount, setSyncCount] = useState(0);
  const [aiPaused, setAiPaused] = useState(false);
  const aiPausedRef = useRef(false);
  const aiAbortRef = useRef<AbortController | null>(null);
  const [showSyncDot, setShowSyncDot] = useState(() => {
    if (typeof window === 'undefined') return true;
    const saved = localStorage.getItem('et_show_sync_dot');
    return saved === null ? true : saved === 'true';
  });
  useEffect(() => {
    localStorage.setItem('et_show_sync_dot', String(showSyncDot));
  }, [showSyncDot]);

  useEffect(() => {
    const check = () => {
      const bridge = (window as any).AndroidDataSaver;
      if (bridge && typeof bridge.isRestricted === "function") {
        try {
          setDataSaverRestricted(Boolean(bridge.isRestricted()));
        } catch {}
      }
    };
    check();
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);


  useEffect(() => {
    try {
      localStorage.setItem("et_ai_config", JSON.stringify(aiConfig));
    } catch {}
  }, [aiConfig]);

  useEffect(() => {
    if (!aiConfig.lanSyncEnabled) {
      setLanPeers([]);
      setLanStatus(null);
      import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("stop_lan_sync"))
        .catch(() => {});
      return;
    }
    let active = true;
    let pollId: number | undefined;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const msg = await invoke<string>("start_lan_sync");
        if (!active) return;
        setLanStatus(msg);
        const poll = async () => {
          try {
            const peers = await invoke<{ name: string; addr: string }[]>("list_lan_peers");
            const st = await invoke<string>("get_lan_status");
            if (active) {
              setLanPeers(peers);
              setLanStatus((prev) => {
                if (prev && (prev.startsWith("Syncing") || prev.startsWith("Synced") || prev.startsWith("Sync failed"))) {
                  return prev;
                }
                return st;
              });
            }
          } catch {}
        };
        poll();
        pollId = window.setInterval(poll, 4000);
      } catch (err) {
        if (active) {
          setLanStatus(err instanceof Error ? `LAN sync unavailable: ${err.message}` : "LAN sync unavailable");
        }
      }
    })();
    return () => {
      active = false;
      if (pollId) window.clearInterval(pollId);
    };
  }, [aiConfig.lanSyncEnabled]);

  useEffect(() => {
    if (!aiConfig.lanSyncEnabled) return;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const payload = JSON.stringify({
          updated_at: new Date().toISOString(),
          goals,
          entries: history,
          tagColors,
        });
        await invoke("update_lan_payload", { payload });
      } catch {}
    })();
  }, [aiConfig.lanSyncEnabled, history, goals, tagColors]);

  const syncWithLanPeer = async (peer: { name: string; addr: string }, silent = false) => {
    if (!silent) setLanStatus(`Syncing with ${peer.name}...`);
    try {
      let rawJson: string;
      try {
        const base = peer.addr.startsWith("http") ? peer.addr.replace(/\/$/, "") : `http://${peer.addr}`;
        const resp = await fetch(`${base}/sync`, { cache: "no-store" });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        rawJson = await resp.text();
      } catch {
        rawJson = await invoke<string>("fetch_lan_peer", { addr: peer.addr });
      }
      const remote = JSON.parse(rawJson);

      let addedEntries = 0;
      const mergedMap = new Map(history.map((e) => [e.date, e]));
      if (Array.isArray(remote.entries)) {
        for (const e of remote.entries as SavedEntry[]) {
          const local = mergedMap.get(e.date);
          if (!local) {
            mergedMap.set(e.date, e);
            addedEntries++;
          } else {
            const remoteHasNewerAi =
              !!e.ai_reflection &&
              (!local.ai_reflection ||
                JSON.stringify(local.ai_reflection) !== JSON.stringify(e.ai_reflection));
            const remoteHasMoreCards =
              Array.isArray(e.cards) &&
              e.cards.length > (Array.isArray(local.cards) ? local.cards.length : 0);
            const remoteIsPending =
              e.ai_status === "pending" &&
              !e.ai_reflection &&
              local.ai_status !== "pending" &&
              (!local.ai_reflection ||
                (e.ai_requested_at &&
                  (!local.ai_requested_at || e.ai_requested_at > local.ai_requested_at)));
            if (remoteHasNewerAi || remoteHasMoreCards || remoteIsPending) {
              mergedMap.set(e.date, {
                ...local,
                ...e,
                ai_reflection: remoteIsPending
                  ? undefined
                  : (e.ai_reflection ?? local.ai_reflection),
                ai_status: e.ai_reflection
                  ? (e.ai_status ?? "done")
                  : remoteIsPending
                    ? "pending"
                    : local.ai_status,
                ai_requested_at: remoteIsPending
                  ? (e.ai_requested_at ?? local.ai_requested_at)
                  : (e.ai_requested_at ?? local.ai_requested_at),
              });
              addedEntries++;
            }
          }
        }
      }
      const mergedEntries = Array.from(mergedMap.values()).sort((a, b) => a.date.localeCompare(b.date));
      if (addedEntries > 0) {
        setHistory(mergedEntries);
      }

      const goalMap = new Map(goals.map((g) => [g.id, g]));
      let addedGoals = 0;
      if (Array.isArray(remote.goals)) {
        for (const g of remote.goals as Goal[]) {
          if (!goalMap.has(g.id)) {
            goalMap.set(g.id, g);
            addedGoals++;
          }
        }
      }
      const mergedGoals = Array.from(goalMap.values());
      if (addedGoals > 0) {
        setGoals(mergedGoals);
      }
      setLastSyncAt(Date.now());
      setSyncCount((c) => c + 1);

      const mergedTagColors =
        remote.tagColors && typeof remote.tagColors === "object"
          ? { ...remote.tagColors, ...tagColors }
          : tagColors;
      if (remote.tagColors && typeof remote.tagColors === "object") {
        setTagColors(mergedTagColors);
      }

      // Push merged state back so pairing is two-way
      const payload = JSON.stringify({
        updated_at: new Date().toISOString(),
        goals: mergedGoals,
        entries: mergedEntries,
        tagColors: mergedTagColors,
      });
      await invoke("push_lan_peer", { addr: peer.addr, body: payload }).catch(() => {});

      // Persist manual peer so it stays paired across restarts
      try {
        const saved: { name: string; addr: string }[] = JSON.parse(
          localStorage.getItem("emotion_tracker_manual_peers") || "[]"
        );
        if (!saved.some((p) => p.addr === peer.addr)) {
          saved.push(peer);
          localStorage.setItem("emotion_tracker_manual_peers", JSON.stringify(saved));
        }
      } catch {}

      if (!silent || addedEntries > 0 || addedGoals > 0) {
        setLanStatus(`Synced with ${peer.name} (${addedEntries} updated)`);
      }
    } catch (err) {
      if (!silent) {
        setLanStatus(`Sync failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // Restore saved manual peers on startup & auto-sync every 10s
  useEffect(() => {
    try {
      const saved: { name: string; addr: string }[] = JSON.parse(
        localStorage.getItem("emotion_tracker_manual_peers") || "[]"
      );
      for (const p of saved) {
        invoke("add_manual_peer", { name: p.name, addr: p.addr }).catch(() => {});
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (!aiConfig.lanSyncEnabled) return;
    const id = setInterval(() => {
      invoke<{ name: string; addr: string }[]>("list_lan_peers")
        .then((peers) => {
          for (const peer of peers) {
            syncWithLanPeer(peer, true);
          }
        })
        .catch(() => {});
    }, 10000);
    return () => clearInterval(id);
  }, [aiConfig.lanSyncEnabled, history, goals, tagColors]);

  const [activeDate, setActiveDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [mood, setMood] = useState<Record<AxisKey, number>>(() => {
    try {
      const d = localStorage.getItem(DRAFT_KEY);
      return d ? JSON.parse(d).mood || DEFAULT_MOOD : DEFAULT_MOOD;
    } catch {
      return DEFAULT_MOOD;
    }
  });
  const [cards, setCards] = useState<Card[]>(() => {
    try {
      const d = localStorage.getItem(DRAFT_KEY);
      return d ? JSON.parse(d).cards || makeDefaultCards() : makeDefaultCards();
    } catch {
      return makeDefaultCards();
    }
  });
  const [tagInputs, setTagInputs] = useState<Record<string, string>>({});
  const [dragging, setDragging] = useState<AxisKey | null>(null);
  const [reflection, setReflection] = useState<Reflection | null>(null);
  // AUTO_REFRESH_ACTIVE_ENTRY_FROM_SYNC
  useEffect(() => {
    const entry = history.find((e) => e.date === activeDate);
    if (!entry) return;
    if (entry.mood_web) {
      setMood((prev) =>
        JSON.stringify(prev) === JSON.stringify(entry.mood_web) ? prev : entry.mood_web
      );
    }
    if (entry.cards) {
      setCards((prev) =>
        JSON.stringify(prev) === JSON.stringify(entry.cards) ? prev : entry.cards
      );
    }
    if (entry.ai_reflection) {
      setReflection((prev) =>
        JSON.stringify(prev) === JSON.stringify(entry.ai_reflection)
          ? prev
          : entry.ai_reflection ?? null
      );
    }
  }, [history, activeDate]);
  const [reflectJob, setReflectJob] = useState<ReflectingJob | null>(() => {
    try {
      const raw = localStorage.getItem(REFLECT_JOB_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  });
  const [elapsedSec, setElapsedSec] = useState(0);
  const [processingQueue, setProcessingQueue] = useState(false);
  const [draftingGoalId, setDraftingGoalId] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteDate, setConfirmDeleteDate] = useState<string | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const [newGoalTitle, setNewGoalTitle] = useState('');
  const [stepInputs, setStepInputs] = useState<Record<string, string>>({});
  const [expandedTimelineDates, setExpandedTimelineDates] = useState<string[]>([]);
  const [timelineTagFilter, setTimelineTagFilter] = useState<string>('all');
  const [bookYear, setBookYear] = useState(() => new Date().getFullYear().toString());
  const [vaultHandle, setVaultHandle] = useState<FileSystemDirectoryHandle | null>(null);

  const svgRef = useRef<SVGSVGElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  const accent = ACCENT_PRESETS.find((a) => a.name === aiConfig.accentName) || ACCENT_PRESETS[0];

  const getTagColor = (tag: string) => tagColors[tag] || hashTagColor(tag);
  const cycleTagColor = (tag: string) => {
    const curr = getTagColor(tag);
    const idx = TAG_SWATCHES.indexOf(curr);
    const next = TAG_SWATCHES[(idx + 1) % TAG_SWATCHES.length];
    setTagColors((prev) => ({ ...prev, [tag]: next }));
  };

  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth < 560);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(TAG_COLORS_KEY, JSON.stringify(tagColors));
    } catch {
      // ignore
    }
  }, [tagColors]);

  useEffect(() => {
    if (!reflectJob) {
      setElapsedSec(0);
      return;
    }
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - reflectJob.startedAt) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [reflectJob]);

  const activeBaseUrl = (
    aiConfig.mode === 'local'
      ? 'http://localhost:11434'
      : aiConfig.mode === 'tag_along'
      ? aiConfig.macUrl
      : aiConfig.remoteUrl
  ).replace(/\/+$/, '');

  useEffect(() => {
    try {
      localStorage.setItem(AI_CONFIG_KEY, JSON.stringify(aiConfig));
    } catch {
      // ignore
    }
  }, [aiConfig]);

  // Hydrate saved reflection when switching dates or updating history (never cancels active reflectJob)
  useEffect(() => {
    const existing = history.find((e) => e.date === activeDate);
    if (existing?.ai_reflection) {
      setReflection(existing.ai_reflection);
    }
  }, [activeDate, history]);

  useEffect(() => {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch {
      // ignore
    }
  }, [history]);

  useEffect(() => {
    try {
      localStorage.setItem(GOALS_KEY, JSON.stringify(goals));
    } catch {
      // ignore
    }
  }, [goals]);

  useEffect(() => {
    const t = setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify({ date: activeDate, mood, cards }));
      } catch {
        // ignore
      }
    }, 400);
    return () => clearTimeout(t);
  }, [activeDate, mood, cards]);

  const writeVaultFile = async (dir: FileSystemDirectoryHandle, entries: SavedEntry[], currGoals: Goal[]) => {
    try {
      const fh = await dir.getFileHandle('reflection-vault.json', { create: true });
      const writable = await fh.createWritable();
      await writable.write(JSON.stringify({ updated_at: new Date().toISOString(), goals: currGoals, entries }, null, 2));
      await writable.close();
      setStatus(`Synced to ${dir.name}/reflection-vault.json`);
      setTimeout(() => setStatus(null), 2200);
    } catch (err) {
      setError(err instanceof Error ? `Vault sync failed: ${err.message}` : 'Vault sync failed.');
    }
  };

  useEffect(() => {
    if (!vaultHandle) return;
    const t = setTimeout(() => {
      writeVaultFile(vaultHandle, history, goals);
    }, 800);
    return () => clearTimeout(t);
  }, [history, goals, vaultHandle]);

  const linkVaultFolder = async () => {
    try {
      if (!('showDirectoryPicker' in window)) {
        setError('Folder auto-sync requires a Chromium browser (Chrome, Arc, Edge). Use Export/Import JSON otherwise.');
        return;
      }
      const handle = await (window as unknown as { showDirectoryPicker: () => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker();
      setVaultHandle(handle);
      await writeVaultFile(handle, history, goals);
    } catch {
      // user cancelled
    }
  };

  const testAiConnection = async () => {
    setConnStatus('Testing...');
    try {
      const res = await fetch(`${activeBaseUrl}/api/tags`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const names: string[] = (data.models || []).map((m: { name: string }) => m.name);
      if (names.length > 0) {
        setAvailableModels(names);
        if (!names.includes(aiConfig.model)) {
          setAiConfig((prev) => ({ ...prev, model: names[0] }));
        }
      }
      setConnStatus(`Connected (${names.length} model${names.length === 1 ? '' : 's'} found)`);
    } catch (err) {
      setConnStatus(err instanceof Error ? `Failed: ${err.message}` : 'Could not reach Ollama');
    }
  };

  const allKnownTags = Array.from(
    new Set([...history.flatMap((e) => e.cards.flatMap((c) => c.tags)), ...cards.flatMap((c) => c.tags)])
  ).sort();

  const applyTagMergeMap = (from: string, into: string) => {
    const f = from.toLowerCase();
    const t = into.toLowerCase();
    const remap = (tags: string[]) => Array.from(new Set(tags.map((x) => (x === f ? t : x))));
    setCards((prev) => prev.map((c) => ({ ...c, tags: remap(c.tags) })));
    setHistory((prev) => prev.map((e) => ({ ...e, cards: e.cards.map((c) => ({ ...c, tags: remap(c.tags) })) })));
    setReflection((prev) =>
      prev ? { ...prev, tag_merge_suggestions: prev.tag_merge_suggestions.filter((s) => s.from !== from) } : null
    );
  };

  const runReflectionApi = useCallback(
    async (entryDate: string, entryMood: Record<AxisKey, number>, entryCards: Card[], currHistory: SavedEntry[], currGoals: Goal[], onProgress?: (chars: number, elapsedSec: number) => void) => {
      const recentHistory = currHistory
        .filter((e) => e.date !== entryDate)
        .slice(-5)
        .map((e) => ({
          date: e.date,
          mood_web: e.mood_web,
          tags: Array.from(new Set(e.cards.flatMap((c) => c.tags))),
          highlights: e.ai_reflection?.highlights || [],
        }));
      const tags = Array.from(
        new Set([...currHistory.flatMap((e) => e.cards.flatMap((c) => c.tags)), ...entryCards.flatMap((c) => c.tags)])
      ).sort();

      const controller = new AbortController();
      aiAbortRef.current = controller;
      const res = await fetch(`${activeBaseUrl}/api/chat`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: aiConfig.model,
          stream: true,
          format: 'json',
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            {
              role: 'user',
              content: JSON.stringify({
                today: { date: entryDate, mood_web: entryMood, cards: entryCards },
                existing_tags: tags,
                recent_history: recentHistory,
                goals: currGoals.map((g) => ({ id: g.id, title: g.title, description: g.description, steps: g.steps })),
              }),
            },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
      if (!res.body) throw new Error('Ollama returned an empty stream');
      const start = Date.now();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          const chunk = JSON.parse(line);
          if (chunk.message?.content) {
            content += chunk.message.content;
            onProgress?.(content.length, Math.round((Date.now() - start) / 1000));
          }
        }
      }
      return JSON.parse(content) as Reflection;
    },
    [activeBaseUrl, aiConfig.model]
  );

  const pendingCount = history.filter((e) => e.ai_status === 'pending').length;

  useEffect(() => {
    if (aiConfig.mode !== 'local' || processingQueue || pendingCount === 0) return;
    const nextPending = history.find((e) => e.ai_status === 'pending');
    if (!nextPending) return;

    let cancelled = false;
    setProcessingQueue(true);
    (async () => {
      try {
        const parsed = await runReflectionApi(
          nextPending.date,
          nextPending.mood_web,
          nextPending.cards,
          history,
          goals,
          (chars, elapsed) => setStatus(`Ollama generating ${nextPending.date}: ${chars} chars (${elapsed}s)`)
        );
        if (cancelled) return;
        setHistory((prev) =>
          prev.map((e) =>
            e.date === nextPending.date ? { ...e, ai_reflection: parsed, ai_status: 'done' } : e
          )
        );
        if (nextPending.date === activeDate) setReflection(parsed);
        if (parsed.goal_updates?.length) {
          setGoals((prev) =>
            prev.map((g) => {
              const u = parsed.goal_updates?.find((x) => x.goal_id === g.id);
              return u ? { ...g, aiProgress: Math.max(0, Math.min(100, Math.round(u.progress_percent))), aiNote: u.note } : g;
            })
          );
        }
        if (aiConfig.autoMergeTags && parsed.tag_merge_suggestions?.length) {
          parsed.tag_merge_suggestions.forEach((s) => applyTagMergeMap(s.from, s.into));
        }
        setStatus(`Processed queued reflection for ${nextPending.date}`);
        setTimeout(() => setStatus(null), 3000);
      } catch (err) {
        console.error("Queued AI reflection failed:", err);
        setError(`AI queue failed for ${nextPending.date}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setProcessingQueue(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [aiConfig.mode, aiConfig.autoMergeTags, pendingCount, processingQueue, history, goals, activeDate, runReflectionApi]);

  const loadDateIntoEditor = (date: string, switchTab = false) => {
    setActiveDate(date);
    setError(null);
    setConfirmDeleteDate(null);
    setConfirmReset(false);
    const existing = history.find((e) => e.date === date);
    if (existing) {
      setMood(existing.mood_web);
      setCards(existing.cards.map((c) => ({ ...c, tags: [...c.tags], linkedGoalIds: [...(c.linkedGoalIds || [])] })));
      setReflection(existing.ai_reflection || null);
      setStatus(`Loaded ${date}`);
      setTimeout(() => setStatus(null), 2000);
    } else {
      setMood({ ...DEFAULT_MOOD });
      setCards(makeDefaultCards());
      setReflection(null);
    }
    if (switchTab) setTab('checkin');
  };

  // Inline two-click delete (no window.confirm, which Tauri WKWebView can block)
  const handleDeleteClick = (date: string) => {
    if (confirmDeleteDate !== date) {
      setConfirmDeleteDate(date);
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = window.setTimeout(() => setConfirmDeleteDate(null), 3000);
      return;
    }
    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    setConfirmDeleteDate(null);
    setHistory((prev) => prev.filter((e) => e.date !== date));
    if (activeDate === date) {
      setMood(DEFAULT_MOOD);
      setCards(makeDefaultCards());
      setReflection(null);
    }
    setExpandedTimelineDates((prev) => prev.filter((d) => d !== date));
    setStatus(`Deleted ${date}`);
    setTimeout(() => setStatus(null), 2500);
  };

  const savedActiveEntry = history.find((e) => e.date === activeDate);
  const hasSavedActiveDate = Boolean(savedActiveEntry);

  const isDirty = (() => {
    if (savedActiveEntry) {
      return (
        JSON.stringify(mood) !== JSON.stringify(savedActiveEntry.mood_web) ||
        JSON.stringify(cards) !== JSON.stringify(savedActiveEntry.cards)
      );
    }
    const moodChanged = AXES.some((a) => mood[a.key] !== DEFAULT_MOOD[a.key]);
    const cardsChanged =
      cards.length !== 2 ||
      cards[0]?.title !== "Social & Friends" ||
      cards[1]?.title !== "Work & Goals" ||
      cards.some(
        (c) =>
          c.body.trim() !== "" ||
          (c.linkedGoalIds?.length || 0) > 0
      ) ||
      JSON.stringify(cards[0]?.tags) !== JSON.stringify(["social"]) ||
      JSON.stringify(cards[1]?.tags) !== JSON.stringify(["work"]);
    return moodChanged || cardsChanged;
  })();

  const handleResetClick = () => {
    if (!confirmReset) {
      setConfirmReset(true);
      if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => setConfirmReset(false), 3000);
      return;
    }
    if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
    setConfirmReset(false);
    if (savedActiveEntry) {
      setMood({ ...savedActiveEntry.mood_web });
      setCards(savedActiveEntry.cards.map((c) => ({ ...c, tags: [...c.tags], linkedGoalIds: [...(c.linkedGoalIds || [])] })));
      setReflection(savedActiveEntry.ai_reflection || null);
      setStatus(`Reverted ${activeDate} to saved`);
    } else {
      setMood(DEFAULT_MOOD);
      setCards(makeDefaultCards());
      setReflection(null);
      setStatus(`Reset draft for ${activeDate}`);
    }
    setTimeout(() => setStatus(null), 2000);
  };

  const updateFromPointer = (clientX: number, clientY: number, axis: AxisKey) => {
    if (!svgRef.current) return;
    const size = 340;
    const center = size / 2;
    const maxRadius = size * 0.34;
    const innerRadius = 18;
    const rect = svgRef.current.getBoundingClientRect();
    const x = ((clientX - rect.left) / rect.width) * size - center;
    const y = ((clientY - rect.top) / rect.height) * size - center;
    const idx = AXES.findIndex((a) => a.key === axis);
    const a = (Math.PI * 2 * idx) / AXES.length - Math.PI / 2;
    const projected = (x * Math.cos(a) + y * Math.sin(a) - innerRadius) / (maxRadius - innerRadius);
    const clamped = Math.max(0, Math.min(1, Number(projected.toFixed(2))));
    setMood((prev) => ({ ...prev, [axis]: clamped }));
  };

  const addCard = () => {
    setCards((prev) => [...prev, { id: `c_${Date.now()}`, title: 'New Reflection', tags: [], body: '', linkedGoalIds: [] }]);
  };

  const removeCard = (id: string) => setCards((prev) => prev.filter((c) => c.id !== id));
  const updateCard = (id: string, patch: Partial<Card>) =>
    setCards((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));

  const toggleGoalLink = (cardId: string, goalId: string) => {
    setCards((prev) =>
      prev.map((c) => {
        if (c.id !== cardId) return c;
        const curr = c.linkedGoalIds || [];
        return { ...c, linkedGoalIds: curr.includes(goalId) ? curr.filter((g) => g !== goalId) : [...curr, goalId] };
      })
    );
  };

  const addTagToCard = (cardId: string, rawTag: string) => {
    const tag = rawTag.trim().toLowerCase();
    if (!tag) return;
    setCards((prev) =>
      prev.map((c) => (c.id === cardId && !c.tags.includes(tag) ? { ...c, tags: [...c.tags, tag] } : c))
    );
    setTagInputs((prev) => ({ ...prev, [cardId]: '' }));
  };

  const removeTagFromCard = (cardId: string, tag: string) => {
    setCards((prev) => prev.map((c) => (c.id === cardId ? { ...c, tags: c.tags.filter((t) => t !== tag) } : c)));
  };

  const saveLocally = (ai?: Reflection, aiStatus?: 'pending' | 'done') => {
    const entry: SavedEntry = {
      date: activeDate,
      mood_web: mood,
      cards,
      ...(ai ? { ai_reflection: ai } : {}),
      ...(aiStatus ? { ai_status: aiStatus } : {}),
      ...(aiStatus === 'pending' ? { ai_requested_at: new Date().toISOString() } : {}),
    };
    setHistory((prev) => {
      const filtered = prev.filter((e) => e.date !== activeDate);
      return [...filtered, entry].sort((a, b) => a.date.localeCompare(b.date));
    });
    setStatus(aiStatus === 'pending' ? `Queued ${activeDate} for AI (auto-syncs when online)` : `Saved ${activeDate}`);
    setTimeout(() => setStatus(null), 2600);
  };

  const exportAllJson = () => {
    const payload = { exported_at: new Date().toISOString(), goals, entries: history, tagColors };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `reflection-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.entries)) {
        setHistory(parsed.entries);
      } else if (parsed.date && parsed.mood_web) {
        setHistory((prev) => [...prev.filter((x) => x.date !== parsed.date), parsed].sort((a, b) => a.date.localeCompare(b.date)));
      }
      if (Array.isArray(parsed.goals)) setGoals(parsed.goals);
      if (parsed.tagColors && typeof parsed.tagColors === 'object') setTagColors(parsed.tagColors);
      setStatus(`Imported ${file.name}`);
      setTimeout(() => setStatus(null), 2500);
    } catch {
      setError('Invalid JSON backup file.');
    } finally {
      e.target.value = '';
    }
  };

  const handleSaveAndReflect = async () => {
    setError(null);
    const job: ReflectingJob = { date: activeDate, startedAt: Date.now() };
    setReflectJob(job);
    try {
      localStorage.setItem(REFLECT_JOB_KEY, JSON.stringify(job));
    } catch {
      // ignore
    }
    try {
      const parsed = await runReflectionApi(activeDate, mood, cards, history, goals);
      setReflection(parsed);
      if (parsed.goal_updates?.length) {
        setGoals((prev) =>
          prev.map((g) => {
            const u = parsed.goal_updates?.find((x) => x.goal_id === g.id);
            return u ? { ...g, aiProgress: Math.max(0, Math.min(100, Math.round(u.progress_percent))), aiNote: u.note } : g;
          })
        );
      }
      if (aiConfig.autoMergeTags && parsed.tag_merge_suggestions?.length) {
        parsed.tag_merge_suggestions.forEach((s) => applyTagMergeMap(s.from, s.into));
      }
      saveLocally(parsed, 'done');
    } catch {
      setError('Ollama is unreachable right now. Saved your entry and queued it for AI automatically.');
      saveLocally(undefined, 'pending');
    } finally {
      setReflectJob(null);
      try {
        localStorage.removeItem(REFLECT_JOB_KEY);
      } catch {
        // ignore
      }
    }
  };

  const addGoal = () => {
    const title = newGoalTitle.trim();
    if (!title) return;
    setGoals((prev) => [...prev, { id: `g_${Date.now()}`, title, description: '', steps: [], aiProgress: 0, aiNote: '' }]);
    setNewGoalTitle('');
  };

  const updateGoal = (goalId: string, patch: Partial<Goal>) =>
    setGoals((prev) => prev.map((g) => (g.id === goalId ? { ...g, ...patch } : g)));

  const draftGoalWithAi = async (goal: Goal) => {
    setDraftingGoalId(goal.id);
    setError(null);
    try {
      const res = await fetch(`${activeBaseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: aiConfig.model,
          stream: false,
          format: 'json',
          messages: [
            { role: 'system', content: GOAL_DRAFT_PROMPT },
            {
              role: 'user',
              content: JSON.stringify({
                title: goal.title,
                current_description: goal.description,
                existing_steps: goal.steps.map((s) => s.label),
              }),
            },
          ],
        }),
      });
      if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
      const data = await res.json();
      const parsed: { description?: string; suggested_steps?: string[] } = JSON.parse(data.message.content);
      setGoals((prev) =>
        prev.map((g) => {
          if (g.id !== goal.id) return g;
          const existingLabels = new Set(g.steps.map((s) => s.label.toLowerCase()));
          const newSteps = (parsed.suggested_steps || [])
            .filter((s) => s && !existingLabels.has(s.toLowerCase()))
            .slice(0, 3)
            .map((label, i) => ({ id: `s_${Date.now()}_${i}`, label, done: false }));
          const steps = [...g.steps, ...newSteps];
          return { ...g, description: parsed.description || g.description, steps };
        })
      );
      setStatus(`Drafted context for "${goal.title}"`);
      setTimeout(() => setStatus(null), 2200);
    } catch (err) {
      setError(err instanceof Error ? `AI goal draft failed: ${err.message}` : 'AI goal draft failed.');
    } finally {
      setDraftingGoalId(null);
    }
  };

  const addGoalStep = (goalId: string) => {
    const label = (stepInputs[goalId] || '').trim();
    if (!label) return;
    setGoals((prev) =>
      prev.map((g) => {
        if (g.id !== goalId) return g;
        const steps = [...g.steps, { id: `s_${Date.now()}`, label, done: false }];
        const pct = Math.round((steps.filter((s) => s.done).length / steps.length) * 100);
        return { ...g, steps, aiProgress: pct };
      })
    );
    setStepInputs((prev) => ({ ...prev, [goalId]: '' }));
  };

  const toggleGoalStep = (goalId: string, stepId: string) => {
    setGoals((prev) =>
      prev.map((g) => {
        if (g.id !== goalId) return g;
        const steps = g.steps.map((s) => (s.id === stepId ? { ...s, done: !s.done } : s));
        const pct = steps.length ? Math.round((steps.filter((s) => s.done).length / steps.length) * 100) : 0;
        return { ...g, steps, aiProgress: pct };
      })
    );
  };

  const removeGoalStep = (goalId: string, stepId: string) => {
    setGoals((prev) =>
      prev.map((g) => {
        if (g.id !== goalId) return g;
        const steps = g.steps.filter((s) => s.id !== stepId);
        const pct = steps.length ? Math.round((steps.filter((s) => s.done).length / steps.length) * 100) : 0;
        return { ...g, steps, aiProgress: pct };
      })
    );
  };

  const removeGoal = (goalId: string) => setGoals((prev) => prev.filter((g) => g.id !== goalId));

  const toggleTimelineExpand = (date: string) => {
    setExpandedTimelineDates((prev) => (prev.includes(date) ? prev.filter((d) => d !== date) : [...prev, date]));
  };

  const palette: MoodPalette = reflection?.mood_palette || {
    primary: accent.primary,
    secondary: accent.secondary,
    blend_name: 'Default Mix',
  };

  const filteredTimeline = [...history]
    .reverse()
    .filter((e) => timelineTagFilter === 'all' || e.cards.some((c) => c.tags.includes(timelineTagFilter)));

  const availableYears = Array.from(new Set([new Date().getFullYear().toString(), ...history.map((e) => e.date.slice(0, 4))])).sort().reverse();
  const bookEntries = history.filter((e) => e.date.startsWith(bookYear));
  const isReflecting = Boolean(reflectJob);

  return (
    <div style={{ minHeight: '100vh', background: '#0b0d12', color: '#e5e7eb', padding: '1.25rem 1rem 3rem', fontFamily: 'Inter, system-ui, -apple-system, sans-serif' }}>
      <style>{`
        @media print { .no-print { display: none !important; } body { background: #fff !important; color: #000 !important; } }
        * { box-sizing: border-box; }
        button:hover { filter: brightness(1.08); }
        textarea:focus, input:focus, select:focus { border-color: ${accent.primary} !important; }
        @keyframes pulseSlide {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(300%); }
        }
        .tag-scroll::-webkit-scrollbar { height: 4px; }
        .tag-scroll::-webkit-scrollbar-thumb { background: #2e3345; border-radius: 999px; }
      `}</style>

      <input ref={fileInputRef} type="file" accept=".json" onChange={handleImportJson} style={{ display: 'none' }} />

      <div style={{ maxWidth: 680, margin: '0 auto' }}>
        <header className="no-print" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.15rem', gap: '0.5rem', position: 'relative' }}>
          {showSyncDot && (() => {
            const fresh = lastSyncAt !== null && Date.now() - lastSyncAt < 30000;
            const color = fresh && syncCount >= 2 ? '#22c55e' : lastSyncAt ? '#f59e0b' : '#6b7280';
            const label = fresh && syncCount >= 2
              ? `Connected (auto-syncing, ${syncCount} syncs)`
              : lastSyncAt
                ? `One-off sync (last: ${new Date(lastSyncAt).toLocaleTimeString()})`
                : 'Not synced';
            return (
              <span
                title={label}
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  width: 12,
                  height: 12,
                  border: '2px solid #0b0d12',
                  zIndex: 50,
                  borderRadius: 999,
                  backgroundColor: color,
                  boxShadow: fresh && syncCount >= 2 ? '0 0 6px #22c55e' : undefined,
                  pointerEvents: 'auto',
                  cursor: 'help',
                }}
              />
            );
          })()}
          {(reflectJob || aiPaused) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
              <button
                type="button"
                onClick={() => {
                  const next = !aiPausedRef.current;
                  aiPausedRef.current = next;
                  setAiPaused(next);
                  if (next) {
                    aiAbortRef.current?.abort();
                    setStatus('AI generation paused (will resume from queue)');
                  } else {
                    setStatus('Resuming AI generation queue...');
                  }
                }}
                style={{ fontSize: '0.72rem', padding: '0.2rem 0.45rem' }}
              >
                {aiPaused ? 'Resume AI' : 'Pause AI'}
              </button>
              <button
                type="button"
                onClick={() => {
                  aiPausedRef.current = true;
                  setAiPaused(true);
                  aiAbortRef.current?.abort();
                  setStatus('AI generation stopped');
                }}
                style={{ fontSize: '0.72rem', padding: '0.2rem 0.45rem' }}
              >
                Stop AI
              </button>
            </div>
          )}
          {!isNarrow ? (
            <nav style={{ display: 'flex', gap: '0.25rem', background: '#13161f', border: '1px solid #232735', padding: '0.25rem', borderRadius: 12 }}>
              {(['checkin', 'goals', 'timeline', 'book'] as Tab[]).map((t) => {
                const active = tab === t;
                return (
                  <button
                    key={t}
                    onClick={() => setTab(t)}
                    style={{
                      padding: '0.45rem 0.9rem',
                      borderRadius: 9,
                      border: 'none',
                      background: active ? '#1e2433' : 'transparent',
                      color: active ? '#fff' : '#9ca3af',
                      fontSize: '0.84rem',
                      fontWeight: active ? 600 : 500,
                      cursor: 'pointer',
                      textTransform: 'capitalize',
                      boxShadow: active ? `inset 0 0 0 1px ${accent.primary}88` : 'none',
                    }}
                  >
                    {t === 'checkin' ? 'Check-In' : t}
                  </button>
                );
              })}
            </nav>
          ) : (
            <div style={{ position: 'relative' }}>
              <button
                onClick={() => setWaffleOpen((o) => !o)}
                aria-label="Menu"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.45rem',
                  padding: '0.45rem 0.75rem',
                  borderRadius: 10,
                  border: '1px solid #232735',
                  background: '#13161f',
                  color: '#f4f4f5',
                  fontSize: '0.86rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  textTransform: 'capitalize',
                }}
              >
                <WaffleIcon />
                {tab === 'checkin' ? 'Check-In' : tab}
              </button>
              {waffleOpen && (
                <div
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    left: 0,
                    minWidth: 160,
                    background: '#13161f',
                    border: '1px solid #2a3042',
                    borderRadius: 12,
                    padding: '0.35rem',
                    boxShadow: '0 12px 32px rgba(0,0,0,0.55)',
                    zIndex: 40,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '0.2rem',
                  }}
                >
                  {(['checkin', 'goals', 'timeline', 'book'] as Tab[]).map((t) => (
                    <button
                      key={t}
                      onClick={() => {
                        setTab(t);
                        setWaffleOpen(false);
                      }}
                      style={{
                        padding: '0.5rem 0.75rem',
                        borderRadius: 8,
                        border: 'none',
                        background: tab === t ? `${accent.primary}33` : 'transparent',
                        color: tab === t ? '#fff' : '#d4d4d8',
                        textAlign: 'left',
                        fontSize: '0.86rem',
                        cursor: 'pointer',
                        textTransform: 'capitalize',
                      }}
                    >
                      {t === 'checkin' ? 'Check-In' : t}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexShrink: 0 }}>
            {pendingCount > 0 && (
              <button
                onClick={() => setTab('timeline')}
                title={`${pendingCount} entr${pendingCount === 1 ? 'y' : 'ies'} queued for AI`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '0.35rem',
                  height: 38,
                  padding: '0 0.65rem',
                  borderRadius: 10,
                  border: '1px solid #92400e',
                  background: '#451a03',
                  color: '#fbbf24',
                  fontSize: '0.78rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <QueueIcon />
                {pendingCount}
              </button>
            )}
            <button
              onClick={() => setShowSettings(true)}
              title="Settings"
              aria-label="Settings"
              style={{
                position: 'relative',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 38,
                height: 38,
                borderRadius: 10,
                border: '1px solid #232735',
                background: showSettings ? '#1e2433' : '#13161f',
                color: '#d4d4d8',
                cursor: 'pointer',
              }}
            >
              <GearIcon />
              {vaultHandle && (
                <span style={{ position: 'absolute', top: 6, right: 6, width: 7, height: 7, borderRadius: 999, background: '#10b981', boxShadow: '0 0 0 2px #13161f' }} />
              )}
            </button>
          </div>
        </header>

        {showSettings && (
          <div
            className="no-print"
            onClick={() => setShowSettings(false)}
            style={{
              position: 'fixed',
              inset: 0,
              background: 'rgba(0,0,0,0.65)',
              backdropFilter: 'blur(6px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '1rem',
              zIndex: 50,
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: '100%',
                maxWidth: 480,
                maxHeight: '90vh',
                overflowY: 'auto',
                background: '#13161f',
                border: '1px solid #2a3042',
                borderRadius: 16,
                padding: '1.25rem',
                boxShadow: '0 20px 60px rgba(0,0,0,0.55)',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', paddingBottom: '0.75rem', borderBottom: '1px solid #232735' }}>
                <h2 style={{ fontSize: '1.1rem', margin: 0 }}>Settings</h2>
                <button onClick={() => setShowSettings(false)} style={{ background: 'transparent', border: 'none', color: '#9ca3af', fontSize: '1.25rem', cursor: 'pointer' }}>×</button>
              </div>

              <div style={{ marginBottom: '1.15rem' }}>
                <span style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.5rem' }}>App Accent</span>
                <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
                  {ACCENT_PRESETS.map((preset) => {
                    const active = aiConfig.accentName === preset.name;
                    return (
                      <button
                        key={preset.name}
                        onClick={() => setAiConfig((prev) => ({ ...prev, accentName: preset.name }))}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.35rem',
                          padding: '0.3rem 0.65rem',
                          borderRadius: 999,
                          border: active ? `1px solid ${preset.primary}` : '1px solid #2e3345',
                          background: active ? `${preset.primary}22` : '#0b0d12',
                          color: active ? '#fff' : '#9ca3af',
                          fontSize: '0.78rem',
                          cursor: 'pointer',
                        }}
                      >
                        <span style={{ width: 10, height: 10, borderRadius: 999, background: `linear-gradient(135deg, ${preset.primary}, ${preset.secondary})` }} />
                        {preset.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div style={{ marginBottom: '1.15rem', paddingTop: '0.9rem', borderTop: '1px solid #232735' }}>
                <span style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.5rem' }}>AI Backend</span>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '0.4rem', marginBottom: '0.7rem' }}>
                  {(
                    [
                      { id: 'local', label: 'Local Mac' },
                      { id: 'tag_along', label: 'Tag Along' },
                      { id: 'remote', label: 'Server' },
                    ] as { id: AiMode; label: string }[]
                  ).map((opt) => {
                    const active = aiConfig.mode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        onClick={() => {
                          setAiConfig((prev) => ({ ...prev, mode: opt.id }));
                          setConnStatus(null);
                        }}
                        style={{
                          padding: '0.45rem 0.5rem',
                          borderRadius: 8,
                          border: active ? `1px solid ${accent.primary}` : '1px solid #2e3345',
                          background: active ? `${accent.primary}22` : '#0b0d12',
                          color: active ? '#fff' : '#9ca3af',
                          fontSize: '0.8rem',
                          cursor: 'pointer',
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>

                {aiConfig.mode === 'tag_along' && (
                  <div style={{ marginBottom: '0.65rem' }}>
                    <label style={{ display: 'block', fontSize: '0.74rem', color: '#9ca3af', marginBottom: '0.25rem' }}>Mac Ollama URL (Tailscale or Wi-Fi)</label>
                    <input value={aiConfig.macUrl} onChange={(e) => setAiConfig((prev) => ({ ...prev, macUrl: e.target.value }))} style={{ ...inputStyle, width: '100%' }} />
                  </div>
                )}

                {aiConfig.mode === 'remote' && (
                  <div style={{ marginBottom: '0.65rem' }}>
                    <label style={{ display: 'block', fontSize: '0.74rem', color: '#9ca3af', marginBottom: '0.25rem' }}>Remote Server Ollama URL</label>
                    <input value={aiConfig.remoteUrl} onChange={(e) => setAiConfig((prev) => ({ ...prev, remoteUrl: e.target.value }))} style={{ ...inputStyle, width: '100%' }} />
                  </div>
                )}

                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.6rem' }}>
                  <select value={aiConfig.model} onChange={(e) => setAiConfig((prev) => ({ ...prev, model: e.target.value }))} style={{ ...inputStyle, flex: 1, minWidth: 140 }}>
                    {Array.from(new Set([aiConfig.model, ...availableModels])).map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                  <button onClick={testAiConnection} style={{ padding: '0.5rem 0.85rem', background: '#1e2433', border: '1px solid #353c52', color: '#f4f4f5', borderRadius: 8, fontSize: '0.8rem', cursor: 'pointer' }}>
                    Test Connection
                  </button>
                </div>

                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: '#d4d4d8', cursor: 'pointer' }}>
                  <input type="checkbox" checked={aiConfig.autoMergeTags} onChange={(e) => setAiConfig((prev) => ({ ...prev, autoMergeTags: e.target.checked }))} />
                  Auto-group & merge similar tags during reflection
                </label>

                {connStatus && <div style={{ marginTop: '0.45rem', fontSize: '0.78rem', color: connStatus.startsWith('Connected') ? '#6ee7b7' : '#fca5a5' }}>{connStatus}</div>}
              </div>

              <div style={{ marginBottom: '1rem', paddingTop: '0.9rem', borderTop: '1px solid #232735' }}>
                <span style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.55rem' }}>Local Network Sync (Wi-Fi)</span>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: '#d4d4d8', cursor: 'pointer', marginBottom: '0.55rem' }}>
                  <input
                    type="checkbox"
                    checked={aiConfig.lanSyncEnabled}
                    onChange={(e) => setAiConfig((prev) => ({ ...prev, lanSyncEnabled: e.target.checked }))}
                  />
                  Discover & sync with nearby devices on same Wi-Fi
                </label>
                {aiConfig.lanSyncEnabled && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginBottom: '0.4rem' }}>
                    {lanStatus && <div style={{ fontSize: '0.75rem', color: '#9ca3af' }}>{lanStatus}</div>}
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.78rem', color: '#d1d5db', marginTop: 6, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={showSyncDot}
                        onChange={(e) => setShowSyncDot(e.target.checked)}
                      />
                      Show sync status dot on homepage
                    </label>
                    {dataSaverRestricted && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem", padding: "0.55rem 0.7rem", borderRadius: 8, background: "rgba(245, 158, 11, 0.12)", border: "1px solid rgba(245, 158, 11, 0.4)", fontSize: "0.75rem", color: "#fbbf24" }}>
                  <span>Data Saver is blocking LAN sync</span>
                  <button
                    onClick={() => (window as any).AndroidDataSaver?.openSettings?.()}
                    style={{ padding: "0.25rem 0.55rem", borderRadius: 6, background: "#f59e0b", color: "#111", border: "none", fontWeight: 600, fontSize: "0.72rem", whiteSpace: "nowrap" }}
                  >
                    Allow
                  </button>
                </div>
              )}
              <button
                      onClick={() => setShowQrPair((v) => !v)}
                      style={{ alignSelf: 'flex-start', fontSize: '0.75rem', padding: '0.35rem 0.65rem', borderRadius: 6 }}
                    >
                      {showQrPair ? 'Hide QR Pairing' : 'Pair via QR / IP'}
                    </button>
                    {showQrPair && (
                      <QrPairModal
                        onClose={() => setShowQrPair(false)}
                        onPaired={() => {
                          invoke<{ name: string; addr: string }[]>("list_lan_peers")
                            .then(setLanPeers)
                            .catch(() => {});
                        }}
                      />
                    )}
                    {lanPeers.length === 0 ? (
                      <div style={{ fontSize: '0.78rem', color: '#6b7280', padding: '0.45rem 0.65rem', background: '#0b0d12', border: '1px dashed #2e3345', borderRadius: 8 }}>
                        Searching for other devices running Emotion Tracker...
                      </div>
                    ) : (
                      lanPeers.map((peer) => (
                        <div key={peer.addr} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '0.45rem 0.65rem', background: '#0b0d12', border: '1px solid #2e3345', borderRadius: 8 }}>
                          <div>
                            <div style={{ fontSize: '0.82rem', color: '#f4f4f5', fontWeight: 500 }}>{peer.name}</div>
                            <div style={{ fontSize: '0.7rem', color: '#6b7280' }}>{peer.addr}</div>
                          </div>
                          <button
                            onClick={() => syncWithLanPeer(peer)}
                            style={{ padding: '0.28rem 0.65rem', background: '#1e2433', border: `1px solid ${accent.primary}`, color: '#f4f4f5', borderRadius: 6, fontSize: '0.76rem', cursor: 'pointer' }}
                          >
                            Sync Now
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              <div style={{ marginBottom: '1rem', paddingTop: '0.9rem', borderTop: '1px solid #232735' }}>
                <span style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.55rem' }}>Vault Sync & Backup</span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                  <button
                    onClick={linkVaultFolder}
                    style={{
                      width: '100%',
                      padding: '0.55rem 0.85rem',
                      borderRadius: 8,
                      border: vaultHandle ? '1px solid #10b981' : '1px solid #2e3345',
                      background: vaultHandle ? '#064e3b66' : '#0b0d12',
                      color: vaultHandle ? '#a7f3d0' : '#e4e4e7',
                      fontSize: '0.84rem',
                      textAlign: 'left',
                      cursor: 'pointer',
                      display: 'flex',
                      justifyContent: 'space-between',
                    }}
                  >
                    <span>{vaultHandle ? `Syncing: ${vaultHandle.name}` : 'Link Syncthing Vault Folder'}</span>
                    <span style={{ fontSize: '0.74rem', opacity: 0.8 }}>{vaultHandle ? '● Active' : 'Browse'}</span>
                  </button>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                    <button onClick={() => fileInputRef.current?.click()} style={{ padding: '0.5rem', background: '#0b0d12', border: '1px solid #2e3345', color: '#d4d4d8', borderRadius: 8, fontSize: '0.82rem', cursor: 'pointer' }}>Import JSON</button>
                    <button onClick={exportAllJson} style={{ padding: '0.5rem', background: '#0b0d12', border: '1px solid #2e3345', color: '#d4d4d8', borderRadius: 8, fontSize: '0.82rem', cursor: 'pointer' }}>Export JSON</button>
                  </div>
                </div>
              </div>

              <div style={{ marginBottom: '1rem', paddingTop: '0.9rem', borderTop: '1px solid #232735' }}>
                <span style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.55rem' }}>App Updates{appVersion ? ` · v${appVersion}` : ''}</span>
                <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.82rem', color: '#d4d4d8', cursor: 'pointer', marginBottom: '0.6rem' }}>
                  <input
                    type="checkbox"
                    checked={aiConfig.autoCheckUpdates}
                    onChange={(e) => setAiConfig((prev) => ({ ...prev, autoCheckUpdates: e.target.checked }))}
                  />
                  Always check for updates on launch
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                  <button
                    onClick={() => checkForUpdates(false)}
                    disabled={checkingUpdate}
                    style={{
                      padding: '0.45rem 0.85rem',
                      background: '#1e2433',
                      border: '1px solid #353c52',
                      color: '#f4f4f5',
                      borderRadius: 8,
                      fontSize: '0.8rem',
                      cursor: checkingUpdate ? 'wait' : 'pointer',
                    }}
                  >
                    {checkingUpdate ? 'Checking...' : 'Check for Updates'}
                  </button>
                  {updateStatus && (
                    <span style={{ fontSize: '0.78rem', color: updateStatus.includes("failed") ? '#fca5a5' : '#9ca3af' }}>
                      {updateStatus}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ paddingTop: '0.8rem', borderTop: '1px solid #232735', display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: '#9ca3af' }}>
                <span>Daily Reflection</span>
                <span>{history.length} saved day{history.length === 1 ? '' : 's'}</span>
              </div>
            </div>
          </div>
        )}

        {status && (
          <div className="no-print" style={{ marginBottom: '0.85rem', padding: '0.5rem 0.75rem', background: '#064e3b44', border: '1px solid #10b98166', borderRadius: 10, fontSize: '0.8rem', color: '#6ee7b7', textAlign: 'center' }}>
            {status}
          </div>
        )}
        {error && (
          <div className="no-print" style={{ marginBottom: '0.85rem', padding: '0.6rem 0.75rem', background: '#2c1517', border: '1px solid #7f1d1d', borderRadius: 10, color: '#fca5a5', fontSize: '0.84rem' }}>
            {error}
          </div>
        )}

        {tab === 'checkin' && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', gap: '0.5rem', flexWrap: 'wrap' }}>
              <div>
                <h1 style={{ fontSize: '1.5rem', margin: 0, letterSpacing: '-0.02em' }}>Daily Reflection</h1>
                <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', marginTop: '0.35rem', flexWrap: 'wrap' }}>
                  <input type="date" value={activeDate} onChange={(e) => loadDateIntoEditor(e.target.value)} style={{ ...inputStyle, padding: '0.22rem 0.5rem', fontSize: '0.8rem' }} />
                  {isDirty ? (
                    <button
                      onClick={handleResetClick}
                      title={confirmReset ? 'Click again to revert changes' : 'Click to reset changes'}
                      style={{
                        padding: '0.2rem 0.55rem',
                        borderRadius: 999,
                        border: confirmReset ? '1px solid #ef4444' : '1px solid #92400e',
                        background: confirmReset ? '#7f1d1d' : '#451a03',
                        color: confirmReset ? '#fff' : '#fbbf24',
                        fontSize: '0.72rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      {confirmReset ? 'Reset?' : 'Edited'}
                    </button>
                  ) : !hasSavedActiveDate ? (
                    <span
                      style={{
                        padding: '0.2rem 0.55rem',
                        borderRadius: 999,
                        border: '1px solid #2e3345',
                        background: '#13161f',
                        color: '#9ca3af',
                        fontSize: '0.72rem',
                        fontWeight: 600,
                      }}
                    >
                      New
                    </span>
                  ) : null}
                  {hasSavedActiveDate && (
                    <MinusButton
                      onClick={() => handleDeleteClick(activeDate)}
                      confirming={confirmDeleteDate === activeDate}
                      title="Delete day"
                    />
                  )}
                </div>
              </div>
              <span style={{ fontSize: '0.78rem', padding: '0.3rem 0.75rem', borderRadius: 999, background: `linear-gradient(135deg, ${palette.primary}33, ${palette.secondary}33)`, border: `1px solid ${palette.primary}88`, color: '#f3f4f6', fontWeight: 500 }}>
                {palette.blend_name}
              </span>
            </div>

            <div style={{ ...cardStyle, display: 'flex', justifyContent: 'center', marginBottom: '1.15rem', padding: '1rem' }}>
              <MoodSvg mood={mood} palette={palette} size={340} interactive svgRef={svgRef} dragging={dragging} setDragging={setDragging} onDragAxis={updateFromPointer} />
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem', marginBottom: '0.9rem' }}>
              {cards.map((card) => {
                const suggestions = allKnownTags.filter(
                  (t) => !card.tags.includes(t) && t.includes((tagInputs[card.id] || '').trim().toLowerCase())
                );
                return (
                  <div key={card.id} style={cardStyle}>
                    <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center', marginBottom: '0.65rem' }}>
                      <input
                        value={card.title}
                        onChange={(e) => updateCard(card.id, { title: e.target.value })}
                        style={{ flex: 1, background: 'transparent', border: 'none', borderBottom: '1px solid #2e3345', color: '#f4f4f5', fontSize: '1rem', fontWeight: 600, padding: '0.2rem 0', outline: 'none' }}
                      />
                      {cards.length > 1 && <MinusButton onClick={() => removeCard(card.id)} title="Remove card" />}
                    </div>

                    <textarea
                      rows={3}
                      value={card.body}
                      onChange={(e) => updateCard(card.id, { body: e.target.value })}
                      placeholder="Write whatever stood out here..."
                      style={{ ...inputStyle, width: '100%', padding: '0.65rem', marginBottom: '0.65rem', resize: 'vertical' }}
                    />

                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center', marginBottom: suggestions.length > 0 ? '0.45rem' : goals.length ? '0.6rem' : 0 }}>
                      {card.tags.map((tag) => {
                        const c = getTagColor(tag);
                        return (
                          <span
                            key={tag}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '0.3rem',
                              background: `${c}26`,
                              border: `1px solid ${c}88`,
                              color: '#f4f4f5',
                              padding: '0.18rem 0.55rem',
                              borderRadius: 999,
                              fontSize: '0.76rem',
                            }}
                          >
                            <button
                              onClick={() => cycleTagColor(tag)}
                              title="Click to cycle tag color"
                              style={{ width: 9, height: 9, borderRadius: 999, background: c, border: 'none', padding: 0, cursor: 'pointer' }}
                            />
                            #{tag}
                            <button onClick={() => removeTagFromCard(card.id, tag)} style={{ background: 'none', border: 'none', color: '#d4d4d8', cursor: 'pointer', padding: 0, fontSize: '0.9rem', lineHeight: 1 }}>×</button>
                          </span>
                        );
                      })}
                      <input
                        value={tagInputs[card.id] || ''}
                        onChange={(e) => setTagInputs((prev) => ({ ...prev, [card.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ',') {
                            e.preventDefault();
                            addTagToCard(card.id, tagInputs[card.id] || '');
                          }
                        }}
                        placeholder="+ tag"
                        style={{ background: 'transparent', border: '1px dashed #353c52', borderRadius: 999, padding: '0.18rem 0.55rem', color: '#d4d4d8', fontSize: '0.76rem', width: 78, outline: 'none' }}
                      />
                    </div>

                    {suggestions.length > 0 && (
                      <div
                        className="tag-scroll"
                        style={{
                          display: 'flex',
                          gap: '0.35rem',
                          overflowX: 'auto',
                          scrollSnapType: 'x mandatory',
                          paddingBottom: '0.3rem',
                          marginBottom: goals.length ? '0.5rem' : 0,
                        }}
                      >
                        {suggestions.map((s) => {
                          const sc = getTagColor(s);
                          return (
                            <button
                              key={s}
                              onClick={() => addTagToCard(card.id, s)}
                              style={{
                                scrollSnapAlign: 'start',
                                flexShrink: 0,
                                background: '#0b0d12',
                                border: `1px solid ${sc}66`,
                                color: '#d4d4d8',
                                borderRadius: 999,
                                padding: '0.15rem 0.55rem',
                                fontSize: '0.72rem',
                                cursor: 'pointer',
                              }}
                            >
                              + #{s}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {goals.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', alignItems: 'center', paddingTop: '0.55rem', borderTop: '1px solid #232735' }}>
                        <span style={{ fontSize: '0.73rem', color: '#9ca3af' }}>Link goal:</span>
                        {goals.map((g) => {
                          const linked = (card.linkedGoalIds || []).includes(g.id);
                          return (
                            <button
                              key={g.id}
                              onClick={() => toggleGoalLink(card.id, g.id)}
                              style={{
                                fontSize: '0.73rem',
                                padding: '0.18rem 0.55rem',
                                borderRadius: 999,
                                border: linked ? `1px solid ${accent.primary}` : '1px solid #2e3345',
                                background: linked ? `${accent.primary}33` : 'transparent',
                                color: linked ? '#fff' : '#9ca3af',
                                cursor: 'pointer',
                              }}
                            >
                              {linked ? '✓ ' : ''}{g.title}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <button
              onClick={addCard}
              style={{
                width: '100%',
                padding: '0.62rem',
                background: '#064e3b33',
                color: '#6ee7b7',
                border: '1px dashed #10b98188',
                borderRadius: 12,
                fontSize: '0.88rem',
                fontWeight: 600,
                cursor: 'pointer',
                marginBottom: '1rem',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '0.4rem',
              }}
            >
              <span style={{ fontSize: '1.05rem', lineHeight: 1 }}>+</span> Add Reflection Card
            </button>

            <div style={{ display: 'flex', gap: '0.6rem', alignItems: 'center' }}>
              <button
                onClick={handleSaveAndReflect}
                disabled={isReflecting}
                style={{
                  flex: 1,
                  padding: '0.78rem',
                  background: `linear-gradient(135deg, ${accent.primary}, ${accent.secondary})`,
                  color: '#fff',
                  border: 'none',
                  borderRadius: 10,
                  fontSize: '0.94rem',
                  fontWeight: 600,
                  cursor: isReflecting ? 'wait' : 'pointer',
                  opacity: isReflecting ? 0.75 : 1,
                }}
              >
                {isReflecting ? 'Reflecting…' : hasSavedActiveDate ? 'Re-reflect' : 'Save & Reflect'}
              </button>
              <button
                onClick={() => saveLocally()}
                title="Save without running AI"
                style={{
                  padding: '0.78rem 1rem',
                  background: 'transparent',
                  color: '#9ca3af',
                  border: '1px solid #2e3345',
                  borderRadius: 10,
                  fontSize: '0.84rem',
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                Save Only
              </button>
            </div>

            {isReflecting && (
              <div className="no-print" style={{ marginTop: '0.75rem', padding: '0.65rem 0.85rem', background: '#13161f', border: `1px solid ${accent.primary}66`, borderRadius: 12 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.78rem', color: '#e4e4e7', marginBottom: '0.4rem' }}>
                  <span>Reflecting on {reflectJob?.date}…</span>
                  <span style={{ color: '#9ca3af' }}>{elapsedSec}s</span>
                </div>
                <div style={{ height: 5, background: '#0b0d12', borderRadius: 999, overflow: 'hidden' }}>
                  <div
                    style={{
                      width: '35%',
                      height: '100%',
                      background: `linear-gradient(90deg, ${accent.primary}, ${accent.secondary})`,
                      borderRadius: 999,
                      animation: 'pulseSlide 1.3s ease-in-out infinite',
                    }}
                  />
                </div>
              </div>
            )}

            {reflection && (
              <div style={{ ...cardStyle, marginTop: '1.25rem', border: `1px solid ${palette.primary}66` }}>
                <h2 style={{ fontSize: '1.02rem', margin: '0 0 0.75rem', color: palette.primary }}>Reflection · {reflection.mood_palette?.blend_name}</h2>
                {reflection.highlights?.length > 0 && (
                  <div style={{ marginBottom: '0.8rem' }}>
                    <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.3rem' }}>Highlights</div>
                    <ul style={{ margin: 0, paddingLeft: '1.15rem', fontSize: '0.9rem', lineHeight: 1.55 }}>{reflection.highlights.map((h, i) => <li key={i}>{h}</li>)}</ul>
                  </div>
                )}
                {reflection.insight && (
                  <div style={{ marginBottom: '0.8rem' }}>
                    <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.2rem' }}>Insight</div>
                    <p style={{ margin: 0, fontSize: '0.9rem', lineHeight: 1.55 }}>{reflection.insight}</p>
                  </div>
                )}
                {reflection.patterns_noticed && (
                  <div style={{ marginBottom: '0.8rem' }}>
                    <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.2rem' }}>Patterns</div>
                    <p style={{ margin: 0, fontSize: '0.88rem', color: '#d4d4d8' }}>{reflection.patterns_noticed}</p>
                  </div>
                )}
                {reflection.follow_up_questions?.length > 0 && (
                  <div style={{ marginBottom: reflection.tag_merge_suggestions?.length ? '0.8rem' : 0 }}>
                    <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.3rem' }}>Questions</div>
                    <ul style={{ margin: 0, paddingLeft: '1.15rem', fontSize: '0.88rem', color: '#e4e4e7' }}>{reflection.follow_up_questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
                  </div>
                )}
                {!aiConfig.autoMergeTags && reflection.tag_merge_suggestions?.length > 0 && (
                  <div style={{ paddingTop: '0.7rem', borderTop: '1px solid #232735' }}>
                    <div style={{ fontSize: '0.72rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: '#9ca3af', marginBottom: '0.4rem' }}>Tag Suggestions</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem' }}>
                      {reflection.tag_merge_suggestions.map((s, i) => (
                        <button key={i} onClick={() => applyTagMergeMap(s.from, s.into)} title={s.reason} style={{ background: '#1e2433', border: `1px solid ${accent.primary}`, color: '#c7d2fe', borderRadius: 999, padding: '0.25rem 0.6rem', fontSize: '0.78rem', cursor: 'pointer' }}>
                          Merge #{s.from} → #{s.into}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {tab === 'goals' && (
          <div>
            <h1 style={{ fontSize: '1.5rem', margin: '0 0 0.25rem', letterSpacing: '-0.02em' }}>Goals & Milestones</h1>
            <p style={{ color: '#9ca3af', fontSize: '0.86rem', marginBottom: '1rem' }}>Describe what each goal is about manually or with AI. That context feeds into every reflection.</p>
            <div style={{ display: 'flex', gap: '0.5rem', marginBottom: '1.25rem' }}>
              <input value={newGoalTitle} onChange={(e) => setNewGoalTitle(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addGoal()} placeholder="New big goal..." style={{ ...inputStyle, flex: 1 }} />
              <button onClick={addGoal} style={{ padding: '0.55rem 1.05rem', background: '#10b981', color: '#052e16', border: 'none', borderRadius: 8, fontWeight: 700, fontSize: '0.88rem', cursor: 'pointer' }}>+ Goal</button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
              {goals.map((g) => (
                <div key={g.id} style={cardStyle}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.55rem', gap: '0.5rem' }}>
                    <input value={g.title} onChange={(e) => updateGoal(g.id, { title: e.target.value })} style={{ flex: 1, background: 'transparent', border: 'none', color: '#f4f4f5', fontSize: '1.05rem', fontWeight: 600, padding: 0, outline: 'none' }} />
                    <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.84rem', color: accent.primary, fontWeight: 600 }}>{g.aiProgress}%</span>
                      <button onClick={() => draftGoalWithAi(g)} disabled={draftingGoalId === g.id} style={{ background: '#1e2433', border: `1px solid ${accent.primary}`, color: '#e4e4e7', borderRadius: 6, padding: '0.2rem 0.55rem', fontSize: '0.74rem', cursor: 'pointer' }}>
                        {draftingGoalId === g.id ? 'Drafting...' : 'AI Draft'}
                      </button>
                      <MinusButton onClick={() => removeGoal(g.id)} title="Remove goal" />
                    </div>
                  </div>
                  <textarea rows={2} value={g.description} onChange={(e) => updateGoal(g.id, { description: e.target.value })} placeholder="What is this goal about, and what does progress look like?" style={{ ...inputStyle, width: '100%', fontSize: '0.84rem', marginBottom: '0.65rem', resize: 'vertical' }} />
                  <div style={{ position: 'relative', height: 10, background: '#0b0d12', borderRadius: 999, overflow: 'hidden', border: '1px solid #232735', marginBottom: '0.5rem' }}>
                    <div style={{ width: `${g.aiProgress}%`, height: '100%', background: `linear-gradient(90deg, ${accent.primary}, ${accent.secondary})`, transition: 'width 0.3s ease' }} />
                    {g.steps.map((_, i) => (
                      <div key={i} style={{ position: 'absolute', top: 0, bottom: 0, left: `${((i + 1) / Math.max(g.steps.length, 1)) * 100}%`, width: 2, background: '#0b0d12' }} />
                    ))}
                  </div>
                  {g.aiNote && <p style={{ fontSize: '0.8rem', color: '#a1a1aa', margin: '0.2rem 0 0.65rem' }}>{g.aiNote}</p>}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem', marginBottom: '0.65rem' }}>
                    {g.steps.map((s) => (
                      <div key={s.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.88rem', cursor: 'pointer', color: s.done ? '#6ee7b7' : '#e4e4e7' }}>
                          <input type="checkbox" checked={s.done} onChange={() => toggleGoalStep(g.id, s.id)} />
                          <span style={{ textDecoration: s.done ? 'line-through' : 'none' }}>{s.label}</span>
                        </label>
                        <MinusButton onClick={() => removeGoalStep(g.id, s.id)} title="Remove step" />
                      </div>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: '0.4rem' }}>
                    <input value={stepInputs[g.id] || ''} onChange={(e) => setStepInputs((prev) => ({ ...prev, [g.id]: e.target.value }))} onKeyDown={(e) => e.key === 'Enter' && addGoalStep(g.id)} placeholder="Add small step / notch..." style={{ ...inputStyle, flex: 1, padding: '0.4rem 0.6rem', fontSize: '0.84rem' }} />
                    <button onClick={() => addGoalStep(g.id)} style={{ padding: '0.4rem 0.75rem', background: '#064e3b55', color: '#6ee7b7', border: '1px solid #10b98188', borderRadius: 6, fontSize: '0.8rem', fontWeight: 600, cursor: 'pointer' }}>+ Step</button>
                  </div>
                </div>
              ))}
              {goals.length === 0 && <p style={{ color: '#9ca3af', fontSize: '0.9rem' }}>No goals yet. Add your first big goal above.</p>}
            </div>
          </div>
        )}

        {tab === 'timeline' && (
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', flexWrap: 'wrap', gap: '0.5rem' }}>
              <h1 style={{ fontSize: '1.5rem', margin: 0, letterSpacing: '-0.02em' }}>Timeline</h1>
              <select value={timelineTagFilter} onChange={(e) => setTimelineTagFilter(e.target.value)} style={{ ...inputStyle, padding: '0.35rem 0.65rem', fontSize: '0.82rem' }}>
                <option value="all">All tags</option>
                {allKnownTags.map((t) => <option key={t} value={t}>#{t}</option>)}
              </select>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.7rem', maxHeight: '74vh', overflowY: 'auto', paddingRight: '0.2rem' }}>
              {filteredTimeline.map((entry) => {
                const p = entry.ai_reflection?.mood_palette || palette;
                const expanded = expandedTimelineDates.includes(entry.date);
                const tags = Array.from(new Set(entry.cards.flatMap((c) => c.tags)));
                const summary = entry.ai_reflection?.highlights?.[0] || entry.cards.find((c) => c.body)?.body?.slice(0, 110) || 'No notes recorded.';
                return (
                  <div key={entry.date} style={{ background: '#13161f', border: `1px solid ${expanded ? p.primary : '#232735'}`, borderRadius: 14, overflow: 'hidden' }}>
                    <button onClick={() => toggleTimelineExpand(entry.date)} style={{ width: '100%', background: 'transparent', border: 'none', color: 'inherit', padding: '0.9rem 1.05rem', textAlign: 'left', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
                          <span style={{ width: 11, height: 11, borderRadius: 999, background: `linear-gradient(135deg, ${p.primary}, ${p.secondary})` }} />
                          <strong style={{ fontSize: '0.96rem' }}>{entry.date}</strong>
                          <span style={{ fontSize: '0.76rem', color: '#a5b4fc' }}>{p.blend_name}</span>
                          {entry.ai_status === 'pending' && (
                            <span style={{ fontSize: '0.68rem', color: '#fbbf24', background: '#451a03', padding: '0.1rem 0.45rem', borderRadius: 999 }}>Queued AI</span>
                          )}
                        </div>
                        <span style={{ fontSize: '0.75rem', color: '#9ca3af' }}>{expanded ? '▲' : '▼'}</span>
                      </div>
                      {!expanded && (
                        <div style={{ fontSize: '0.85rem', color: '#d4d4d8', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {summary}
                        </div>
                      )}
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.3rem' }}>
                        {tags.map((t) => {
                          const c = getTagColor(t);
                          return (
                            <span key={t} style={{ fontSize: '0.7rem', color: '#e4e4e7', background: `${c}26`, border: `1px solid ${c}66`, padding: '0.08rem 0.45rem', borderRadius: 999 }}>#{t}</span>
                          );
                        })}
                      </div>
                    </button>

                    {expanded && (
                      <div style={{ padding: '0 1.05rem 1.05rem', borderTop: '1px solid #232735' }}>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.45rem', padding: '0.65rem 0', alignItems: 'center' }}>
                          <button onClick={() => loadDateIntoEditor(entry.date, true)} style={{ background: '#1e2433', border: '1px solid #2e3345', color: '#f4f4f5', borderRadius: 6, padding: '0.25rem 0.6rem', fontSize: '0.76rem', cursor: 'pointer' }}>Edit</button>
                          <MinusButton
                            onClick={() => handleDeleteClick(entry.date)}
                            confirming={confirmDeleteDate === entry.date}
                            title="Delete entry"
                          />
                        </div>
                        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '0.75rem' }}>
                          <MoodSvg mood={entry.mood_web} palette={p} size={220} />
                        </div>
                        {entry.cards.map((c) => (
                          <div key={c.id} style={{ marginBottom: '0.6rem', padding: '0.65rem', background: '#0b0d12', borderRadius: 8 }}>
                            <div style={{ fontWeight: 600, fontSize: '0.9rem', marginBottom: '0.2rem' }}>{c.title}</div>
                            <div style={{ fontSize: '0.86rem', color: '#d4d4d8', lineHeight: 1.5 }}>{c.body}</div>
                          </div>
                        ))}
                        {entry.ai_reflection?.insight && (
                          <p style={{ fontSize: '0.86rem', color: '#e4e4e7', borderTop: '1px solid #232735', paddingTop: '0.6rem', margin: '0.4rem 0 0', lineHeight: 1.5 }}>
                            <strong>Insight:</strong> {entry.ai_reflection.insight}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {filteredTimeline.length === 0 && <p style={{ color: '#9ca3af', fontSize: '0.9rem' }}>No entries match this filter yet.</p>}
            </div>
          </div>
        )}

        {tab === 'book' && (
          <div>
            <div className="no-print" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <div style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                <h1 style={{ fontSize: '1.5rem', margin: 0, letterSpacing: '-0.02em' }}>Yearly Book</h1>
                <select value={bookYear} onChange={(e) => setBookYear(e.target.value)} style={{ ...inputStyle, padding: '0.3rem 0.55rem' }}>
                  {availableYears.map((y) => <option key={y} value={y}>{y}</option>)}
                </select>
              </div>
              <button onClick={() => window.print()} style={{ padding: '0.45rem 0.95rem', background: accent.primary, color: '#fff', border: 'none', borderRadius: 8, fontWeight: 600, fontSize: '0.86rem', cursor: 'pointer' }}>
                Print / Save PDF
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              {bookEntries.map((entry) => (
                <div key={entry.date} style={{ ...cardStyle, pageBreakInside: 'avoid' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #232735', paddingBottom: '0.55rem', marginBottom: '0.75rem', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <div>
                      <strong style={{ fontSize: '1.08rem', marginRight: '0.6rem' }}>{entry.date}</strong>
                      <span style={{ fontSize: '0.84rem', color: '#a5b4fc' }}>{entry.ai_reflection?.mood_palette?.blend_name}</span>
                    </div>
                    <div className="no-print" style={{ display: 'flex', gap: '0.4rem', alignItems: 'center' }}>
                      <button onClick={() => loadDateIntoEditor(entry.date, true)} style={{ background: '#1e2433', border: '1px solid #2e3345', color: '#f4f4f5', borderRadius: 6, padding: '0.2rem 0.55rem', fontSize: '0.76rem', cursor: 'pointer' }}>Edit</button>
                      <MinusButton
                        onClick={() => handleDeleteClick(entry.date)}
                        confirming={confirmDeleteDate === entry.date}
                        title="Delete entry"
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '0.75rem' }}>
                    <MoodSvg mood={entry.mood_web} palette={entry.ai_reflection?.mood_palette || palette} size={200} />
                  </div>
                  {entry.cards.map((c) => (
                    <div key={c.id} style={{ marginBottom: '0.7rem' }}>
                      <div style={{ fontWeight: 600, fontSize: '0.94rem' }}>{c.title}</div>
                      <p style={{ margin: '0.2rem 0', fontSize: '0.9rem', lineHeight: 1.55 }}>{c.body}</p>
                    </div>
                  ))}
                  {entry.ai_reflection?.insight && (
                    <p style={{ fontSize: '0.86rem', color: '#d4d4d8', marginTop: '0.5rem', fontStyle: 'italic' }}>
                      {entry.ai_reflection.insight}
                    </p>
                  )}
                </div>
              ))}
              {bookEntries.length === 0 && <p style={{ color: '#9ca3af' }}>No entries for {bookYear} yet.</p>}
            </div>
          </div>
        )}
      </div>
      {showChangelog && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: 16,
          }}
        >
          <div
            style={{
              background: "#18181b",
              color: "#f4f4f5",
              borderRadius: 12,
              padding: 20,
              maxWidth: 420,
              width: "100%",
              boxShadow: "0 10px 30px rgba(0,0,0,0.4)",
            }}
          >
            <h3 style={{ margin: "0 0 8px" }}>What's new in v{appVersion}</h3>
            <p style={{ fontSize: 14, opacity: 0.85, whiteSpace: "pre-wrap" }}>
              {changelogNotes || "Updated LAN sync discovery, Android update checks, and stability improvements."}
            </p>
            <button
              onClick={() => {
                markChangelogSeen(appVersion);
                setShowChangelog(false);
              }}
              style={{ marginTop: 12, padding: "8px 14px", borderRadius: 8, cursor: "pointer" }}
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
