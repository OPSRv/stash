import { useMemo, type ReactNode } from 'react';
import { Button } from '../../shared/ui/Button';
import { Card, CardHeader } from '../../shared/ui/Card';
import { IconButton } from '../../shared/ui/IconButton';
import {
  CloseIcon,
  DocumentIcon,
  SpeakerIcon,
  VideoIcon,
  WaveformIcon,
} from '../../shared/ui/icons';
import type { ConverterPreset } from './api';
import { isVideoFile } from './api';

type ActionPickerProps = {
  file: string;
  presets: ConverterPreset[];
  onConvert: (presetId: string) => void;
  onTranscribe: () => void;
  onSeparate: () => void;
  onCancel: () => void;
  busyKind?: 'convert' | 'transcribe' | null;
};

/// "Options" card shown once a file is loaded. The header names the file
/// (discard on the right); the body groups one-click preset pills:
///   * Audio — convert / extract (one pill per preset)
///   * Video — re-encode presets
///   * More — Transcribe (opens the options modal) and the Stems handoff.
///
/// For video inputs the audio group also surfaces "Extract audio (.m4a)"
/// — same backend command, different label so the user doesn't have to
/// think about which audio preset matches "I just want the soundtrack".
export function ActionPicker({
  file,
  presets,
  onConvert,
  onTranscribe,
  onSeparate,
  onCancel,
  busyKind,
}: ActionPickerProps) {
  const filename = useMemo(() => {
    const i = file.lastIndexOf('/');
    return i < 0 ? file : file.slice(i + 1);
  }, [file]);

  const isVideo = isVideoFile(file);

  const audio = useMemo(
    () => presets.filter((p) => p.kind === 'audio' || p.kind === 'extract_audio'),
    [presets],
  );
  const video = useMemo(() => presets.filter((p) => p.kind === 'video'), [presets]);

  // Strip the extract-audio preset for audio-only inputs — extracting
  // audio from an audio file is meaningless and would just confuse the
  // picker.
  const audioVisible = useMemo(
    () => (isVideo ? audio : audio.filter((p) => p.kind !== 'extract_audio')),
    [audio, isVideo],
  );

  const busy = busyKind != null;

  return (
    <div data-testid="converter-action-picker" className="flex-1 min-h-0 flex flex-col">
      <Card
        rounded="card"
        padding="none"
        className="flex-1 min-h-0 flex flex-col overflow-hidden"
      >
        <div className="shrink-0 px-(--sp-card) pt-(--sp-card) pb-4">
          <CardHeader
            title={filename}
            subtitle={`${isVideo ? 'Video' : 'Audio'} · pick what to make`}
            icon={isVideo ? <VideoIcon size={16} /> : <SpeakerIcon size={16} />}
            action={
              <IconButton size="lg" title="Discard selection" tooltipSide="left" onClick={onCancel}>
                <CloseIcon size={14} />
              </IconButton>
            }
          />
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto px-(--sp-card) pb-(--sp-card) flex flex-col gap-5">
          <Group title="Audio" caption="Convert or extract">
            {audioVisible.map((p) => (
              <PresetPill key={p.id} preset={p} onPick={onConvert} disabled={busy} />
            ))}
          </Group>
          {video.length > 0 && (
            <Group title="Video" caption="Re-encode">
              {video.map((p) => (
                <PresetPill key={p.id} preset={p} onPick={onConvert} disabled={busy} />
              ))}
            </Group>
          )}
          <Group title="More" caption="Hand off to another tool">
            <Button
              variant="soft"
              tone="accent"
              leadingIcon={<DocumentIcon size={14} />}
              onClick={onTranscribe}
              loading={busyKind === 'transcribe'}
              title="Whisper writes a transcript next to the file"
            >
              {busyKind === 'transcribe' ? 'Working…' : 'Transcribe…'}
            </Button>
            <Button
              variant="soft"
              tone="accent"
              leadingIcon={<WaveformIcon size={14} />}
              onClick={onSeparate}
              title="Open the file in the Stems tab"
            >
              Separate stems →
            </Button>
          </Group>
        </div>
      </Card>
    </div>
  );
}

function Group({
  title,
  caption,
  children,
}: {
  title: string;
  caption: string;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2.5" aria-label={title}>
      <div className="flex items-baseline gap-2">
        <span className="t-primary text-body font-medium">{title}</span>
        <span className="t-tertiary text-meta">{caption}</span>
      </div>
      <div className="flex flex-wrap gap-2">{children}</div>
    </section>
  );
}

type PresetPillProps = {
  preset: ConverterPreset;
  onPick: (presetId: string) => void;
  disabled?: boolean;
};

function PresetPill({ preset, onPick, disabled }: PresetPillProps) {
  return (
    <Button
      variant="solid"
      tone="neutral"
      disabled={disabled}
      onClick={() => onPick(preset.id)}
      title={preset.description}
      data-testid={`converter-preset-${preset.id}`}
    >
      {preset.label}
    </Button>
  );
}
