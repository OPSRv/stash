import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { PageCanvas, CardGrid } from './PageCanvas';
import { Card } from './Card';
import { StatCard } from './StatCard';
import { Button } from './Button';
import { IconButton } from './IconButton';
import { RefreshIcon } from './icons';

const meta = {
  title: 'Layout/PageCanvas',
  component: PageCanvas,
  tags: ['autodocs'],
  parameters: { layout: 'fullscreen' },
  argTypes: {
    scroll: { control: 'boolean' },
    title: { control: 'text' },
    subtitle: { control: 'text' },
  },
  args: {
    title: 'System overview',
    subtitle: 'Live metrics, updated every 1.5 s',
    scroll: true,
    children: null,
  },
  decorators: [
    (Story) => (
      <div style={{ height: 640, background: 'var(--bg-window)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof PageCanvas>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Dashboard: Story = {
  args: {
    actions: <Button size="sm" variant="solid">Uptime 3d 4h</Button>,
    children: (
      <>
        <CardGrid cols={4}>
          <StatCard eyebrow="CPU" value="34%" hint="Load 2.41" />
          <StatCard eyebrow="Memory" value="19.5 GB" hint="of 32 GB" />
          <StatCard eyebrow="Disk" value="276 GB" hint="free of 994 GB" />
          <StatCard eyebrow="Battery" value="88%" hint="Charging" />
        </CardGrid>
        <CardGrid style={{ gridTemplateColumns: 'minmax(0,1.5fr) minmax(0,1fr)' }}>
          <Card rounded="card" padding="lg" heading="CPU load" subheading="Last minute">
            <div style={{ height: 160 }} className="rounded-[var(--r-card-inner)] [background:var(--bg-elev)]" />
          </Card>
          <Card
            rounded="card"
            padding="lg"
            heading="Network"
            headerAction={
              <IconButton size="lg" title="Refresh" onClick={fn()}>
                <RefreshIcon size={16} />
              </IconButton>
            }
          >
            <div className="t-primary text-display">1.2 MB/s</div>
          </Card>
        </CardGrid>
      </>
    ),
  },
};

export const NoHeader: Story = {
  args: {
    title: undefined,
    subtitle: undefined,
    children: (
      <CardGrid minItem={240}>
        {Array.from({ length: 6 }, (_, i) => (
          <Card key={i} rounded="card" padding="lg" heading={`Tile ${i + 1}`} subheading="Auto-fit grid" />
        ))}
      </CardGrid>
    ),
  },
};

export const FixedListCard: Story = {
  args: {
    scroll: false,
    title: 'Caches',
    subtitle: 'Card fills the remaining height and scrolls inside',
    children: (
      <Card rounded="card" padding="none" className="flex-1 min-h-0 overflow-y-auto">
        {Array.from({ length: 30 }, (_, i) => (
          <div key={i} className="px-5 py-3 t-primary text-body">Row {i + 1}</div>
        ))}
      </Card>
    ),
  },
};
