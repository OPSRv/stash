import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { SideNav, type SideNavGroup } from './SideNav';
import { SideNavLayout } from './SideNavLayout';
import { Badge } from './Badge';
import { SearchInput } from './SearchInput';

const glyph = (d: string) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);

type Id = 'overview' | 'processes' | 'network' | 'caches' | 'docker' | 'privacy';

const GROUPS: SideNavGroup<Id>[] = [
  {
    id: 'overview',
    label: 'Overview',
    items: [
      { id: 'overview', label: 'Overview', hint: 'CPU, RAM, disk, battery', icon: glyph('M3 13h4l3-8 4 14 3-6h4') },
      { id: 'processes', label: 'Processes', hint: 'Heavy tasks', icon: glyph('M3 4h18v4H3zM3 10h18v4H3zM3 16h18v4H3z') },
      { id: 'network', label: 'Network', icon: glyph('M5 12a14 14 0 0 1 14 0M3 8a20 20 0 0 1 18 0') },
    ],
  },
  {
    id: 'storage',
    label: 'Storage',
    items: [
      { id: 'caches', label: 'Caches', icon: glyph('M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18') },
      { id: 'docker', label: 'Docker', icon: glyph('M3 7h4v4H3zM8 7h4v4H8z'), badge: <Badge tone="neutral">soon</Badge> },
    ],
  },
  {
    id: 'security',
    label: 'Security',
    items: [{ id: 'privacy', label: 'Privacy', icon: glyph('M12 2 4 5v6c0 5 3.5 9 8 11 4.5-2 8-6 8-11V5z') }],
  },
];

const meta = {
  title: 'Layout/SideNav',
  component: SideNav,
  tags: ['autodocs'],
  parameters: { layout: 'fullscreen' },
  argTypes: {
    semantics: { control: 'inline-radio', options: ['tabs', 'nav'] },
    collapsed: { control: 'boolean' },
    width: { control: { type: 'number', min: 160, max: 320 } },
  },
  args: {
    groups: GROUPS as SideNavGroup<string>[],
    value: 'overview',
    onChange: () => {},
    ariaLabel: 'Sections',
    semantics: 'nav',
    collapsed: false,
  },
  decorators: [
    (Story) => (
      <div style={{ height: 560, padding: 20, background: 'var(--bg-window)' }}>
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof SideNav<string>>;

export default meta;
type Story = StoryObj<typeof meta>;

const Interactive = (props: Partial<Parameters<typeof SideNav<string>>[0]>) => {
  const [v, setV] = useState('overview');
  const [q, setQ] = useState('');
  return (
    <SideNav
      groups={GROUPS as SideNavGroup<string>[]}
      value={v}
      onChange={setV}
      ariaLabel="Sections"
      header={<SearchInput variant="surface" compact value={q} onChange={setQ} placeholder="Search" />}
      {...props}
    />
  );
};

export const Default: Story = { render: (a) => <Interactive semantics={a.semantics} /> };

export const Tabs: Story = { render: () => <Interactive semantics="tabs" header={undefined} /> };

export const Collapsed: Story = { render: () => <Interactive collapsed header={undefined} /> };

/** Inside a `SideNavLayout` narrower than 672 px the nav renders as a
 *  horizontal, swipeable pill strip (all groups flattened). */
export const CompactStrip: Story = {
  render: () => (
    <div style={{ width: 390, height: '100%' }}>
      <SideNavLayout nav={<Interactive semantics="tabs" />}>
        <main className="flex-1 min-w-0 min-h-0 p-(--sp-canvas) t-secondary text-body">Content</main>
      </SideNavLayout>
    </div>
  ),
};

/** Inside a `SideNavLayout` between 672 and 1024 px: forced icon rail
 *  (header / footer slots hidden). */
export const MediumRail: Story = {
  render: () => (
    <div style={{ width: 820, height: '100%' }}>
      <SideNavLayout nav={<Interactive />}>
        <main className="flex-1 min-w-0 min-h-0 p-(--sp-canvas) t-secondary text-body">Content</main>
      </SideNavLayout>
    </div>
  ),
};
