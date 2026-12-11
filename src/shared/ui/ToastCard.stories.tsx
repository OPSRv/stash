import type { Meta, StoryObj } from '@storybook/react-vite';
import { ToastCard } from './ToastCard';
import type { ToastItem } from './Toast.types';

const meta = {
  title: 'Feedback/ToastCard',
  component: ToastCard,
  tags: ['autodocs'],
  parameters: { surface: 'plain' },
} satisfies Meta<typeof ToastCard>;

export default meta;
type Story = StoryObj<typeof meta>;

const base = (overrides: Partial<ToastItem> = {}): ToastItem => ({
  id: 1,
  title: 'Note saved',
  ...overrides,
});

const Stage = ({ children }: { children: React.ReactNode }) => (
  <div style={{ width: 360 }}>{children}</div>
);

export const Default: Story = {
  render: () => (
    <Stage>
      <ToastCard toast={base()} onDismiss={() => {}} />
    </Stage>
  ),
};

export const Success: Story = {
  render: () => (
    <Stage>
      <ToastCard
        toast={base({
          variant: 'success',
          title: 'Download complete',
          description: 'File saved to ~/Downloads/stash.',
        })}
        onDismiss={() => {}}
      />
    </Stage>
  ),
};

export const Error: Story = {
  render: () => (
    <Stage>
      <ToastCard
        toast={base({
          variant: 'error',
          title: 'Connection failed',
          description: 'Check your internet connection and try again.',
        })}
        onDismiss={() => {}}
      />
    </Stage>
  ),
};

export const WithAction: Story = {
  render: () => (
    <Stage>
      <ToastCard
        toast={base({
          variant: 'success',
          title: 'Note moved to archive',
          action: { label: 'Undo', onClick: () => {} },
        })}
        onDismiss={() => {}}
      />
    </Stage>
  ),
};

export const LongDescription: Story = {
  render: () => (
    <Stage>
      <ToastCard
        toast={base({
          title: 'A long message spanning several lines',
          description:
            'The description can be long enough to verify that line-clamp-3 truncates the text and the rest does not stretch the card. The last line ends with an ellipsis.',
        })}
        onDismiss={() => {}}
      />
    </Stage>
  ),
};
