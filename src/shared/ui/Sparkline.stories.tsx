import type { Meta, StoryObj } from '@storybook/react-vite';
import { Sparkline } from './Sparkline';

const wave = Array.from({ length: 24 }, (_, i) => 40 + Math.sin(i / 2.5) * 25 + i * 1.5);
const climb = [96, 100, 100, 104, 108, 108, 112, 116, 120];

const meta = {
  title: 'Data/Sparkline',
  component: Sparkline,
  tags: ['autodocs'],
  parameters: { surface: 'plain', layout: 'padded' },
  argTypes: {
    fluid: { control: 'boolean' },
    dashed: { control: 'boolean' },
    max: { control: { type: 'number', min: 1 } },
    min: { control: { type: 'number', min: 0 } },
    color: { control: 'color' },
  },
  args: { values: wave, width: 120, height: 32, label: 'Value over time' },
} satisfies Meta<typeof Sparkline>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const BpmProgression: Story = {
  args: { values: climb, width: 96, height: 28, min: 90, label: 'BPM from 96 to 120' },
};

export const Fluid: Story = {
  args: { fluid: true },
  render: (args) => (
    <div style={{ width: 360, height: 96 }}>
      <Sparkline {...args} />
    </div>
  ),
};

export const DashedSecondary: Story = {
  args: { dashed: true, color: 'var(--fg-faint)', label: undefined },
};

export const FixedMax: Story = {
  args: { values: [10, 30, 20, 45, 25], max: 100, label: 'Usage out of 100%' },
};

export const Empty: Story = {
  args: { values: [], label: 'No data yet' },
};
