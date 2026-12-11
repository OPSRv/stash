import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { Card } from './Card';
import { Badge } from './Badge';
import { Button } from './Button';
import { IconButton } from './IconButton';
import { MoreHorizontalIcon } from './icons';

const meta = {
  title: 'Surfaces/Card',
  component: Card,
  tags: ['autodocs'],
  argTypes: {
    tone: { control: 'inline-radio', options: ['neutral', 'accent', 'success', 'warning', 'danger'] },
    padding: { control: 'inline-radio', options: ['none', 'sm', 'md', 'lg'] },
    elevation: { control: 'inline-radio', options: ['flat', 'raised'] },
    rounded: { control: 'inline-radio', options: ['md', 'lg', 'xl', 'card'] },
  },
  args: { tone: 'neutral', padding: 'md', elevation: 'flat', rounded: 'lg' },
} satisfies Meta<typeof Card>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Static: Story = {
  render: (a) => (
    <Card {...a}>
      <div className="t-primary text-title font-semibold mb-1">Project notes</div>
      <div className="t-tertiary text-meta">Updated 3 min ago</div>
    </Card>
  ),
};

export const Interactive: Story = {
  args: { onClick: fn() },
  render: (a) => (
    <Card {...a}>
      <div className="flex items-center gap-3">
        <Badge tone="accent">BETA</Badge>
        <div className="t-primary text-body">Enable AI suggestions</div>
      </div>
    </Card>
  ),
};

// Soft data card: flat `--bg-pane` sheet with the 22 px `--r-card` radius
// (System · Overview gauges, StatCard).
export const DataCard: Story = {
  args: { rounded: 'card' },
  render: (a) => (
    <div style={{ width: 240 }}>
      <Card {...a}>
        <div className="t-tertiary text-meta">Load avg 1m</div>
        <div className="t-primary text-title font-semibold tabular-nums">1.84</div>
      </Card>
    </div>
  ),
};

export const Tones: Story = {
  render: () => (
    <div className="sb-col" style={{ width: 300 }}>
      <Card tone="accent">Accent card</Card>
      <Card tone="success">Success card</Card>
      <Card tone="warning">Warning card</Card>
      <Card tone="danger">Danger card</Card>
    </div>
  ),
};

// Bento card with the first-class header slot: title + caption on the left,
// one round action on the right.
export const WithHeader: Story = {
  args: {
    rounded: 'card',
    padding: 'lg',
    heading: 'Network',
    subheading: 'Wi-Fi · en0',
    headerAction: (
      <IconButton size="lg" title="More" onClick={fn()}>
        <MoreHorizontalIcon size={16} />
      </IconButton>
    ),
  },
  render: (a) => (
    <div style={{ width: 360 }}>
      <Card {...a}>
        <div className="t-primary text-display tabular-nums">1.2 MB/s</div>
        <div className="t-tertiary text-meta">Download</div>
      </Card>
    </div>
  ),
};

export const WithHeaderPillAction: Story = {
  args: {
    rounded: 'card',
    padding: 'lg',
    heading: 'Window',
    headerAction: <Button size="sm" variant="solid">Reset</Button>,
  },
  render: (a) => (
    <div style={{ width: 360 }}>
      <Card {...a}>
        <div className="t-secondary text-body">Card body content.</div>
      </Card>
    </div>
  ),
};

export const HeaderOnly: Story = {
  args: { rounded: 'card', padding: 'lg', heading: 'Empty card', subheading: 'No body' },
};

/** 300 px card with a wide action: the title keeps ≥ 8rem and truncates;
 *  the action wraps onto its own right-aligned line. */
export const NarrowHeader: Story = {
  args: {
    rounded: 'card',
    padding: 'lg',
    heading: 'Clipboard history with a long title',
    subheading: '128 items · 4.2 MB',
    headerAction: (
      <>
        <Button size="sm" variant="ghost">Clear</Button>
        <Button size="sm" variant="solid">Export</Button>
      </>
    ),
  },
  render: (a) => (
    <div style={{ width: 300 }}>
      <Card {...a}>
        <div className="t-secondary text-body">Card body content.</div>
      </Card>
    </div>
  ),
};
