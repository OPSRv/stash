import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { SideNavLayout } from './SideNavLayout';
import { SideNav, type SideNavGroup } from './SideNav';
import { PageCanvas, CardGrid } from './PageCanvas';
import { StatCard } from './StatCard';

const dot = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
    <circle cx="12" cy="12" r="6" />
  </svg>
);

type Id = 'general' | 'modules' | 'appearance' | 'clipboard' | 'downloads' | 'about';

const GROUPS: SideNavGroup<Id>[] = [
  {
    id: 'all',
    items: (['general', 'modules', 'appearance', 'clipboard', 'downloads', 'about'] as const).map(
      (id) => ({ id, label: id[0].toUpperCase() + id.slice(1), icon: dot }),
    ),
  },
];

const Screen = () => {
  const [tab, setTab] = useState<Id>('general');
  return (
    <SideNavLayout
      nav={
        <SideNav semantics="tabs" ariaLabel="Settings sections" groups={GROUPS} value={tab} onChange={setTab} />
      }
    >
      <main className="flex-1 min-w-0 min-h-0">
        <PageCanvas title={tab[0].toUpperCase() + tab.slice(1)} subtitle="Responsive scaffold">
          <CardGrid cols={3}>
            <StatCard eyebrow="One" value="1" />
            <StatCard eyebrow="Two" value="2" />
            <StatCard eyebrow="Three" value="3" />
          </CardGrid>
        </PageCanvas>
      </main>
    </SideNavLayout>
  );
};

/// Story harness: the layout inside a frame of a given width (the tiers
/// follow the layout's own width, not the viewport).
const Demo = ({ width }: { width: number }) => (
  <div style={{ width, height: '100%' }}>
    <Screen />
  </div>
);

const meta = {
  title: 'Layout/SideNavLayout',
  component: Demo,
  subcomponents: { SideNavLayout },
  tags: ['autodocs'],
  parameters: { layout: 'fullscreen' },
  argTypes: {
    width: { control: { type: 'range', min: 320, max: 1400, step: 10 } },
  },
  args: { width: 1200 },
  decorators: [
    (Story) => (
      <div style={{ height: 600, background: 'var(--bg-window)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

/** ≥ 1024 px: nav column + page, as on the desktop popup. */
export const Wide: Story = { args: { width: 1200 } };

/** < 1024 px: the nav collapses to the 68 px icon rail. */
export const Medium: Story = { args: { width: 820 } };

/** < 672 px: column layout, the nav is a swipeable pill strip on top. */
export const Compact: Story = { args: { width: 390 } };
