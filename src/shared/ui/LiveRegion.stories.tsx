import type { Meta, StoryObj } from '@storybook/react-vite';
import { LiveRegionProvider, useAnnounce } from './LiveRegion';
import { Button } from './Button';

const Demo = () => {
  const { announce } = useAnnounce();
  return (
    <div className="pane rounded-xl p-5 flex flex-col gap-3" style={{ width: 420 }}>
      <p className="t-secondary text-[13px]">
        Click the button — a screen reader will announce the message. The region itself is visually hidden
        (1×1 px, clip-rect). Use DevTools → Accessibility to inspect the node.
      </p>
      <div className="flex gap-2">
        <Button tone="accent" onClick={() => announce('Note saved')}>
          announce(polite)
        </Button>
        <Button tone="danger" onClick={() => announce('Save failed', 'assertive')}>
          announce(assertive)
        </Button>
      </div>
    </div>
  );
};

const meta = {
  title: 'Feedback/LiveRegion',
  component: Demo,
  tags: ['autodocs'],
  parameters: { surface: 'plain' },
  decorators: [
    (Story) => (
      <LiveRegionProvider>
        <Story />
      </LiveRegionProvider>
    ),
  ],
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};
