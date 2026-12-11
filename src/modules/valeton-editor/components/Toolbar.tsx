import { saveFile, savePatchToDevice, selectPatch } from '../lib/actions';
import { copyPresetJson, pastePresetJson } from '../lib/blockClipboard';
import { connectBluetooth } from '../lib/bluetooth';
import { connectMidi } from '../lib/midi';
import { disconnect, nextPatch, prevPatch } from '../lib/transport';
import { setState, useStore } from '../store/store';
import { Dropdown, DropdownItem } from './ui/Dropdown';
import {
  IconChevronLeft,
  IconChevronRight,
  IconDisconnect,
  IconDownload,
  IconGear,
  IconMagic,
  IconSave,
  IconSliders,
  IconTuningFork,
} from './ui/icons';
import { PedalSelect } from '../../../shared/ui/PedalSelect';
import { IconButton } from '../../../shared/ui/IconButton';
import { SegmentedControl } from '../../../shared/ui/SegmentedControl';
import { Tooltip } from '../../../shared/ui/Tooltip';
import { MasterBar } from './MasterBar';
import { InlineTuner } from './InlineTuner';
import { useNotify } from './useNotify';

interface ToolbarProps {
  onOpenPatch: () => void;
  onOpenSettings: () => void;
  onOpenTuner: () => void;
  onOpenPresetAi: () => void;
  /** Whether the inline live tuner is engaged (mic listening). */
  tunerLive: boolean;
  /** Toggle the inline live tuner on/off. */
  onToggleTuner: () => void;
}

type View = 'chain' | 'live' | 'circle' | 'drums';

/** Editor header — a floating row on the canvas (no edge-to-edge strip):
 *  connection status pill · patch pill (prev / name / next) · master levels ·
 *  action chips · view switch. The status pill doubles as the connect menu
 *  while offline and carries the latest device status line in its tooltip. */
export const Toolbar = ({
  onOpenPatch,
  onOpenSettings,
  onOpenTuner,
  onOpenPresetAi,
  tunerLive,
  onToggleTuner,
}: ToolbarProps) => {
  const connected = useStore((s) => s.connected);
  const connecting = useStore((s) => s.connecting);
  const transport = useStore((s) => s.transport);
  const deviceName = useStore((s) => s.deviceName);
  const statusText = useStore((s) => s.statusText);
  const locked = useStore((s) => s.locked);
  const saveEnabled = useStore((s) => s.saveEnabled);
  const liveView = useStore((s) => s.liveView);
  const circleView = useStore((s) => s.circleView);
  const drumsView = useStore((s) => s.drumsView);
  const patchNames = useStore((s) => s.patchNames);
  const currentPatchNumber = useStore((s) => s.currentPatchNumber);
  const notify = useNotify();

  const deviceLabel = connected
    ? transport === 'ble'
      ? deviceName || 'GP-5 · BLE'
      : 'GP-5 · USB'
    : connecting
      ? 'Connecting…'
      : 'Connect GP-5';

  const view: View = drumsView ? 'drums' : circleView ? 'circle' : liveView ? 'live' : 'chain';
  const setView = (v: View) =>
    setState({ liveView: v === 'live', circleView: v === 'circle', drumsView: v === 'drums' });

  const dotClass = connected ? 'on' : connecting ? 'connecting' : '';
  const pill = 've-status-pill inline-flex h-12 min-w-0 items-center gap-2.5 rounded-full px-5 text-body font-medium whitespace-nowrap';

  return (
    <div className="relative z-30 flex shrink-0 items-center gap-3">
      {/* ── Connection status pill (offline → USB / BLE connect menu) ── */}
      {!connected && !connecting ? (
        <Dropdown
          label={
            <>
              <span className="status-led" />
              <span className="truncate">{deviceLabel}</span>
            </>
          }
          buttonClass={`${pill} ring-focus cursor-pointer`}
          dataId="btn_connect"
          title={statusText}
        >
          {(close) => (
            <>
              <DropdownItem
                dataId="connect_usb"
                onClick={() => {
                  close();
                  connectMidi();
                }}
              >
                Connect via USB
              </DropdownItem>
              <DropdownItem
                dataId="connect_ble"
                onClick={() => {
                  close();
                  connectBluetooth();
                }}
              >
                Connect via Bluetooth
              </DropdownItem>
            </>
          )}
        </Dropdown>
      ) : (
        <Tooltip label={statusText} side="bottom">
          <span className={pill} data-id={connecting ? 'connecting_label' : 'device_status'}>
            <span className={`status-led ${dotClass}`} />
            <span className="max-w-[140px] truncate">{deviceLabel}</span>
            {connected && (
              <span className="-mr-3">
                <IconButton
                  data-testid="btn_disconnect"
                  tone="danger"
                  size="sm"
                  title="Disconnect GP-5"
                  disabled={locked}
                  onClick={() => disconnect()}
                >
                  <IconDisconnect />
                </IconButton>
              </span>
            )}
          </span>
        </Tooltip>
      )}

      {/* ── Patch pill: prev · name (picker) · next ── */}
      <div className="flex h-12 w-[280px] min-w-[200px] items-center gap-1 rounded-full px-1.5 [background:var(--bg-pane)]">
        <IconButton
          size="lg"
          data-testid="btn_previous"
          disabled={locked}
          title="Previous patch"
          onClick={() => prevPatch()}
        >
          <IconChevronLeft />
        </IconButton>
        <PedalSelect
          dataId="listPatches"
          size="lg"
          className="min-w-0 flex-1"
          disabled={locked}
          value={currentPatchNumber}
          placeholder="No patch"
          options={patchNames.map((n, i) => ({
            value: i,
            label: `${String(i).padStart(2, '0')} · ${n}`,
          }))}
          onChange={(v) => selectPatch(v)}
        />
        <IconButton
          size="lg"
          data-testid="btn_next"
          disabled={locked}
          title="Next patch"
          onClick={() => nextPatch()}
        >
          <IconChevronRight />
        </IconButton>
      </div>

      <MasterBar />

      {/* ── Action chips ── */}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {tunerLive && <InlineTuner onExpand={onOpenTuner} />}
        <IconButton
          size="lg"
          data-testid="btn_show_tuner"
          active={tunerLive}
          title={tunerLive ? 'Stop live tuner' : 'Live tuner'}
          onClick={onToggleTuner}
        >
          <IconTuningFork />
        </IconButton>
        <IconButton size="lg" data-testid="btn_preset_ai" title="AI preset generator" onClick={onOpenPresetAi}>
          <IconMagic />
        </IconButton>
        {/* `ve-save-slot` keeps the accent ink on the save icon while the
            patch has unsaved edits (the button is disabled otherwise). */}
        <span className="ve-save-slot inline-flex">
          <IconButton
            size="lg"
            data-testid="btn_save_patch"
            disabled={!saveEnabled}
            title="Save patch to device"
            onClick={() => savePatchToDevice()}
          >
            <IconSave />
          </IconButton>
        </span>
        <Dropdown
          label={<IconDownload />}
          buttonClass="icon-btn icon-btn-default icon-btn--lg ring-focus"
          disabled={locked}
          title="Export / import preset (file, JSON)"
          align="right"
        >
          {(close) => (
            <>
              <DropdownItem
                dataId="saveGP5Preset"
                onClick={() => {
                  close();
                  saveFile('gp5');
                }}
              >
                Save GP-5 preset
              </DropdownItem>
              <DropdownItem
                dataId="saveGP50Preset"
                onClick={() => {
                  close();
                  saveFile('gp50');
                }}
              >
                Save GP-50 preset
              </DropdownItem>
              <DropdownItem
                dataId="copyPresetJson"
                onClick={() => {
                  close();
                  void notify(copyPresetJson);
                }}
              >
                Copy patch as JSON (⌘⇧C)
              </DropdownItem>
              <DropdownItem
                dataId="pastePresetJson"
                onClick={() => {
                  close();
                  void notify(pastePresetJson);
                }}
              >
                Paste JSON into patch (⌘⇧V)
              </DropdownItem>
            </>
          )}
        </Dropdown>
        <IconButton
          size="lg"
          data-testid="btn_show_patch"
          disabled={locked}
          title="Patch settings (CTL)"
          onClick={onOpenPatch}
        >
          <IconSliders />
        </IconButton>
        <IconButton
          size="lg"
          data-testid="btn_show_settings"
          disabled={locked}
          title="Global device settings"
          onClick={onOpenSettings}
        >
          <IconGear />
        </IconButton>
      </div>

      {/* ── View switch. Circle / Drums are standalone tools with no GP-5
             dependency, so they stay reachable while the editor is locked;
             Live mirrors the device and keeps the lock. ── */}
      <SegmentedControl<View>
        ariaLabel="Editor view"
        className="ve-view-switch shrink-0"
        value={view}
        onChange={setView}
        options={[
          { value: 'chain', label: 'Chain', title: 'Signal chain editor' },
          { value: 'live', label: 'Live', title: 'Live performance view', disabled: locked && !liveView },
          { value: 'circle', label: 'Circle', title: 'Circle of fifths' },
          { value: 'drums', label: 'Drums', title: 'Drum machine' },
        ]}
      />
    </div>
  );
};
