import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { SearchInput } from './SearchInput';

const meta = {
  title: 'Inputs/SearchInput',
  component: SearchInput,
  tags: ['autodocs'],
  argTypes: {
    variant: {
      control: 'inline-radio',
      options: ['underline', 'surface', 'pill'],
    },
    compact: { control: 'boolean' },
    ariaLabel: { control: 'text' },
  },
} satisfies Meta<typeof SearchInput>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  render: () => {
    const Demo = () => {
      const [v, setV] = useState('');
      return (
        <div className="pane rounded-xl" style={{ width: 360 }}>
          <SearchInput value={v} onChange={setV} placeholder="Search…" shortcutHint="⌘K" />
        </div>
      );
    };
    return <Demo />;
  },
};

export const Compact: Story = {
  render: () => {
    const Demo = () => {
      const [v, setV] = useState('auth');
      return (
        <div className="pane rounded-xl" style={{ width: 320 }}>
          <SearchInput compact value={v} onChange={setV} placeholder="Quick find" />
        </div>
      );
    };
    return <Demo />;
  },
};

export const Surface: Story = {
  render: () => {
    const Demo = () => {
      const [v, setV] = useState('');
      return (
        <div className="pane rounded-xl p-2" style={{ width: 240 }}>
          <SearchInput value={v} onChange={setV} placeholder="Search notes" variant="surface" compact />
        </div>
      );
    };
    return <Demo />;
  },
};

export const Pill: Story = {
  render: () => {
    const Demo = () => {
      const [v, setV] = useState('');
      return (
        <div style={{ width: 640, padding: 20, background: 'var(--bg-window)' }}>
          <SearchInput value={v} onChange={setV} placeholder="Search clipboard" variant="pill" shortcutHint="⌘K" />
        </div>
      );
    };
    return <Demo />;
  },
};

export const PillWithValue: Story = {
  render: () => {
    const Demo = () => {
      const [v, setV] = useState('invoice');
      return (
        <div style={{ width: 640, padding: 20, background: 'var(--bg-window)' }}>
          <SearchInput value={v} onChange={setV} placeholder="Search clipboard" variant="pill" />
        </div>
      );
    };
    return <Demo />;
  },
};

export const WithAriaLabelAndKeys: Story = {
  render: () => {
    const Demo = () => {
      const [v, setV] = useState('');
      const [last, setLast] = useState('—');
      return (
        <div className="pane rounded-xl p-3 flex flex-col gap-2" style={{ width: 360 }}>
          <SearchInput
            variant="surface"
            value={v}
            onChange={setV}
            placeholder="Search history"
            ariaLabel="Search translation history"
            onKeyDown={(e) => setLast(e.key)}
          />
          <div className="t-tertiary text-meta">Last key: {last}</div>
        </div>
      );
    };
    return <Demo />;
  },
};
