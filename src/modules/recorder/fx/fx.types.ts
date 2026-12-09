/** Mirrors `recorder::fx` on the Rust side (serde snake_case). */

export type FxFormat = 'vst3' | 'au';

/** A scanned plugin (`recorder_fx_plugins`). */
export type FxPlugin = {
  format: FxFormat;
  path: string;
  uid: string;
  name: string;
  vendor: string;
  category?: string;
  version?: string;
};

export type FxSlot = FxPlugin & {
  /** Stable id — survives reorders. */
  key: string;
  state: string | null;
  bypass: boolean;
};

export type FxChannel = 'stereo' | 'left' | 'right';

export type FxConfig = {
  enabled: boolean;
  input: string | null;
  output: string | null;
  channel: FxChannel;
  buffer: number;
  monitor: boolean;
  monitor_gain: number;
  input_gain: number;
  sync_offset_ms: number;
  chain: FxSlot[];
};

export type FxEngineInfo = {
  sample_rate: number;
  buffer: number;
  input: string;
  output: string;
};

export type FxStatus = {
  installed: boolean;
  host_running: boolean;
  engine: FxEngineInfo | null;
  config: FxConfig;
  slot_errors: Record<string, string>;
};

/** Device names: `''` = system default. */
export type FxPatch = Partial<Omit<FxConfig, 'enabled' | 'chain' | 'input' | 'output'>> & {
  input?: string;
  output?: string;
};

export type FxDevice = { name: string; channels: number; sample_rate: number; default: boolean };
export type FxDevices = { inputs: FxDevice[]; outputs: FxDevice[] };

export type FxParam = {
  id: number;
  title: string;
  units: string;
  steps: number;
  value: number;
  display: string;
  automatable: boolean;
};

/** `recorder:fx:meter` — linear peaks since the previous event (~50 ms). */
export type FxMeter = { in: [number, number]; out: [number, number]; rec_frames: number };
