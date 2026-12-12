import { useEffect, useMemo, useState } from 'react';
import { Badge } from '../../../shared/ui/Badge';
import { IconButton } from '../../../shared/ui/IconButton';
import { SearchInput } from '../../../shared/ui/SearchInput';
import { Spinner } from '../../../shared/ui/Spinner';
import { CloseIcon, PlusIcon, RefreshIcon } from '../../../shared/ui/icons';
import { fxPlugins } from '../api';
import type { FxPlugin } from './fx.types';

type Props = {
  /** A plugin was picked; resolve `true` to close the list. */
  onPick: (plugin: FxPlugin) => Promise<boolean> | boolean;
  onDone: () => void;
};

/** Searchable list of the installed VST3 / AU effects (cached scan; the
 *  refresh button rescans the plugin folders). Shared by the recorder's FX
 *  rack and the take editor's track FX. */
export const PluginBrowser = ({ onPick, onDone }: Props) => {
  const [plugins, setPlugins] = useState<FxPlugin[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [query, setQuery] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const load = (rescan: boolean) => {
    setScanning(true);
    setErr(null);
    fxPlugins(rescan)
      .then(setPlugins)
      .catch((e) => setErr(String(e)))
      .finally(() => setScanning(false));
  };
  useEffect(() => load(false), []);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = plugins ?? [];
    return q ? list.filter((p) => `${p.vendor} ${p.name}`.toLowerCase().includes(q)) : list;
  }, [plugins, query]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
        <SearchInput value={query} onChange={setQuery} placeholder="Search installed effects" compact autoFocus />
        <IconButton title="Rescan plugin folders" disabled={scanning} onClick={() => load(true)}>
          <RefreshIcon size={14} />
        </IconButton>
        <IconButton title="Close plugin list" onClick={onDone}>
          <CloseIcon size={13} />
        </IconButton>
      </div>
      {scanning && (
        <div className="flex items-center gap-2 t-secondary text-meta px-1">
          <Spinner size={12} /> Scanning plugins — each one is checked in isolation, this can take a minute.
        </div>
      )}
      {err && <p className="text-meta text-[color:var(--color-danger-fg)] px-1">{err}</p>}
      {!scanning && plugins && shown.length === 0 && (
        <p className="t-tertiary text-meta px-1">
          {plugins.length === 0 ? 'No VST3 or Audio Unit effects found. Install some, then rescan.' : 'Nothing matches.'}
        </p>
      )}
      <div className="fx-browser flex flex-col overflow-y-auto">
        {shown.map((p) => (
          <button
            key={`${p.format}:${p.uid}`}
            type="button"
            className="fx-browser-row ring-focus flex items-center gap-2 px-2 py-1 text-left"
            onClick={() => {
              void Promise.resolve(onPick(p)).then((ok) => ok && onDone());
            }}
          >
            <PlusIcon size={12} className="t-tertiary shrink-0" />
            <span className="t-primary text-body truncate flex-1">{p.name}</span>
            <span className="t-tertiary text-meta truncate max-w-[40%]">{p.vendor}</span>
            <Badge tone="neutral">{p.format === 'au' ? 'AU' : 'VST3'}</Badge>
          </button>
        ))}
      </div>
    </div>
  );
};
