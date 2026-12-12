import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useRef } from 'react';
import { LevelMeter, type LevelMeterHandle } from './LevelMeter';

const meta = {
  title: 'Feedback/LevelMeter',
  component: LevelMeter,
  tags: ['autodocs'],
  argTypes: {
    level: { control: { type: 'range', min: 0, max: 1, step: 0.01 } },
    hold: { control: { type: 'range', min: -1, max: 1, step: 0.01 } },
    clipped: { control: 'boolean' },
    orientation: { control: 'inline-radio', options: ['horizontal', 'vertical'] },
    warnAt: { control: { type: 'range', min: 0, max: 1, step: 0.01 } },
    hotAt: { control: { type: 'range', min: 0, max: 1, step: 0.01 } },
    label: { control: 'text' },
  },
  args: { level: 0.55, hold: 0.7, clipped: false, orientation: 'horizontal', label: 'Level' },
} satisfies Meta<typeof LevelMeter>;

export default meta;
type Story = StoryObj<typeof meta>;

const Box = ({ vertical, children }: { vertical?: boolean; children: React.ReactNode }) => (
  <div style={vertical ? { height: 96, display: 'flex' } : { width: 220 }}>{children}</div>
);

export const Horizontal: Story = {
  render: (a) => (
    <Box>
      <LevelMeter {...a} />
    </Box>
  ),
};

export const Vertical: Story = {
  args: { orientation: 'vertical' },
  render: (a) => (
    <Box vertical>
      <LevelMeter {...a} />
    </Box>
  ),
};

export const Silent: Story = {
  args: { level: 0, hold: -1 },
  render: (a) => (
    <Box>
      <LevelMeter {...a} />
    </Box>
  ),
};

export const Hot: Story = {
  args: { level: 0.97, hold: 0.99 },
  render: (a) => (
    <Box>
      <LevelMeter {...a} />
    </Box>
  ),
};

export const Clipped: Story = {
  args: { level: 1, hold: 1, clipped: true },
  render: (a) => (
    <Box>
      <LevelMeter {...a} />
    </Box>
  ),
};

/** Driven imperatively from an animation-frame loop, as the take editor does. */
export const Live: Story = {
  args: { orientation: 'vertical' },
  render: (a) => {
    const Demo = () => {
      const ref = useRef<LevelMeterHandle | null>(null);
      useEffect(() => {
        let raf = 0;
        let hold = 0;
        const tick = (t: number) => {
          const lvl = 0.45 + 0.4 * Math.abs(Math.sin(t / 380)) * Math.abs(Math.sin(t / 97));
          hold = Math.max(lvl, hold - 0.004);
          ref.current?.set(lvl, hold, false);
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
      }, []);
      return (
        <Box vertical={a.orientation === 'vertical'}>
          <LevelMeter {...a} ref={ref} />
        </Box>
      );
    };
    return <Demo />;
  },
};
