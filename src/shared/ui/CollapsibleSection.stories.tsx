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
    fill: { control: 'boolean' },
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

/** Open / close animates the body's height + opacity (`grid-template-rows`
 *  0fr ↔ 1fr over `--motion-accordion`, `--ease-out-soft`; the chevron turns
 *  in sync). With `prefers-reduced-motion: reduce` both are instant. While
 *  closing / closed the body is `inert` + `aria-hidden`, and `hidden` once
 *  the animation ends — it stays mounted throughout. Content the host
 *  unmounts on close (`open && <Tool/>`) is held until the animation ends. */
export const Animated: Story = {
  render: () => {
    const Toggle = () => {
      const [open, setOpen] = useState(false);
      return (
        <div style={{ width: 360 }} className="p-(--sp-canvas) [background:var(--bg-window)]">
          <CollapsibleSection title="Light" open={open} onOpenChange={setOpen}>
            {open && (
              <div className="t-secondary text-body flex h-48 items-center justify-center rounded-[var(--r-card)] [background:var(--bg-pane)]">
                Unmounted while closed
              </div>
            )}
          </CollapsibleSection>
        </div>
      );
    };
    return <Toggle />;
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const header = await canvas.findByRole('button', { name: 'Light' });
    const region = canvasElement.querySelector<HTMLElement>(`#${CSS.escape(header.getAttribute('aria-controls') ?? '')}`);
    await expect(region).toHaveAttribute('hidden');
    await userEvent.click(header);
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await expect(region).not.toHaveAttribute('hidden');
  },
};

/** `fill`: the body stretches to the section's height (a full-height pane,
 *  e.g. Studio's Recorder next to the tools column). */
export const Fill: Story = {
  render: () => {
    const FillDemo = () => {
      const [open, setOpen] = useState(true);
      return (
        <div style={{ width: 360, height: 320 }} className="flex flex-col p-(--sp-canvas) [background:var(--bg-window)]">
          <CollapsibleSection title="Recorder" open={open} onOpenChange={setOpen} fill className="min-h-0 flex-1" bodyClassName="flex min-h-0 flex-1">
            <div className="t-secondary text-body flex flex-1 items-center justify-center rounded-[var(--r-card)] [background:var(--bg-pane)]">
              Fills the pane
            </div>
          </CollapsibleSection>
        </div>
      );
    };
    return <FillDemo />;
  },
};
