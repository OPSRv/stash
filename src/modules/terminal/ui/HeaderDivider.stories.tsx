import type { Meta, StoryObj } from '@storybook/react-vite';

import { HeaderDivider } from './HeaderDivider';

const meta = {
  title: 'Terminal/HeaderDivider',
  component: HeaderDivider,
  tags: ['autodocs'],
} satisfies Meta<typeof HeaderDivider>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => (
    <div
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '6px 10px',
        background: 'var(--bg-elev)',
        borderRadius: 6,
        color: 'var(--fg-faint)',
        fontSize: 12,
      }}
    >
      <span>Terminal</span>
      <HeaderDivider />
      <span>$SHELL</span>
      <HeaderDivider />
      <span>Compose</span>
    </div>
  ),
};
