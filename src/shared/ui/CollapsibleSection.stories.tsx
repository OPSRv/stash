import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { useState, type ReactNode } from 'react';
import { Badge } from './Badge';
import { CollapsibleSection } from './CollapsibleSection';

const meta = {
  title: 'Primitives/CollapsibleSection',
  component: CollapsibleSection,
  tags: ['autodocs'],
  argTypes: {
    open: { control: 'boolean' },
  },
  args: {
    title: 'Metronome',
    open: true,
    onOpenChange: () => {},
  },
} satisfies Meta<typeof CollapsibleSection>;

export default meta;
type Story = StoryObj<typeof meta>;

const Body = () => (
  <div className="t-secondary text-body rounded-[var(--r-card)] p-(--sp-card) [background:var(--bg-pane)]">
    Section content
  </div>
);

const Demo = ({ initial, title, trailing }: { initial: boolean; title: string; trailing?: ReactNode }) => {
  const [open, setOpen] = useState(initial);
  return (
    <div style={{ width: 320 }} className="p-(--sp-canvas) [background:var(--bg-window)]">
      <CollapsibleSection title={title} open={open} onOpenChange={setOpen} trailing={trailing}>
        <Body />
      </CollapsibleSection>
    </div>
  );
};

export const Open: Story = {
  render: () => <Demo initial title="Metronome" />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const header = await canvas.findByRole('button', { name: 'Metronome' });
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(header);
    await expect(header).toHaveAttribute('aria-expanded', 'false');
  },
};

export const Closed: Story = {
  render: () => <Demo initial={false} title="Drums" />,
};

export const WithTrailing: Story = {
  render: () => <Demo initial={false} title="Drums" trailing={<Badge>Playing</Badge>} />,
};

export const Stack: Story = {
  render: () => (
    <div className="flex flex-col gap-(--sp-gap)" style={{ width: 360 }}>
      <Demo initial title="Metronome" />
      <Demo initial={false} title="Drums" />
      <Demo initial title="Circle of fifths" />
    </div>
  ),
};
