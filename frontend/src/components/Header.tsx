'use client';

import React, { useEffect } from 'react';
import { useStore } from '../store/useStore';
import { fetchSecretStatus, fetchColabTunnelState } from '../utils/api';
import { TUNNEL_POLL_INTERVAL_MS } from '../utils/tunnel';
import { Database, HardDrive, Zap, Cpu, Menu, ShieldAlert } from 'lucide-react';

export default function Header() {
  const { toggleSidebar, sidebarOpen, colabTunnel, setColabTunnel, keyStatus, setKeyStatus, setActiveTab } = useStore();

  // The header is mounted on every tab, so it is the natural place to sync the
  // server-reported key configuration state into the store on load.
  useEffect(() => {
    let cancelled = false;
    fetchSecretStatus()
      .then((status) => {
        if (!cancelled) setKeyStatus(status);
      })
      .catch(() => {
        /* backend unreachable — leave the default "not configured" state */
      });
    return () => {
      cancelled = true;
    };
  }, [setKeyStatus]);

  // The Colab badge must reflect live backend state — the persisted
  // colab_tunnel_status intent resolved against the metrics 10s-staleness
  // rule (#79) — never a cached localStorage flag. Re-read on mount (so a
  // reload shows what the server actually holds) and on a short poll.
  useEffect(() => {
    let cancelled = false;
    const syncTunnel = async () => {
      try {
        const state = await fetchColabTunnelState();
        if (!cancelled) {
          setColabTunnel({ endpointUrl: state.url, status: state.status });
        }
      } catch {
        /* backend unreachable — set status disconnected while preserving endpoint url */
        if (!cancelled) {
          setColabTunnel({ status: 'disconnected' });
        }
      }
    };
    syncTunnel();
    const interval = setInterval(syncTunnel, TUNNEL_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [setColabTunnel]);

  const missingKeys = !keyStatus.gemini.configured || !keyStatus.elevenlabs.configured;

  return (
    <header className="h-16 flex items-center justify-between px-6 bg-slate-900 border-b border-slate-800 sticky top-0 z-30 shadow-md">
      {/* Sidebar toggle button (hidden on desktop if sidebar is open, but lets you close/open layout) */}
      <div className="flex items-center gap-4">
        <button
          onClick={toggleSidebar}
          className="p-1 px-2 text-slate-400 hover:text-slate-200 hover:bg-slate-800 rounded transition"
          title="Toggle sidebar"
          aria-label="Toggle sidebar"
          aria-expanded={sidebarOpen}
        >
          <Menu className="w-5 h-5" />
        </button>
        <span className="text-sm font-semibold text-slate-450 md:block hidden font-mono">
          Multimedia Pipeline Management Panel
        </span>
      </div>

      {/* Stack/Tunnel Status info */}
      <div className="flex items-center gap-3">
        {/* Warning if API Keys are missing */}
        {missingKeys && (
          <div className="flex items-center gap-1.5 px-2.5 py-1 bg-amber-950/40 border border-amber-800/80 rounded-md text-[11px] font-medium text-amber-300 md:flex hidden">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
            <span>Setup API Keys</span>
          </div>
        )}

        {/* Postgres badge */}
        <div className="flex items-center gap-1.5 px-3 py-1 bg-slate-950 border border-slate-800 rounded-md text-[11px] font-medium text-slate-305 transition hover:bg-slate-800/50">
          <Database className="w-3.5 h-3.5 text-indigo-400" />
          <span className="md:inline hidden">Postgres</span>
          <div className="w-1.5 h-1.5 bg-emerald-500 rounded-full" />
        </div>

        {/* MinIO Storage badge */}
        <div className="flex items-center gap-1.5 px-3 py-1 bg-slate-950 border border-slate-800 rounded-md text-[11px] font-medium text-slate-305 transition hover:bg-slate-800/50">
          <HardDrive className="w-3.5 h-3.5 text-sky-450" />
          <span className="md:inline hidden">MinIO S3</span>
          <div className="w-1.5 h-1.5 bg-emerald-500 rounded-full" />
        </div>

        {/* Celery badge */}
        <div className="flex items-center gap-1.5 px-3 py-1 bg-slate-950 border border-slate-800 rounded-md text-[11px] font-medium text-slate-305 transition hover:bg-slate-800/50">
          <Zap className="w-3.5 h-3.5 text-amber-450" />
          <span className="md:inline hidden">Queue</span>
          <div className="w-1.5 h-1.5 bg-emerald-500 rounded-full" />
        </div>

        {/* Google Colab Tunnel status badge */}
        <button
          type="button"
          onClick={() => setActiveTab('settings')}
          className={`flex items-center gap-1.5 px-3 py-1 border rounded-md text-[11px] font-medium transition cursor-pointer ${
            colabTunnel.status === 'running'
              ? 'bg-emerald-950/30 border-emerald-800/60 text-emerald-450 hover:bg-emerald-950/50'
              : 'bg-rose-950/20 border-rose-900/40 text-rose-455 hover:bg-rose-950/40'
          }`}
          title={
            colabTunnel.status === 'running'
              ? `Colab Workers Connected: ${colabTunnel.endpointUrl}`
              : 'Google Colab Tunnel Offline'
          }
        >
          <Cpu
            className={`w-3.5 h-3.5 ${
              colabTunnel.status === 'running' ? 'text-emerald-400 animate-pulse' : 'text-rose-400'
            }`}
          />
          <span>Colab Tunnels</span>
          <div
            className={`w-1.5 h-1.5 rounded-full ${
              colabTunnel.status === 'running' ? 'bg-emerald-500 animate-ping' : 'bg-rose-500'
            }`}
          />
        </button>
      </div>
    </header>
  );
}
