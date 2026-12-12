import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { ActivityChip } from './ActivityChip';

const meta = {
  title: 'Feedback/ActivityChip',
  component: ActivityChip,
  tags: ['autodocs'],
  args: { label: 'Metronome', detail: '120 BPM · 4/4', onOpen: fn() },
  argTypes: {
    tone: { control: 'inline-radio', options: ['accent', 'danger'] },
  },
} satisfies Meta<typeof ActivityChip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const LabelOnly: Story = { args: { label: 'Tuner', detail: undefined } };

export const Recording: Story = {
  args: { label: 'Recording', detail: '1:42', tone: 'danger', destination: 'Recorder' },
};

export const WithStop: Story = {
  args: { stop: { title: 'Stop metronome', onClick: fn() } },
};

/** The popup's "active now" strip: scrolls sideways, no scrollbar. */
export const Strip: Story = {
  render: () => (
    <div className="no-scrollbar flex max-w-[390px] gap-2 overflow-x-auto">
      <ActivityChip label="Recording" detail="0:37" tone="danger" onOpen={fn()} />
      <ActivityChip
        label="Metronome"
        detail="96 BPM · 7/8"
        onOpen={fn()}
        stop={{ title: 'Stop metronome', onClick: fn() }}
      />
      <ActivityChip label="Drums" detail="110 BPM · Funk" onOpen={fn()} />
      <ActivityChip label="Plugin FX" detail="NAM + 2" destination="Recorder" onOpen={fn()} />
      <ActivityChip label="Light" detail="80% · 4500 K" onOpen={fn()} />
    </div>
  ),
};
