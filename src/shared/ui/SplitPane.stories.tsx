import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { useState } from 'react';
import { SplitPane } from './SplitPane';

const meta = {
  title: 'Primitives/SplitPane',
  component: SplitPane,
  tags: ['autodocs'],
  argTypes: {
    ratio: { control: { type: 'range', min: 0, max: 100, step: 1 } },
    min: { control: { type: 'number' } },
    max: { control: { type: 'number' } },
    step: { control: { type: 'number' } },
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

const Demo = (props: { initial: number; min?: number; max?: number }) => {
  const [ratio, setRatio] = useState(props.initial);
  return (
    <div style={{ width: 480, height: 200 }} className="p-(--sp-canvas) [background:var(--bg-window)]">
      <SplitPane
        ratio={ratio}
        onRatioChange={setRatio}
        min={props.min}
        max={props.max}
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
