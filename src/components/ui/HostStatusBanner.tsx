// The canvas's honest answer to a host that stopped answering: it is still
// here, the layout still works, but writes cannot land. Names the endpoint and
// the failure so the state can be acted on instead of merely alarming.
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { useHostHealth } from '../../lib/host-status';
import { useT } from '../../i18n';

export function HostStatusBanner() {
  const health = useHostHealth((s) => s.health);
  const retry = useHostHealth((s) => s.retry);
  const t = useT();
  if (health.state !== 'unreachable') return null;

  return (
    <div
      role="alert"
      data-host-status="unreachable"
      className="fixed top-3 left-1/2 z-[200] -translate-x-1/2 w-[min(620px,calc(100vw-2rem))] rounded-xl border border-amber-300 bg-amber-50/95 px-4 py-3 shadow-lg backdrop-blur"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle size={17} strokeWidth={1.9} className="mt-0.5 shrink-0 text-amber-700" />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-amber-950">{t('host.unreachableTitle')}</p>
          <p className="mt-0.5 text-xs leading-relaxed text-amber-900">{t('host.unreachableBody')}</p>
          <p className="mt-1.5 truncate font-mono text-2xs text-amber-800" title={`${health.endpoint} — ${health.detail}`}>
            {health.endpoint} · {health.detail}
          </p>
        </div>
        <button
          type="button"
          onClick={retry}
          data-host-retry
          className="shrink-0 rounded-lg border border-amber-300 bg-white/70 px-2.5 py-1.5 text-xs font-medium text-amber-900 hover:bg-white"
        >
          <span className="inline-flex items-center gap-1"><RefreshCw size={12} strokeWidth={2} /> {t('host.retry')}</span>
        </button>
      </div>
    </div>
  );
}
