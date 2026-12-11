import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { useRef, useState, type CSSProperties } from 'react';
import { SplitPane, SplitSeparator } from './SplitPane';

const meta = {
  title: 'Primitives/SplitPane',
  component: SplitPane,
  tags: ['autodocs'],
  argTypes: {
    ratio: { control: { type: 'range', min: 0, max: 100, step: 1 } },
    min: { control: { type: 'number' } },
    max: { control: { type: 'number' } },
    step: { control: { type: 'number' } },
    stackMinHeight: { control: 'text' },
  },
  args: {
    start: null,
    end: null,
    ratio: 55,
    min: 35,
    max: 75,
    step: 2,
    label: 'Resize panes',
    onRatioChange: () => {},
  },
} satisfies Meta<typeof SplitPane>;

export default meta;
type Story = StoryObj<typeof meta>;

const Pane = ({ name }: { name: string }) => (
  <div className="t-secondary text-body grid h-full place-items-center rounded-[var(--r-card)] [background:var(--bg-pane)]">
    {name}
  </div>
);

// Side by side needs ≥ 1024 px of SplitPane width; below that it stacks.
const Demo = (props: {
  initial: number;
  min?: number;
  max?: number;
  width?: number;
  height?: number;
  stackMinHeight?: string;
}) => {
  const [ratio, setRatio] = useState(props.initial);
  return (
    <div
      style={{ width: props.width ?? 1100, height: props.height ?? 200 }}
      className="p-(--sp-canvas) [background:var(--bg-window)]"
    >
      <SplitPane
        ratio={ratio}
        onRatioChange={setRatio}
        min={props.min}
        max={props.max}
        stackMinHeight={props.stackMinHeight}
        start={<Pane name={`Start · ${Math.round(ratio)}%`} />}
        end={<Pane name="End" />}
      />
    </div>
  );
};

export const Default: Story = {
  render: (args) => <Demo initial={args.ratio} min={args.min} max={args.max} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const sep = await canvas.findByRole('separator', { name: 'Resize panes' });
    await expect(sep).toHaveAttribute('aria-valuenow', '55');
    sep.focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect(sep).toHaveAttribute('aria-valuenow', '57');
    await userEvent.keyboard('{End}');
    await expect(sep).toHaveAttribute('aria-valuenow', '75');
  },
};

export const AtMinimum: Story = {
  render: (args) => <Demo initial={args.min ?? 35} min={args.min} max={args.max} />,
};

export const AtMaximum: Story = {
  render: (args) => <Demo initial={args.max ?? 75} min={args.min} max={args.max} />,
};

/** Below the medium tier (< 1024 px of its own width) the panes stack —
 *  start above end, no separator, `ratio` ignored — and the stack scrolls. */
export const StackedNarrow: Story = {
  args: { stackMinHeight: '8rem' },
  render: (args) => (
    <Demo initial={args.ratio} width={390} height={360} stackMinHeight={args.stackMinHeight} />
  ),
};

/** `SplitSeparator` alone, for hosts that place the panes themselves (Studio
 *  lays Recorder / separator / tools out in one CSS grid so it can re-place
 *  them without remounting). The ratio feeds the grid template. */
const SeparatorDemo = ({ initial }: { initial: number }) => {
  const [ratio, setRatio] = useState(initial);
  const gridRef = useRef<HTMLDivElement | null>(null);
  return (
    <div style={{ width: 1100, height: 200 }} className="p-(--sp-canvas) [background:var(--bg-window)]">
      <div
        ref={gridRef}
        className="grid h-full"
        style={
          {
            gridTemplateColumns: `${ratio}% var(--sp-gap) minmax(0, 1fr)`,
          } as CSSProperties
        }
      >
        <Pane name={`Start · ${Math.round(ratio)}%`} />
        <SplitSeparator
          value={ratio}
          onRatioChange={setRatio}
          containerRef={gridRef}
          min={35}
          max={75}
          step={2}
          label="Resize grid columns"
        />
        <Pane name="End" />
      </div>
    </div>
  );
};

export const SeparatorOnly: Story = {
  render: (args) => <SeparatorDemo initial={args.ratio} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const sep = await canvas.findByRole('separator', { name: 'Resize grid columns' });
    sep.focus();
    await userEvent.keyboard('{Home}');
    await expect(sep).toHaveAttribute('aria-valuenow', '35');
  },
};
