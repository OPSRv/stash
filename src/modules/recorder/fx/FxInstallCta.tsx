import { Button } from '../../../shared/ui/Button';
import { ProgressBar } from '../../../shared/ui/ProgressBar';

type Props = {
  /** Download progress while installing (bytes). */
  progress: { received: number; total: number } | null;
  onInstall: () => void;
  /** An older host is installed (it can't render track FX). */
  outdated?: boolean;
  /** Replaces the default explanation. */
  message?: string;
};

/** "Install / update the plugin host" card. Shared by the recorder's FX rack
 *  and the take editor's track FX. */
export const FxInstallCta = ({ progress, onInstall, outdated = false, message }: Props) => (
  <div className="fx-section flex flex-col gap-3">
    <p className="t-secondary text-body">
      {message ??
        (outdated
        ? 'The installed plugin host is too old to render track effects. Update it to use plugins here.'
        : "Plugins run in a separate low-latency audio engine, so a misbehaving plugin can never take Stash down. It's a one-time download (a few MB).")}
    </p>
    {progress ? (
      <ProgressBar value={progress.total ? progress.received / progress.total : 0} ariaLabel="Downloading the plugin host" />
    ) : (
      <Button tone="accent" variant="solid" onClick={onInstall}>
        {outdated ? 'Update plugin host' : 'Install plugin host'}
      </Button>
    )}
  </div>
);
