/**
 * The "backing" bus: one `GainNode` per audio context that every backing-track
 * source (Metronome click, Drum machine) plays into instead of straight into
 * `ctx.destination`. The bus itself feeds the speakers, so nothing changes for
 * playback — but it gives a capture module (the Recorder) a single tap point to
 * mix the click / groove into a take without importing either module.
 *
 * Lifetime follows the context: a rebuilt shared context (see
 * `recreateSharedAudioContext`) simply gets a fresh bus on first use, and
 * consumers that cache nodes already rebuild on `onSharedAudioContextReplaced`.
 * Never `disconnect()` the bus itself — only the edges you added from it.
 */
const buses = new WeakMap<BaseAudioContext, GainNode>();

export const getBackingBus = (ctx: BaseAudioContext): GainNode => {
  let bus = buses.get(ctx);
  if (!bus) {
    bus = ctx.createGain();
    bus.connect(ctx.destination);
    buses.set(ctx, bus);
  }
  return bus;
};
